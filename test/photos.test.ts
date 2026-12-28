import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import worker from '../src/index';
import { withSecurityHeaders } from '../src/security';
import { fetchFromBa, parsePhotoPath, photoVersion, sniffImageType, upstreamUrls, warmPhotos, WARM_SUBREQUESTS } from '../src/photos';
import { JPEG, OTHER_BAR_COCKTAIL, SPEC_COCKTAIL, WEBP, makeEnv, makeR2, mockBa } from './helpers';

const V = photoVersion(SPEC_COCKTAIL.images[0]);
const V2 = photoVersion(OTHER_BAR_COCKTAIL.images[0]);
const FW = `/api/v2/photos/final-ward-1/9-${V}`;
import type { Env } from '../src/env';

let env: Env;
let r2: ReturnType<typeof makeR2>;
let ba: ReturnType<typeof mockBa>;

const get = (path: string, headers: Record<string, string> = {}) =>
  worker.fetch!(new Request(`https://streeter.cc${path}`, { headers }) as never, env, undefined as never) as Promise<Response>;

beforeEach(() => {
  r2 = makeR2();
  env = makeEnv({ PHOTOS: r2 as unknown as R2Bucket });
  ba = mockBa();
  vi.stubGlobal('fetch', ba.fn);
});
afterEach(() => vi.unstubAllGlobals());

describe('cocktail JSON', () => {
  it('points photos at the proxy, never at Bar Assistant', async () => {
    const r = await app.request('/api/v2/cocktails/final-ward-1', { headers: { Origin: 'https://streeter.cc' } }, env);
    const c = await r.json() as Record<string, unknown>;
    expect(c.image).toBe(FW);
    expect(c.thumb).toBe(`${FW}/thumb`);
    expect(c.placeholder).toBe('HBkSHYSIeHiPiHh8eJd4eTN0EEQG');
    expect(JSON.stringify(c)).not.toContain('ba.test');
  });

  it('does not serve cocktails from another bar the token can see', async () => {
    const r = await app.request('/api/v2/cocktails/secret-2', { headers: { Origin: 'https://streeter.cc' } }, env);
    expect(r.status).toBe(404);
  });
});

describe('photo proxy', () => {
  it('serves a public photo from BA, then from R2 when the homelab is down', async () => {
    const r = await get(FW);
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('image/jpeg');
    expect(r.headers.get('Cache-Control')).toContain('immutable');
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(JPEG);
    await vi.waitFor(() => expect(r2.map.has(`cocktails/final-ward-1/9-${V}/full`)).toBe(true));

    ba.state.down = true;
    ba.calls.length = 0;
    const again = await get(FW);
    expect(again.status).toBe(200);
    expect(ba.calls).toEqual([]);
  });

  it('serves the BA thumbnail for /thumb', async () => {
    const r = await get(`${FW}/thumb`);
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('image/webp');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(WEBP);
  });

  it('refuses photos of cocktails outside the public bar', async () => {
    const r = await get(`/api/v2/photos/secret-2/77-${V2}`);
    expect(r.status).toBe(404);
    expect(ba.calls.some(u => u.includes('/uploads/'))).toBe(false);
  });

  it('refuses an image id that does not belong to the cocktail', async () => {
    const r = await get(`/api/v2/photos/final-ward-1/77-${V2}`);
    expect(r.status).toBe(404);
    expect(ba.calls.some(u => u.includes('/uploads/') || u.includes('/images/'))).toBe(false);
  });

  it('refuses numeric ids in place of the slug', async () => {
    expect((await get(`/api/v2/photos/42/9-${V}`)).status).toBe(404);
  });

  it('rejects malformed paths and methods', async () => {
    expect((await get('/api/v2/photos/../../etc/9')).status).toBe(404);
    expect((await get(`${FW}/original`)).status).toBe(404);
    const post = await worker.fetch!(new Request(`https://streeter.cc${FW}`, { method: 'POST' }) as never, env, undefined as never);
    expect(post.status).toBe(405);
  });

  it('refuses non-image bytes from upstream (no HTML or SVG passthrough)', async () => {
    ba.state.photoBody = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const r = await get(FW);
    expect(r.status).toBe(503);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r2.map.size).toBe(0);
  });

  it('returns 503 (not cached) when BA is down and there is no copy', async () => {
    ba.state.down = true;
    const r = await get(FW);
    expect(r.status).toBe(503);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('answers If-None-Match with 304', async () => {
    const r = await get(FW, { 'If-None-Match': `W/"x", "9-${V}-full"` });
    expect(r.status).toBe(304);
    expect(r.headers.get('Content-Type')).toBeNull();
  });

  it('refuses a stale version (photo replaced under the same id)', async () => {
    const r = await get('/api/v2/photos/final-ward-1/9-00000000');
    expect(r.status).toBe(404);
    expect(ba.calls.some(u => u.includes('/uploads/'))).toBe(false);
  });

  it('answers HEAD without a body', async () => {
    const r = await worker.fetch!(new Request(`https://streeter.cc${FW}`, { method: 'HEAD' }) as never, env, undefined as never);
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('image/jpeg');
    expect(r.body).toBeNull();
  });

  it('does not follow redirects from upstream', async () => {
    ba.state.photoStatus = 302;
    const r = await get(FW);
    expect(r.status).toBe(503);
  });

  it('refuses bodies over 10 MB', async () => {
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(JPEG);
    ba.state.photoBody = big;
    const r = await get(FW);
    expect(r.status).toBe(503);
  });
});

describe('photo rate limit', () => {
  it('limits only requests that would reach Bar Assistant', async () => {
    await r2.put(`cocktails/final-ward-1/9-${V}/full`, JPEG, { httpMetadata: { contentType: 'image/jpeg' } });
    env.PHOTO_LIMITER = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    expect((await get(FW)).status).toBe(200); // R2 copy: no limit
    const r = await get(`${FW}/thumb`);         // would go to BA
    expect(r.status).toBe(429);
    expect(ba.calls).toEqual([]);
  });
});

describe('helpers', () => {
  it('stops at the subrequest budget', async () => {
    const budget = { left: 1 };
    const got = await fetchFromBa(env, { id: 9, url: 'https://ba.test/nope.jpg', file_path: 'cocktails/1/final-ward.jpg' }, 'full', budget);
    expect(got).toBeNull();
    expect(budget.left).toBe(0);
    expect(ba.calls).toEqual(['https://ba.test/nope.jpg']);
  });

  it('parses only canonical photo paths', () => {
    expect(parsePhotoPath('/api/v2/photos/final-ward-1/9-0a1b2c3d')).toEqual({ slug: 'final-ward-1', id: '9', ver: '0a1b2c3d', variant: 'full' });
    expect(parsePhotoPath('/api/v2/photos/final-ward-1/9-0a1b2c3d/thumb')?.variant).toBe('thumb');
    expect(parsePhotoPath('/api/v2/photos/final-ward-1/9')).toBeNull();
    expect(parsePhotoPath('/api/v2/photos/Final-Ward-1/9-0a1b2c3d')).toBeNull();
    expect(parsePhotoPath('/api/v2/photos/a b/9')).toBeNull();
    expect(parsePhotoPath('/api/v2/photos/x/9/thumb/more')).toBeNull();
  });

  it('only builds upstream URLs on the Bar Assistant host', () => {
    expect(upstreamUrls(env, { id: 9, url: 'https://evil.test/x.jpg', file_path: 'cocktails/1/a.jpg' }, 'full'))
      .toEqual(['https://ba.test/uploads/cocktails/1/a.jpg']);
    expect(upstreamUrls(env, { id: 9, file_path: '../../.env' }, 'full')).toEqual([]);
    expect(upstreamUrls(env, { id: 9, url: 'http://localhost/uploads/a.jpg', file_path: 'cocktails/1/a.jpg' }, 'full'))
      .toEqual(['https://ba.test/uploads/cocktails/1/a.jpg']);
  });

  it('sniffs image types by magic bytes', () => {
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(WEBP)).toBe('image/webp');
    expect(sniffImageType(new TextEncoder().encode('<html><body>hello</body></html>'))).toBeNull();
  });
});

describe('warmPhotos cron', () => {
  it('copies public photos into R2 and prunes everything else', async () => {
    await r2.put('cocktails/secret-2/77-aaaaaaaa/full', JPEG);
    await r2.put('cocktails/final-ward-1/9-bbbbbbbb/full', JPEG); // the same image id before it was replaced
    const res = await warmPhotos(env);
    expect(res).toMatchObject({ complete: true, fetched: 2, pruned: 2 });
    expect([...r2.map.keys()].sort()).toEqual([`cocktails/final-ward-1/9-${V}/full`, `cocktails/final-ward-1/9-${V}/thumb`]);
  });

  it('never prunes when Bar Assistant is unreachable', async () => {
    await r2.put(`cocktails/final-ward-1/9-${V}/full`, JPEG);
    ba.state.down = true;
    const res = await warmPhotos(env);
    expect(res.complete).toBe(false);
    expect(r2.map.has(`cocktails/final-ward-1/9-${V}/full`)).toBe(true);
  });

  it('never prunes when the bar suddenly looks empty or much smaller', async () => {
    for (let i = 0; i < 10; i++) await r2.put(`cocktails/drink-${i}/${i}-aaaaaaaa/full`, JPEG);
    const res = await warmPhotos(env);
    expect(res.pruned).toBe(0);
    expect(r2.map.size).toBe(12); // 10 kept + 2 new
  });

  it('skips a photo that failed for a day, so it cannot starve the others', async () => {
    ba.state.photoStatus = 500; // full-size fails, thumb works
    const first = await warmPhotos(env);
    expect(first).toMatchObject({ fetched: 1, failed: 1 });
    ba.calls.length = 0;
    const second = await warmPhotos(env);
    expect(second).toMatchObject({ fetched: 0, failed: 0 });
    expect(ba.calls.some(u => u.includes('/uploads/'))).toBe(false);
  });

  it('counts the edge cache calls around the list too, which come out of the same 50', async () => {
    let calls = 0;
    vi.stubGlobal('caches', { default: { match: async () => { calls++; }, put: async () => { calls++; } } });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      calls++;
      const url = new URL(String(input));
      if (url.pathname !== '/api/cocktails') return new Response(null, { status: 500 });
      const page = Number(url.searchParams.get('page'));
      const data = Array.from({ length: 100 }, (_, i) => ({ slug: `drink-${page}-${i}`, images: [{ ...SPEC_COCKTAIL.images[0], id: page * 100 + i }] }));
      return Response.json({ data, meta: { last_page: 5 } });
    });
    expect(await warmPhotos(env)).toMatchObject({ complete: true });
    expect(calls).toBe(WARM_SUBREQUESTS);
  });
});

describe('security headers', () => {
  const API_CSP = "default-src 'none'; frame-ancestors 'none'";
  const expectApiHeaders = (r: Response) => {
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(r.headers.get('Content-Security-Policy')).toBe(API_CSP);
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
  };

  it('are on API responses, errors, 404s and CORS refusals', async () => {
    expectApiHeaders(await get('/api/v2/me', { Origin: 'https://streeter.cc' }));
    expectApiHeaders(await get('/api/v2/nope', { Origin: 'https://streeter.cc' }));
    expectApiHeaders(await get('/api/v2/me', { Origin: 'https://evil.test' }));
    ba.state.down = true;
    const down = await get('/api/v2/cocktails/final-ward-1', { Origin: 'https://streeter.cc' });
    expect(down.status).toBe(502);
    expectApiHeaders(down);
    // WebSocket refusals (outside Hono) too.
    expectApiHeaders(await get('/api/v2/queue/ws', { Upgrade: 'websocket', Origin: 'https://streeter.cc' }));
  });

  it('keep the photo proxy\'s own stricter CSP', async () => {
    const r = await get(FW);
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
    expectApiHeaders(await get('/api/v2/photos/nope'));
  });

  it('leave 101 upgrades alone and copy responses with immutable headers', () => {
    const upgrade = { status: 101, headers: { has: () => false, set: () => { throw new Error('immutable'); } } } as unknown as Response;
    expect(withSecurityHeaders(upgrade)).toBe(upgrade);
    const frozen = new Response('x', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    Object.defineProperty(frozen, 'headers', { value: new Proxy(frozen.headers, {
      get: (t, p) => (p === 'set' ? () => { throw new TypeError('immutable'); } : Reflect.get(t, p, t).bind?.(t) ?? Reflect.get(t, p, t)),
    }) });
    const out = withSecurityHeaders(frozen);
    expect(out).not.toBe(frozen);
    expect(out.headers.get('Content-Type')).toBe('text/plain');
    expectApiHeaders(out);
  });
});
