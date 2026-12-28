// HTTP client for the homelab creator service (creator-api.streeter.cc, behind a Cloudflare Access service token).
import type { Env } from './env';

/* eslint-disable @typescript-eslint/no-explicit-any */
export function creatorConfigured(env: Env) {
  return Boolean(env.CREATOR_URL && env.CREATOR_TOKEN);
}

export class CreatorError extends Error {
  /** `answered` false: the connection failed or timed out, so the service may still have done what was asked. */
  constructor(public status: number, public detail: string, public answered = true) { super(detail); }
}

/** Call the creator service. Errors come back as CreatorError with the service's own status. */
export async function creatorFetch<T = any>(env: Env, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { 'X-Creator-Token': env.CREATOR_TOKEN ?? '', Accept: 'application/json' };
  if (env.CREATOR_ACCESS_CLIENT_ID && env.CREATOR_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Id'] = env.CREATOR_ACCESS_CLIENT_ID;
    headers['CF-Access-Client-Secret'] = env.CREATOR_ACCESS_CLIENT_SECRET;
  }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  let resp: Response;
  let text: string;
  try {
    resp = await fetch(`${(env.CREATOR_URL ?? '').replace(/\/$/, '')}${path}`, {
      method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'manual',                            // an Access login redirect means our service token is wrong
      signal: init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined,
    });
    text = await resp.text();
  } catch {
    throw new CreatorError(503, 'The cocktail creator is offline right now', false);
  }
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!resp.ok) {
    if (resp.status >= 300 && resp.status < 400) throw new CreatorError(502, 'Creator access misconfigured');
    if (resp.status === 401 || resp.status === 403) {
      console.error('Creator auth failed', resp.status);
      throw new CreatorError(502, 'Creator access misconfigured');
    }
    const detail = typeof body?.detail === 'string' ? body.detail : `Creator error (${resp.status})`;
    throw new CreatorError(resp.status >= 500 ? (resp.status === 503 ? 503 : 502) : resp.status, detail);
  }
  return body as T;
}
