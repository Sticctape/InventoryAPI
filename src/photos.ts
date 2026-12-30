// Cocktail photo proxy: GET /api/v2/photos/<slug>/<imageId>[/thumb]
//
// Bar Assistant stays private. The Worker fetches a photo with the read-only token, but only when
// the image belongs to a cocktail in the public bar (env.BA_BAR), then keeps a copy:
//   edge cache (per colo, 1 day) -> R2 bucket PHOTOS (durable, survives a homelab outage) -> Bar Assistant.
// URLs carry the image id plus a version hashed from its file path and ThumbHash, so a replaced photo
// (Bar Assistant keeps the id) gets a new URL and browsers may cache each one forever.
// A cron (see `warmPhotos`) copies every public photo into R2 ahead of time and prunes copies of
// cocktails that left the bar, so R2 never holds more than what the public site can show.
import { BarAssistantError, baGet, baHeaders, barCocktail } from './ba';
import type { Env } from './env';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const PHOTO_PREFIX = '/api/v2/photos/';
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const PATH_RE = /^\/api\/v2\/photos\/([a-z0-9-]{1,120})\/(\d{1,10})-([0-9a-f]{8})(\/thumb)?$/;
const FILE_PATH_RE = /^[A-Za-z0-9_\-./]{1,255}$/;
const BROWSER_TTL = 365 * 24 * 3600; // URL is versioned by image id
const EDGE_TTL = 24 * 3600;          // edge copy re-checks R2 daily, so pruned photos drop out within a day
const MISS_TTL = 300;                // 404s are cached briefly

export type Variant = 'full' | 'thumb';

export interface PhotoRef {
  slug: string;
  id: string;
  ver: string;
  variant: Variant;
}

// 8 hex chars (FNV-1a 32) of what changes when a photo is replaced. Synchronous so views can use it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function photoVersion(image: any): string {
  const input = `${image?.file_path ?? ''}|${image?.placeholder_hash ?? ''}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function parsePhotoPath(pathname: string): PhotoRef | null {
  const m = PATH_RE.exec(pathname);
  if (!m) return null;
  return { slug: m[1]!, id: m[2]!, ver: m[3]!, variant: m[4] ? 'thumb' : 'full' };
}

export const photoPath = (slug: string, id: string | number, ver: string, variant: Variant = 'full') =>
  `${PHOTO_PREFIX}${slug}/${id}-${ver}${variant === 'thumb' ? '/thumb' : ''}`;

export const r2Key = (ref: PhotoRef) => `cocktails/${ref.slug}/${ref.id}-${ref.ver}/${ref.variant}`;

// Identify the image by its bytes, never by the upstream Content-Type. SVG is deliberately absent.
export function sniffImageType(b: Uint8Array): string | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, j) => b[i + j] === x);
  if (b.length < 12) return null;
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(4, 0x66, 0x74, 0x79, 0x70) && (at(8, 0x61, 0x76, 0x69, 0x66) || at(8, 0x61, 0x76, 0x69, 0x73))) return 'image/avif';
  return null;
}

function edgeCache(): Cache | null {
  return typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
}

export function photoHeaders(type: string, etag: string, maxAge: number): Headers {
  return new Headers({
    'Content-Type': type,
    'Cache-Control': `public, max-age=${maxAge}, immutable`,
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-site',
  });
}

const etagFor = (ref: PhotoRef) => `"${ref.id}-${ref.ver}-${ref.variant}"`;

function errorResponse(status: number, error: string, cacheSeconds = 0) {
  return Response.json({ error }, {
    status,
    headers: { 'Cache-Control': cacheSeconds ? `public, max-age=${cacheSeconds}` : 'no-store' },
  });
}

// Cocktail from the public bar, looked up by its canonical slug (BA also resolves numeric ids,
// which would give one photo several URLs). Throws BarAssistantError(404) for anything else.
export async function publicCocktail(env: Env, slug: string): Promise<any> {
  const c = await barCocktail(env, slug);
  if (String(c.slug) !== slug) throw new BarAssistantError(404, 'Not found');
  return c;
}

// Candidate upstream URLs for one image. Only ever the Bar Assistant host itself.
export function upstreamUrls(env: Env, image: any, variant: Variant): string[] {
  const base = env.BA_URL.replace(/\/$/, '');
  if (variant === 'thumb') return [`${base}/api/images/${encodeURIComponent(String(image.id))}/thumb`];
  const out: string[] = [];
  const origin = new URL(base).origin;
  if (typeof image.url === 'string') {
    try {
      if (new URL(image.url).origin === origin) out.push(image.url);
    } catch { /* relative or malformed: ignore */ }
  }
  const fp = typeof image.file_path === 'string' ? image.file_path : '';
  if (FILE_PATH_RE.test(fp) && !fp.split('/').includes('..')) {
    const built = `${base}/uploads/${fp.replace(/^\/+/, '')}`;
    if (!out.includes(built)) out.push(built);
  }
  return out;
}

export async function readCapped(resp: Response | Request, max = MAX_PHOTO_BYTES): Promise<Uint8Array | null> {
  const declared = Number(resp.headers.get('Content-Length') ?? '0');
  if (declared > max) return null;
  if (!resp.body) return null;
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

// Fetch the photo bytes from Bar Assistant. Returns null if no candidate gives a real image.
// `budget.left` (optional) is decremented once per upstream request, so callers can stay inside the
// Worker subrequest limit however many candidate URLs an image has.
export async function fetchFromBa(env: Env, image: any, variant: Variant, budget?: { left: number }, signal?: AbortSignal): Promise<{ bytes: Uint8Array; type: string } | null> {
  const headers = new Headers(baHeaders(env));
  headers.set('Accept', 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8');
  for (const url of upstreamUrls(env, image, variant)) {
    if (budget) {
      if (budget.left <= 0) return null;
      budget.left--;
    }
    let resp: Response;
    try {
      // No redirects: a 3xx could point the token-bearing request anywhere.
      resp = await fetch(url, { headers, redirect: 'manual', signal });
    } catch {
      continue;
    }
    if (resp.status !== 200) {
      await resp.body?.cancel();
      continue;
    }
    const bytes = await readCapped(resp).catch(() => null);
    const type = bytes && sniffImageType(bytes);
    if (bytes && type) return { bytes, type };
  }
  return null;
}

async function storeR2(env: Env, ref: PhotoRef, bytes: Uint8Array, type: string) {
  if (!env.PHOTOS) return;
  await env.PHOTOS.put(r2Key(ref), bytes.slice(), {
    httpMetadata: { contentType: type, cacheControl: `public, max-age=${BROWSER_TTL}, immutable` },
    customMetadata: { slug: ref.slug, image_id: ref.id, variant: ref.variant, fetched_at: new Date().toISOString() },
  });
}

function defer(ctx: ExecutionContext | undefined, task: Promise<unknown>) {
  const guarded = task.catch(err => console.error('Photo background task failed', err));
  try { ctx?.waitUntil(guarded); } catch { /* no context in unit tests */ }
}

export async function handlePhoto(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return errorResponse(405, 'Method not allowed');
  const url = new URL(req.url);
  const ref = parsePhotoPath(url.pathname);
  if (!ref) return errorResponse(404, 'Not found', MISS_TTL);

  const etag = etagFor(ref);
  const inm = (req.headers.get('If-None-Match') ?? '').split(',').map(t => t.trim().replace(/^W\//, ''));
  if (inm.includes(etag) || inm.includes('*')) {
    return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': `public, max-age=${BROWSER_TTL}, immutable` } });
  }

  // Query strings never change the photo; one cache entry per canonical path.
  const cacheKey = new Request(`${url.origin}${photoPath(ref.slug, ref.id, ref.ver, ref.variant)}`);
  const cache = edgeCache();
  const finish = (resp: Response) => (req.method === 'HEAD' ? new Response(null, resp) : resp);

  const hit = await cache?.match(cacheKey);
  if (hit && hit.status === 404) return finish(errorResponse(404, 'Not found', MISS_TTL));
  if (hit) {
    const h = new Headers(hit.headers);
    h.set('Cache-Control', `public, max-age=${BROWSER_TTL}, immutable`);
    return finish(new Response(hit.body, { status: 200, headers: h }));
  }

  const serve = (bytes: Uint8Array, type: string) => {
    if (cache) defer(ctx, cache.put(cacheKey, new Response(bytes.slice(), { headers: photoHeaders(type, etag, EDGE_TTL) })));
    return finish(new Response(bytes, { headers: photoHeaders(type, etag, BROWSER_TTL) }));
  };

  // 1. R2: only ever holds photos of public cocktails (see warmPhotos), so it is served without asking BA.
  const stored = await env.PHOTOS?.get(r2Key(ref));
  if (stored) {
    const bytes = new Uint8Array(await stored.arrayBuffer());
    return serve(bytes, stored.httpMetadata?.contentType ?? sniffImageType(bytes) ?? 'application/octet-stream');
  }

  // 2. Bar Assistant, after checking the image (and its current version) belongs to a cocktail on the
  //    public bar. Misses are remembered at the edge for a few minutes so junk URLs don't hammer the homelab.
  const notFound = () => {
    if (cache) defer(ctx, cache.put(cacheKey, errorResponse(404, 'Not found', MISS_TTL)));
    return finish(errorResponse(404, 'Not found', MISS_TTL));
  };
  // Only misses reach the homelab, and those are limited per IP (the site needs a few dozen at most).
  if (env.PHOTO_LIMITER) {
    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    if (!(await env.PHOTO_LIMITER.limit({ key: `photo:${ip}` })).success) {
      return new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '60' },
      });
    }
  }
  let cocktail: any;
  try {
    cocktail = await publicCocktail(env, ref.slug);
  } catch (err) {
    if (err instanceof BarAssistantError && err.status === 404) return notFound();
    return errorResponse(503, 'Photo temporarily unavailable');
  }
  const image = (cocktail.images ?? []).find((i: any) => String(i?.id) === ref.id);
  if (!image || photoVersion(image) !== ref.ver) return notFound();

  const got = await fetchFromBa(env, image, ref.variant);
  if (!got) return errorResponse(503, 'Photo temporarily unavailable');
  defer(ctx, storeR2(env, ref, got.bytes, got.type));
  return serve(got.bytes, got.type);
}

// ---------------------------------------------------------------------------
// Cron: copy every public photo into R2 and prune what is no longer public.
// ---------------------------------------------------------------------------

// Upstream requests per cron run, list pages included: under the free plan's 50 external subrequests.
export const WARM_SUBREQUESTS = 40;
// A photo that failed is skipped for this long, so a few broken images can't starve the rest.
export const WARM_FAIL_TTL = 24 * 3600;
const FAIL_PREFIX = 'photofail:';
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 10;

export interface WarmResult { wanted: number; fetched: number; failed: number; pruned: number; complete: boolean }

export async function warmPhotos(env: Env): Promise<WarmResult> {
  if (!env.PHOTOS) return { wanted: 0, fetched: 0, failed: 0, pruned: 0, complete: false };
  const budget = { left: WARM_SUBREQUESTS };

  // Every image of every cocktail in the public bar. If any page fails we still fill gaps but never prune.
  const wanted = new Map<string, { ref: PhotoRef; image: any }>();
  let complete = true;
  for (let page = 1; page <= LIST_MAX_PAGES; page++) {
    let raw: any;
    budget.left -= 3; // the read, and an edge cache call before and after it: those come out of the same 50
    try {
      raw = await baGet<any>(env, `/cocktails?bar_id=${encodeURIComponent(env.BA_BAR)}&include=images&per_page=${LIST_PAGE_SIZE}&page=${page}`);
    } catch {
      complete = false;
      break;
    }
    for (const c of raw.data ?? []) {
      const slug = String(c?.slug ?? '');
      if (!/^[a-z0-9-]{1,120}$/.test(slug)) continue;
      for (const image of c.images ?? []) {
        if (!/^\d{1,10}$/.test(String(image?.id ?? ''))) continue;
        for (const variant of ['thumb', 'full'] as const) {
          const ref = { slug, id: String(image.id), ver: photoVersion(image), variant };
          wanted.set(r2Key(ref), { ref, image });
        }
      }
    }
    const last = Number(raw.meta?.last_page ?? 1);
    if (page >= last) break;
    if (page === LIST_MAX_PAGES) complete = false;
  }

  const have = new Set<string>();
  let cursor: string | undefined;
  do {
    const listed = await env.PHOTOS.list({ prefix: 'cocktails/', cursor });
    for (const o of listed.objects) have.add(o.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  // Missing photos, recent failures last and the rest shuffled, so no fixed order can starve newer photos.
  const failedRecently = new Set<string>();
  let kvCursor: string | undefined;
  do {
    const listed = await env.CACHE.list({ prefix: FAIL_PREFIX, cursor: kvCursor });
    for (const k of listed.keys) failedRecently.add(k.name.slice(FAIL_PREFIX.length));
    kvCursor = listed.list_complete ? undefined : listed.cursor;
  } while (kvCursor);
  const missing = [...wanted.keys()].filter(k => !have.has(k) && !failedRecently.has(k));
  for (let i = missing.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [missing[i], missing[j]] = [missing[j]!, missing[i]!];
  }

  let fetched = 0;
  let failed = 0;
  for (const key of missing) {
    if (budget.left <= 0) break;
    const { ref, image } = wanted.get(key)!;
    const before = budget.left;
    const got = await fetchFromBa(env, image, ref.variant, budget);
    if (got) {
      await storeR2(env, ref, got.bytes, got.type);
      fetched++;
    } else if (budget.left < before) {
      // Only a real attempt counts as a failure (not one cut short by the budget).
      failed++;
      await env.CACHE.put(`${FAIL_PREFIX}${key}`, '1', { expirationTtl: WARM_FAIL_TTL });
    }
  }

  // Prune only after a full listing that still looks like the bar: an empty or much smaller answer
  // (wrong BA_BAR, restored database, BA hiccup) must never wipe the outage copy.
  let pruned = 0;
  const stale = [...have].filter(k => !wanted.has(k));
  const suspicious = wanted.size === 0 || (have.size >= 8 && stale.length > have.size / 2);
  if (complete && !suspicious) {
    for (let i = 0; i < stale.length; i += 1000) await env.PHOTOS.delete(stale.slice(i, i + 1000));
    pruned = stale.length;
  }
  if (complete && suspicious && stale.length) console.warn(`warmPhotos: skipped pruning ${stale.length} of ${have.size} photos`);
  return { wanted: wanted.size, fetched, failed, pruned, complete };
}
