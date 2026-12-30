// Bottle photos: GET /api/v2/bottle-photos/<bottle id>-<version>/<pass>, for signed-in people only. They live in the
// same R2 bucket as the cocktail photos under bottles/, which the cocktail cleanup job never lists. A new photo is a
// new version, so a URL never changes what it shows.
// An ingredient we keep no bottle of has its picture from Bar Assistant: .../bottle-photos/ba-<image id>-<version>/<pass>,
// copied to the bucket under ingredients/ the first time somebody looks at it.
import { secretCode } from './auth';
import { BA_TIMING } from './ba';
import { knownImage } from './ba-shelf';
import type { Env } from './env';
import { newId } from './nights';
import { fetchFromBa, photoHeaders, readCapped, sniffImageType } from './photos';

export const BOTTLE_PHOTO_PREFIX = '/api/v2/bottle-photos/';
export const MAX_BOTTLE_PHOTO_BYTES = 5 * 1024 * 1024;
const PATH = /^\/api\/v2\/bottle-photos\/([A-F0-9]{10}-[A-F0-9]{8}|ba-[1-9]\d{0,9}-[0-9a-f]{8})\/([0-9a-f]{40})$/;
const DAY = 24 * 3600;
const MISS_S = 300; // a picture Bar Assistant didn't give is not asked for again this long

// An <img> can't send a login, so the address carries a pass that only signed-in people are told. One pass opens every
// bottle photo. There is a new one each day, and yesterday's still works, so a page left open keeps its photos.
const passFor = (env: Env, day: number) => secretCode(`bottle-photos:${day}`, env);
const today = () => Math.floor(Date.now() / (DAY * 1000));
export const photoPass = (env: Env) => passFor(env, today());

export const bottlePhotoPath = (id: string, ver: string, pass: string) => `${BOTTLE_PHOTO_PREFIX}${id}-${ver}/${pass}`;
export const baPhotoPath = (image: number, ver: string, pass: string) => `${BOTTLE_PHOTO_PREFIX}ba-${image}-${ver}/${pass}`;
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

const baKey = (image: string, ver: string) => `ingredients/${image}/${ver}`;

/** Bar Assistant's small version of the picture, which is plenty for a tile. Null for a picture of nothing we know. */
async function copyFromBa(env: Env, image: number, ver: string, ctx?: ExecutionContext): Promise<ArrayBuffer | null> {
  if (!await knownImage(env, image, ver)) return null;
  const got = await fetchFromBa(env, { id: image }, 'thumb', undefined, AbortSignal.timeout(BA_TIMING.timeoutMs));
  if (!got) return null;
  const save = env.PHOTOS?.put(baKey(String(image), ver), got.bytes.slice(), { httpMetadata: { contentType: got.type } });
  if (save) ctx?.waitUntil(save.catch(err => console.error('Saving a picture from Bar Assistant failed', err)));
  return got.bytes.slice().buffer as ArrayBuffer;
}

export async function handleBottlePhoto(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  const url = new URL(req.url);
  const m = PATH.exec(url.pathname);
  const notFound = () => Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (!m) return notFound();
  if (m[2] !== await photoPass(env) && m[2] !== await passFor(env, today() - 1)) return notFound();
  const name = m[1]!;
  const etag = `"${name}"`;
  const forBrowser = `private, max-age=${DAY}, immutable`;
  if (req.headers.get('If-None-Match')?.includes(etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': forBrowser } });
  }
  const send = (body: BodyInit | null, type: string) => {
    const headers = photoHeaders(type, etag, DAY);
    headers.set('Cache-Control', forBrowser);
    return new Response(req.method === 'HEAD' ? null : body, { headers });
  };

  // One edge entry per photo, whatever the pass or query string; a deleted photo is gone from the edge within a day.
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = new Request(`${url.origin}${BOTTLE_PHOTO_PREFIX}${name}`);
  const hit = await cache?.match(cacheKey);
  if (hit?.status === 404) return notFound();
  if (hit) return send(hit.body, hit.headers.get('Content-Type')!);

  const [id, ver] = name.replace(/^ba-/, '').split('-') as [string, string];
  const stored = await env.PHOTOS?.get(name.startsWith('ba-') ? baKey(id, ver) : key(id, ver));
  let bytes = await stored?.arrayBuffer() ?? null;
  if (!bytes && name.startsWith('ba-')) {
    bytes = await copyFromBa(env, Number(id), ver, ctx);
    if (!bytes && cache) ctx?.waitUntil(cache.put(cacheKey, Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': `public, max-age=${MISS_S}` } })));
  }
  if (!bytes) return notFound();
  const type = sniffImageType(new Uint8Array(bytes)) ?? 'application/octet-stream';
  if (cache) ctx?.waitUntil(cache.put(cacheKey, new Response(bytes.slice(0), { headers: photoHeaders(type, etag, DAY) })));
  return send(bytes, type);
}
