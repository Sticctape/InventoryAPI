import type { Env } from './env';

const EDGE_TTL = 120;              // seconds a BA response is reused at the edge
const SNAPSHOT_TTL = 7 * 24 * 3600; // last-good copy kept in KV for outages
const SNAPSHOT_EVERY = 30 * 60;    // write the KV copy at most this often per path

export class BarAssistantError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function baHeaders(env: Env): HeadersInit {
  const h: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${env.BA_TOKEN}`,
    'Bar-Assistant-Bar-Id': env.BA_BAR,
  };
  if (env.BA_ACCESS_CLIENT_ID && env.BA_ACCESS_CLIENT_SECRET) {
    h['CF-Access-Client-Id'] = env.BA_ACCESS_CLIENT_ID;
    h['CF-Access-Client-Secret'] = env.BA_ACCESS_CLIENT_SECRET;
  }
  return h;
}

function edgeCache(): Cache | null {
  return typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
}

/**
 * GET a Bar Assistant endpoint (path after /api, e.g. `/menu?bar_id=1`) with the read-only token.
 * The bar itself stays private in Bar Assistant; only this Worker decides what the public sees.
 * Order of preference: edge cache -> live BA -> KV last-good snapshot (homelab down).
 * `snapshot` paths are also stored in KV so the site keeps working through outages.
 */
export async function baGet<T = unknown>(env: Env, path: string, opts: { snapshot?: boolean } = {}): Promise<T> {
  const url = `${env.BA_URL.replace(/\/$/, '')}/api${path}`;
  const cacheKey = new Request(`https://ba-cache.internal${path}`);
  const cache = edgeCache();

  const hit = await cache?.match(cacheKey);
  if (hit) return hit.json() as Promise<T>;

  let resp: Response | null = null;
  try {
    resp = await fetch(url, { headers: baHeaders(env) });
  } catch {
    resp = null;
  }

  if (resp && resp.ok) {
    const body = await resp.text();
    await cache?.put(cacheKey, new Response(body, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${EDGE_TTL}` },
    }));
    if (opts.snapshot) await maybeSnapshot(env, path, body, cache);
    return JSON.parse(body) as T;
  }

  if (resp && resp.status === 404) throw new BarAssistantError(404, 'Not found');

  const snap = await env.CACHE.get(`ba:${path}`);
  if (snap) return JSON.parse(snap) as T;
  throw new BarAssistantError(502, `Bar Assistant unavailable (${resp ? resp.status : 'network'})`);
}

// Write the KV copy at most every SNAPSHOT_EVERY seconds per path, to stay inside KV write limits.
async function maybeSnapshot(env: Env, path: string, body: string, cache: Cache | null) {
  const marker = new Request(`https://ba-cache.internal/__snap${path}`);
  if (cache && (await cache.match(marker))) return;
  await env.CACHE.put(`ba:${path}`, body, { expirationTtl: SNAPSHOT_TTL });
  await cache?.put(marker, new Response('1', { headers: { 'Cache-Control': `max-age=${SNAPSHOT_EVERY}` } }));
}

export const COCKTAIL_INCLUDES = 'ingredients.ingredient,images,tags,glass,method';
