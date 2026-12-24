// Bottle photos: GET /api/v2/bottle-photos/<bottle id>-<version>. They live in the same R2 bucket as the
// cocktail photos under bottles/, which the cocktail cleanup job never lists. A new photo is a new version, so
// a URL never changes what it shows.
import type { Env } from './env';
import { newId } from './nights';
import { photoHeaders, readCapped, sniffImageType } from './photos';

export const BOTTLE_PHOTO_PREFIX = '/api/v2/bottle-photos/';
export const MAX_BOTTLE_PHOTO_BYTES = 5 * 1024 * 1024;
const PATH = /^\/api\/v2\/bottle-photos\/([A-F0-9]{10})-([A-F0-9]{8})$/;
const YEAR = 365 * 24 * 3600;
const DAY = 24 * 3600;

export const bottlePhotoPath = (id: string, ver: string) => `${BOTTLE_PHOTO_PREFIX}${id}-${ver}`;
const key = (id: string, ver: string) => `bottles/${id}/${ver}`;

/** Stores the photo and returns its version, or null when the body isn't an image we serve (or is too big). */
export async function storeBottlePhoto(bucket: R2Bucket, id: string, req: Request): Promise<string | null> {
  const bytes = await readCapped(req, MAX_BOTTLE_PHOTO_BYTES);
  const type = bytes && sniffImageType(bytes);
  if (!bytes || !type) return null;
  const ver = newId(4);
  await bucket.put(key(id, ver), bytes, { httpMetadata: { contentType: type } });
  return ver;
}

export const deleteBottlePhoto = (bucket: R2Bucket, id: string, ver: string) => bucket.delete(key(id, ver));

export async function handleBottlePhoto(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  const url = new URL(req.url);
  const m = PATH.exec(url.pathname);
  const notFound = () => Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (!m) return notFound();
  const etag = `"${m[1]}-${m[2]}"`;
  if (req.headers.get('If-None-Match')?.includes(etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': `public, max-age=${YEAR}, immutable` } });
  }
  const send = (body: BodyInit | null, type: string) =>
    new Response(req.method === 'HEAD' ? null : body, { headers: photoHeaders(type, etag, YEAR) });

  // One edge entry per photo whatever the query string; a deleted photo is gone from the edge within a day.
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = new Request(`${url.origin}${url.pathname}`);
  const hit = await cache?.match(cacheKey);
  if (hit) return send(hit.body, hit.headers.get('Content-Type')!);

  const stored = await env.PHOTOS?.get(key(m[1]!, m[2]!));
  if (!stored) return notFound();
  const bytes = await stored.arrayBuffer();
  const type = sniffImageType(new Uint8Array(bytes)) ?? 'application/octet-stream';
  if (cache) ctx?.waitUntil(cache.put(cacheKey, new Response(bytes.slice(0), { headers: photoHeaders(type, etag, DAY) })));
  return send(bytes, type);
}
