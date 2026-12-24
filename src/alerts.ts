// New-order alerts to the owner's phone, through ntfy.
//
// ntfy.sh limits anonymous senders by IP address, and Workers share their outgoing addresses with other
// Cloudflare customers, so a direct call can get 429 for traffic that isn't ours. Each alert therefore goes:
//   1. through the homelab (creator service, POST /v1/alerts), which sends it from the home connection
//   2. straight to ntfy, if the homelab or its tunnel is down
//   3. through both once more after a short wait
//   4. into KV, where the 5-minute cron keeps trying until it is HOLD_S old
// Callers hand the promise to waitUntil; nothing here touches the order.
import type { Env } from './env';
import { CreatorError, creatorConfigured, creatorFetch } from './creator-client';

export interface OwnerAlert {
  title: string;                  // ASCII only (sent as a header); guest text belongs in the message
  message: string;
  priority: 'default' | 'high';
  tags: string;                   // comma-separated ntfy tags
}
interface HeldAlert extends OwnerAlert { at: number }

// Two passes over both routes plus the wait must stay under the 30 s a Worker gets after its response.
export const ALERT_TIMING = { timeoutMs: 5000, retryMs: 2000 };
export const HELD_PREFIX = 'alert:held:';
export const HOLD_S = 30 * 60;

async function viaHome(env: Env, alert: OwnerAlert): Promise<boolean> {
  if (!creatorConfigured(env)) return false;
  try {
    await creatorFetch(env, '/v1/alerts', { method: 'POST', body: alert, timeoutMs: ALERT_TIMING.timeoutMs });
    return true;
  } catch (err) {
    console.error('Alert via home failed', err instanceof CreatorError ? `${err.status} ${err.detail}` : err);
    return false;
  }
}

async function direct(env: Env, alert: OwnerAlert): Promise<boolean> {
  const headers: Record<string, string> = {
    Title: alert.title,
    Priority: alert.priority,
    Tags: alert.tags,
    'Content-Type': 'text/plain; charset=utf-8',
  };
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
  try {
    const r = await fetch(env.NTFY_URL!, {
      method: 'POST', headers, body: alert.message, signal: AbortSignal.timeout(ALERT_TIMING.timeoutMs),
    });
    if (r.ok) return true;
    // ntfy's own code says which limit was hit, e.g. 42901 requests, 42908 daily messages.
    const body = await r.json().catch(() => null) as { code?: unknown } | null;
    console.error('ntfy failed', r.status, body?.code ?? '');
  } catch (err) {
    console.error('ntfy failed', err);
  }
  return false;
}

const attempt = async (env: Env, alert: OwnerAlert) => await viaHome(env, alert) || await direct(env, alert);

/** True once the alert was handed over. If it could not be, `keep` goes into KV instead (null: nothing does). */
export async function sendOwnerAlert(env: Env, alert: OwnerAlert, keep: OwnerAlert | null = alert): Promise<boolean> {
  if (!env.NTFY_URL) return false;
  if (await attempt(env, alert)) return true;
  await new Promise(resolve => setTimeout(resolve, ALERT_TIMING.retryMs));
  if (await attempt(env, alert)) return true;
  if (!keep) return false;
  const held: HeldAlert = { ...keep, at: Date.now() };
  await env.CACHE.put(`${HELD_PREFIX}${held.at}-${crypto.randomUUID()}`, JSON.stringify(held), { expirationTtl: HOLD_S });
  console.error('Alert held for the next cron run');
  return false;
}

/** Cron: try held alerts again, oldest first. Stops at the first failure, since the rest would fail too. */
export async function resendHeldAlerts(env: Env): Promise<number> {
  if (!env.NTFY_URL) return 0;
  let sent = 0;
  const { keys } = await env.CACHE.list({ prefix: HELD_PREFIX, limit: 20 });
  for (const { name } of keys) {
    const raw = await env.CACHE.get(name);
    if (!raw) continue;
    const { at, ...alert } = JSON.parse(raw) as HeldAlert;
    const minutes = Math.max(1, Math.round((Date.now() - at) / 60_000));
    if (!await attempt(env, { ...alert, title: `${alert.title} (${minutes} min ago)` })) break;
    await env.CACHE.delete(name);
    sent++;
  }
  return sent;
}
