// Shared plumbing for queue side effects: the realtime broadcast and the Web Push keys.
// What gets sent for rounds and items is in pos-notify.ts.
// Everything here is fire-and-forget: callers hand the promise to waitUntil and a failure
// is logged, never surfaced to the guest or bartender.
import type { Env } from './env';
import type { VapidKeys } from './webpush';

export const queueEvent = (type: 'bar.opened' | 'bar.closed') => ({ type, at: new Date().toISOString() });

export const HUB_NAME = 'bar';

export function hubStub(env: Env) {
  if (!env.QUEUE_HUB) return null;
  return env.QUEUE_HUB.get(env.QUEUE_HUB.idFromName(HUB_NAME));
}

export async function broadcast(env: Env, event: { type: string; at: string }): Promise<void> {
  const hub = hubStub(env);
  if (!hub) return;
  try {
    const r = await hub.fetch('https://queue-hub/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    if (!r.ok) console.error('Queue broadcast failed', r.status);
  } catch (err) {
    console.error('Queue broadcast failed', err);
  }
}

export function vapidKeys(env: Env): VapidKeys | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return null;
  return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT };
}
