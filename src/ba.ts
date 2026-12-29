import type { Env } from './env';

const EDGE_TTL = 120;              // seconds a BA response is reused at the edge
const SNAPSHOT_TTL = 7 * 24 * 3600; // last-good copy kept in KV for outages
const SNAPSHOT_EVERY = 30 * 60;    // write the KV copy at most this often per path
// A homelab that hangs must not hold up a guest who can have the saved copy. The library has none for a search or a recipe page,
// and there a slow answer beats none: those requests get nearly the 15 s the site itself waits, for all their reads together.
export const BA_TIMING = { timeoutMs: 6000, noCopyMs: 14_000 };
export const patient = () => AbortSignal.timeout(BA_TIMING.noCopyMs);
const HANGING_MS = 30_000;         // after a time-out, saved copies are used right away for this long
let hangingUntil = 0;              // per Worker instance: a cache entry would cost every read one more call
export const forgetHanging = () => { hangingUntil = 0; }; // for tests

export class BarAssistantError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function baHeaders(env: Env): HeadersInit {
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

/** The copies only save time: one that is refused (a free Worker gets 50 calls per request, these included) must not cost us a good answer. */
async function spare<T>(work: () => Promise<T>): Promise<T | undefined> {
  try { return await work(); } catch (err) { console.error('Copy skipped', err); return undefined; }
}

/** `copy: false` is for a caller that keeps its own last good answer: an outage is then an error, never an older copy from here. */
export interface BaRead { snapshot?: boolean; edge?: false; copy?: false; signal?: AbortSignal }

/**
 * GET a Bar Assistant endpoint (path after /api, e.g. `/menu?bar_id=1`) with the read-only token.
 * The bar itself stays private in Bar Assistant; only this Worker decides what the public sees.
 * Order of preference: edge cache -> live BA -> KV last-good snapshot (homelab down).
 * `snapshot` paths are also stored in KV so the site keeps working through outages.
 * Outside calls: up to 5 with `snapshot` (PAGE_CALLS in unlocks.ts), 3 without, 1 with `edge: false`, 1 for an edge copy.
 */
export async function baGet<T = unknown>(env: Env, path: string, opts: BaRead = {}): Promise<T> {
  const url = `${env.BA_URL.replace(/\/$/, '')}/api${path}`;
  const cacheKey = new Request(`https://ba-cache.internal${path}`);
  const cache = opts.edge === false ? null : edgeCache();

  const hit = cache && await spare(() => cache.match(cacheKey));
  if (hit) return hit.json() as Promise<T>;

  if (opts.snapshot && Date.now() < hangingUntil) {
    const snap = await env.CACHE.get(`ba:${path}`);
    if (snap) return JSON.parse(snap) as T;
  }

  let resp: Response | null = null;
  let body = '';
  try {
    resp = await fetch(url, { headers: baHeaders(env), signal: opts.signal ?? AbortSignal.timeout(BA_TIMING.timeoutMs) });
    if (resp.ok) body = await resp.text();
  } catch (err) {
    resp = null;
    // Only a read that has a saved copy says so: one slow search must not put the menu back to an older copy.
    if (opts.snapshot && (err as Error)?.name === 'TimeoutError') hangingUntil = Date.now() + HANGING_MS;
  }

  if (resp && resp.ok) {
    if (cache) await spare(() => cache.put(cacheKey, new Response(body, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${EDGE_TTL}` },
    })));
    if (opts.snapshot) await spare(() => maybeSnapshot(env, path, body, cache));
    return JSON.parse(body) as T;
  }

  if (resp && resp.status === 404) throw new BarAssistantError(404, 'Not found');
  // A cocktail in a bar the token's user is not in: BA says 403, the public should just see 404.
  if (resp && resp.status === 403 && path.startsWith('/cocktails/')) throw new BarAssistantError(404, 'Not found');

  const snap = opts.copy === false ? null : await spare(() => env.CACHE.get(`ba:${path}`)); // KV refuses a very long path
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

/**
 * Cocktails by id, only those in env.BA_BAR, in one request (Bar Assistant's list endpoint is scoped to
 * the Bar-Assistant-Bar-Id bar; its detail route is not). Ids that are not in the bar are simply absent.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function barCocktailsByIds(env: Env, ids: string[], opts: { snapshot?: boolean; signal?: AbortSignal } = {}): Promise<Map<string, any>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out = new Map<string, any>();
  const clean = [...new Set(ids.filter(id => /^\d{1,10}$/.test(id)))].sort((a, b) => Number(a) - Number(b));
  for (let i = 0; i < clean.length; i += 100) {
    const chunk = clean.slice(i, i + 100);
    const params = new URLSearchParams({
      bar_id: env.BA_BAR, 'filter[id]': chunk.join('|'), include: COCKTAIL_INCLUDES, per_page: String(chunk.length),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await baGet<any>(env, `/cocktails?${params}`, opts);
    for (const c of r.data ?? []) if (chunk.includes(String(c?.id))) out.set(String(c.id), c);
  }
  return out;
}

/**
 * One cocktail by id or slug, only if it belongs to env.BA_BAR. The list endpoint has no slug filter,
 * so a slug is resolved with the detail route first (which sees every bar the token's user is in) and
 * then confirmed against the bar-scoped list.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function barCocktail(env: Env, idOrSlug: string, signal?: AbortSignal): Promise<any> {
  let id = idOrSlug;
  if (!/^\d{1,10}$/.test(idOrSlug)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await baGet<any>(env, `/cocktails/${encodeURIComponent(idOrSlug)}?include=images`, { signal });
    id = String((r.data ?? r)?.id ?? '');
    if (!/^\d{1,10}$/.test(id)) throw new BarAssistantError(404, 'Not found');
  }
  const c = (await barCocktailsByIds(env, [id], { signal })).get(id);
  if (!c) throw new BarAssistantError(404, 'Not found');
  return c;
}
