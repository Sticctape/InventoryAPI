import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { suggestIngredient } from '../src/bottle-match';
import { handleBottlePhoto, photoPass } from '../src/bottle-photos';
import { parseBottleInput } from '../src/bottles';
import type { Env } from '../src/env';
import { warmPhotos } from '../src/photos';
import { JPEG, SPEC_COCKTAIL, WEBP, makeEnv, makeR2 } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
let env: Env;
let r2: ReturnType<typeof makeR2>;
let stock: Map<number, { name: string; in: boolean }>; // Bar Assistant's ingredients
let down: boolean;
let refuse: number | null;  // status Bar Assistant answers writes with
let writes: { path: string; token: string | null; body: any }[];
let pending: Promise<unknown>[];
let owner: string;

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
async function api(method: string, path: string, body?: unknown, token: string | null = owner) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  }, env, ctx());
  const text = await r.text();
  await Promise.all(pending.splice(0));
  return { status: r.status, body: JSON.parse(text) as any, text, headers: r.headers };
}
const login = async (password: string) => (await api('POST', '/login', { password }, null)).body.token as string;
const row = (id: string) => (env.DB as unknown as { raw: DatabaseSync }).raw.prepare('SELECT * FROM bottles WHERE id = ?').get(id) as any;
const later = () => { vi.setSystemTime(Date.now() + 61_000); };

const RITTENHOUSE = {
  brand: 'Rittenhouse', name: 'Straight Rye', kind: 'rye', style: 'Bottled-in-Bond', abv: 50, size_ml: 750, ingredient_id: 7,
  price_cents: 2299, notes: 'Top shelf, do not lend', upc: '096749702756', bought_on: '2025-12-29',
};
async function make(extra: Record<string, unknown> = {}) {
  const r = await api('POST', '/bottles', { ...RITTENHOUSE, level: 4, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body.bottle;
}
const level = (id: string, n: number) => api('POST', `/bottles/${id}/level`, { level: n });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  r2 = makeR2();
  env = makeEnv({ PHOTOS: r2 as unknown as R2Bucket, BA_SHELF_TOKEN: 'shelf-token', BA_UI_URL: 'https://ba-ui.test' });
  stock = new Map([[7, { name: 'Rye whiskey', in: true }], [8, { name: 'Green Chartreuse', in: false }], [9, { name: 'Campari', in: true }]]);
  down = false;
  refuse = null;
  writes = [];
  pending = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (down) throw new TypeError('offline');
    const h = new Headers(init?.headers);
    expect(h.get('Bar-Assistant-Bar-Id')).toBe('1');
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      writes.push({ path: url.pathname, token: h.get('Authorization'), body });
      if (refuse) return new Response('{}', { status: refuse });
      for (const id of body.ingredients) stock.get(id)!.in = url.pathname.endsWith('batch-store');
      return new Response(null, { status: 204 });
    }
    expect(h.get('Authorization')).toBe('Bearer ba-token');
    if (url.pathname === '/api/cocktails') return Response.json({ data: [{ ...SPEC_COCKTAIL, images: [] }], meta: { last_page: 1 } });
    expect(url.pathname).toBe('/api/ingredients');
    // Two per page, so reading every page is part of every test.
    const all = [...stock].filter(([, i]) => !url.searchParams.has('filter[bar_shelf]') || i.in).map(([id, i]) => ({ id, slug: `${id}`, name: i.name }));
    const page = Number(url.searchParams.get('page'));
    return Response.json({ data: all.slice((page - 1) * 2, page * 2), meta: { last_page: Math.max(1, Math.ceil(all.length / 2)) } });
  });
  owner = await login('own');
  return () => { vi.useRealTimers(); vi.unstubAllGlobals(); };
});

describe('who sees what', () => {
  it('gives everyone signed in the shelf without prices, levels, notes or anything from Bar Assistant', async () => {
    const b = await make({ spares: 2 });
    await api('POST', `/bottles/${b.id}/photo`, JPEG);
    for (const token of [await login('cus'), await login('frd'), await login('stf'), owner]) {
      const r = await api('GET', '/shelf', undefined, token);
      expect(r.status).toBe(200);
      expect(r.body.bottles).toHaveLength(1);
      expect(Object.keys(r.body.bottles[0]).sort()).toEqual(['abv', 'brand', 'kind', 'name', 'photo', 'style']);
      expect(r.text).not.toMatch(/2299|lend|096749702756|2025-12|750|level|spare|price|ingredient|ba-ui/i);
    }
  });

  it('tells nobody else what is on the shelf', async () => {
    await make();
    for (const token of [null, 'nonsense', `${await login('cus')}x`]) {
      const r = await api('GET', '/shelf', undefined, token);
      expect([r.status, r.body.code, r.headers.get('Cache-Control')]).toEqual([401, 'login_required', 'no-store']);
      expect(r.text).not.toContain('Rittenhouse');
    }
  });

  it('keeps every other route to the owner', async () => {
    const b = await make();
    const calls: [string, string, unknown?][] = [
      ['GET', '/bottles'], ['GET', '/bottles/ingredients'], ['POST', '/bottles', RITTENHOUSE], ['PATCH', `/bottles/${b.id}`, { version: 1, name: 'x' }],
      ['DELETE', `/bottles/${b.id}`], ['POST', `/bottles/${b.id}/level`, { level: 0 }], ['POST', `/bottles/${b.id}/stock`, { in_stock: false }],
      ['POST', `/bottles/${b.id}/photo`, JPEG], ['DELETE', `/bottles/${b.id}/photo`],
    ];
    for (const password of [null, 'cus', 'frd', 'stf']) {
      const token = password && await login(password);
      for (const [m, p, body] of calls) {
        const r = await api(m, p, body, token);
        expect(r.status, `${m} ${p} as ${password}`).toBe(password ? 403 : 401);
        expect(r.text).not.toContain('Rittenhouse');
      }
    }
    expect(row(b.id).level_ml).toBe(750);
    expect(writes).toEqual([]);
  });

  it('takes finished and unlisted bottles off the shelf, but not uncounted ones', async () => {
    const a = await make({ brand: 'A' });
    await make({ brand: 'B', level: null });
    await make({ brand: 'C', listed: false });
    const d = await make({ brand: 'D', spares: 1 });
    await level(a.id, 0);
    await level(d.id, 0);
    expect((await api('GET', '/shelf', undefined, await login('cus'))).body.bottles.map((b: any) => b.brand)).toEqual(['B', 'D']);
  });

  it('works for guests and the owner while Bar Assistant is down', async () => {
    const b = await make();
    down = true;
    later();
    expect((await api('GET', '/shelf', undefined, await login('cus'))).body.bottles).toHaveLength(1);
    const r = await api('GET', '/bottles');
    expect(r.body).toMatchObject({ stock_checked: false, bottles: [{ ingredient: { name: 'Rye whiskey', in_stock: null, missing: false }, offer: null }] });
    expect((await level(b.id, 0)).body.bottle).toMatchObject({ level_ml: 0, offer: null });
  });
});

describe('levels', () => {
  it('stores quarters as milliliters and marks when it was counted', async () => {
    const b = await make({ level: null });
    expect(b).toMatchObject({ level_ml: null, counted_at: null });
    const got = [];
    for (const n of [4, 3, 2, 1, 0]) got.push((await level(b.id, n)).body.bottle.level_ml);
    expect(got).toEqual([750, 563, 375, 188, 0]);
    expect(row(b.id).counted_at).toBeTruthy();
    for (const bad of [5, -1, 1.5, '2', null]) expect((await api('POST', `/bottles/${b.id}/level`, { level: bad })).status).toBe(400);
  });

  it('opens a spare only from empty, once', async () => {
    const b = await make({ spares: 2 });
    const open = () => api('POST', `/bottles/${b.id}/level`, { open_spare: true });
    expect((await open()).status).toBe(409);
    await level(b.id, 0);
    const [first, second] = [await open(), await open()];
    expect(first.body.bottle).toMatchObject({ level_ml: 750, spares: 1 });
    expect(second.body.code).toBe('no_spare');
  });

  it('keeps the fill when the size is corrected', async () => {
    const b = await make({ level: 2 });
    const r = await api('PATCH', `/bottles/${b.id}`, { version: b.version, size_ml: 1000 });
    expect(r.body.bottle).toMatchObject({ size_ml: 1000, level_ml: 500 });
  });
});

describe('Bar Assistant stock', () => {
  it('offers to mark an ingredient out when its last bottle is finished, and changes nothing until asked', async () => {
    const a = await make({ brand: 'A' });
    const b = await make({ brand: 'B' });
    expect((await level(a.id, 0)).body.bottle.offer).toBeNull(); // B still has some
    expect((await level(b.id, 0)).body.bottle.offer).toBe('out');
    expect(writes).toEqual([]);
    const r = await api('POST', `/bottles/${b.id}/stock`, { in_stock: false });
    expect(r.body.bottle).toMatchObject({ offer: null, ingredient: { in_stock: false } });
    expect(writes).toEqual([{ path: '/api/bars/1/inventory/ingredients/batch-delete', token: 'Bearer shelf-token', body: { ingredients: [7] } }]);
    later();
    expect((await api('GET', '/bottles')).body.bottles[0].ingredient.in_stock).toBe(false);
  });

  it('does not offer it while another bottle is uncounted or a spare is left', async () => {
    const a = await make({ brand: 'A' });
    const other = await make({ brand: 'B', level: null });
    expect((await level(a.id, 0)).body.bottle.offer).toBeNull();
    await api('DELETE', `/bottles/${other.id}`);
    await api('PATCH', `/bottles/${a.id}`, { version: 1, spares: 1 });
    expect((await level(a.id, 0)).body.bottle.offer).toBeNull();
  });

  it('offers to mark an ingredient in again, but not on the word of an uncounted bottle', async () => {
    const b = await make({ ingredient_id: 8, level: null });
    expect(b.offer).toBeNull();
    expect((await level(b.id, 2)).body.bottle.offer).toBe('in');
    expect((await api('POST', `/bottles/${b.id}/stock`, { in_stock: true })).body.bottle.offer).toBeNull();
    expect(writes[0]!.path).toBe('/api/bars/1/inventory/ingredients/batch-store');
  });

  it('says so when it may not or could not change stock', async () => {
    const b = await make();
    const mark = () => api('POST', `/bottles/${b.id}/stock`, { in_stock: false });
    refuse = 403;
    expect((await mark()).body.code).toBe('ba_forbidden');
    refuse = 500;
    expect((await mark()).body.code).toBe('ba_unavailable');
    down = true;
    expect((await mark()).body.code).toBe('ba_unavailable');
    env.BA_SHELF_TOKEN = undefined;
    expect((await mark()).body.code).toBe('not_configured');
    down = false;
    expect((await api('GET', '/bottles')).body).toMatchObject({ can_mark: false, ba_url: 'https://ba-ui.test', bottles: [{ ingredient: { in_stock: true } }] });
    const loose = await make({ ingredient_id: null });
    expect((await api('POST', `/bottles/${loose.id}/stock`, { in_stock: false })).body.code).toBe('not_linked');
  });

  it('flags a link whose ingredient was deleted, and still saves the bottle', async () => {
    const b = await make();
    stock.delete(7);
    later();
    const r = await api('PATCH', `/bottles/${b.id}`, { version: 1, ingredient_id: 7, notes: 'still here' });
    expect(r.body.bottle.ingredient).toEqual({ id: 7, name: 'Rye whiskey', in_stock: null, missing: true });
    expect((await api('PATCH', `/bottles/${b.id}`, { version: 2, ingredient_id: 99 })).body.code).toBe('unknown_ingredient');
  });
});

describe('editing', () => {
  it('refuses a save on top of a newer one, and level taps do not make a save stale', async () => {
    const b = await make();
    await level(b.id, 1);
    expect((await api('PATCH', `/bottles/${b.id}`, { version: 1, name: 'New' })).body.bottle).toMatchObject({ name: 'New', level_ml: 188, version: 2 });
    expect((await api('PATCH', `/bottles/${b.id}`, { version: 1, name: 'Late' })).body.code).toBe('stale');
  });

  it('validates input', async () => {
    for (const bad of [
      { brand: '' }, { name: '  ' }, { kind: 'wine' }, { size_ml: 0 }, { size_ml: 1.5 }, { abv: 101 }, { abv: '40' }, { spares: -1 },
      { price_cents: 1.5 }, { bought_on: '2026-02-30' }, { upc: '12ab' }, { listed: 1 }, { ingredient_id: 'x' },
    ]) expect(typeof parseBottleInput(bad), JSON.stringify(bad)).toBe('string');
    expect(parseBottleInput({ level_ml: 5, version: 3, 'name = 1; --': 1 })).toEqual({});
    expect((await api('POST', '/bottles', { brand: 'A', name: 'B' })).status).toBe(400);
  });

  it('imports a bottle once', async () => {
    await make({ legacy_id: 'old-1' });
    expect((await api('POST', '/bottles', { ...RITTENHOUSE, legacy_id: 'old-1' })).body.code).toBe('imported');
  });
});

describe('photos', () => {
  const get = (path: string, init?: RequestInit) => handleBottlePhoto(new Request(`https://streeter.cc${path}`, init), env, ctx());

  it('stores, replaces and deletes a photo with its bottle', async () => {
    const b = await make();
    const first = (await api('POST', `/bottles/${b.id}/photo`, JPEG)).body.bottle.photo;
    const r = await get(first);
    expect([r.status, r.headers.get('Content-Type')]).toEqual([200, 'image/jpeg']);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(JPEG);
    const second = (await api('POST', `/bottles/${b.id}/photo`, WEBP)).body.bottle.photo;
    expect(second).not.toBe(first);
    expect((await get(first)).status).toBe(404);
    expect((await get(second)).headers.get('Content-Type')).toBe('image/webp');
    await api('DELETE', `/bottles/${b.id}`);
    expect(r2.map.size).toBe(0);
  });

  it('refuses anything that is not a photo', async () => {
    const b = await make();
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
    expect((await api('POST', `/bottles/${b.id}/photo`, svg)).body.code).toBe('bad_photo');
    const huge = new Uint8Array(5 * 1024 * 1024 + 1);
    huge.set(JPEG);
    expect((await api('POST', `/bottles/${b.id}/photo`, huge)).body.code).toBe('bad_photo');
    expect((await get('/api/v2/bottle-photos/../x')).status).toBe(404);
    expect((await get(`/api/v2/bottle-photos/AAAAAAAAAA-BBBBBBBB/${await photoPass(env)}`)).status).toBe(404);
  });

  it('only opens with the pass that signed-in people get, and that one runs out', async () => {
    const edge = new Map<string, Response>();
    vi.stubGlobal('caches', { default: {
      match: async (k: Request) => edge.get(k.url)?.clone(),
      put: async (k: Request, r: Response) => { edge.set(k.url, r); },
    } });
    const b = await make();
    await api('POST', `/bottles/${b.id}/photo`, JPEG);
    const shown = async (password: string) => (await api('GET', '/shelf', undefined, await login(password))).body.bottles[0].photo as string;
    const photo = await shown('cus');
    expect(await shown('own'), 'one address for everyone').toBe(photo);
    const [, address, pass] = /^(.+)\/([0-9a-f]{40})$/.exec(photo)!;
    const ok = await get(photo);
    expect([ok.status, ok.headers.get('Cache-Control')]).toEqual([200, 'private, max-age=86400, immutable']);
    await Promise.all(pending.splice(0));
    expect([...edge.keys()], 'one copy at the edge whatever the pass').toEqual([`https://streeter.cc${address}`]);
    const etag = { headers: { 'If-None-Match': ok.headers.get('ETag')! } };

    // Neither the copy at the edge nor one a browser still has gets around the pass.
    for (const bad of [address!, `${address}/`, `${address}/${'0'.repeat(40)}`, `${address}/${pass!.toUpperCase()}`, `${address}/${pass}0`, `${address}?${pass}`]) {
      for (const init of [undefined, { method: 'HEAD' }, etag]) {
        const r = await get(bad, init);
        expect([r.status, r.headers.get('Cache-Control')], bad).toEqual([404, 'no-store']);
      }
    }
    const again = await get(photo, etag);
    expect([again.status, again.headers.get('Cache-Control')]).toEqual([304, 'private, max-age=86400, immutable']);

    const day = 24 * 3600_000;
    vi.setSystemTime(Date.now() + day);
    expect((await get(photo)).status, 'a page left open overnight').toBe(200);
    expect(await shown('cus')).not.toBe(photo);
    vi.setSystemTime(Date.now() + day);
    expect((await get(photo)).status).toBe(404);
    expect((await get(await shown('cus'))).status).toBe(200);
  });

  it('survives the cocktail photo cleanup', async () => {
    const b = await make();
    await api('POST', `/bottles/${b.id}/photo`, JPEG);
    await warmPhotos(env);
    expect(r2.map.size).toBe(1);
  });
});

describe('ingredient suggestions', () => {
  const list = ['Rye whiskey', 'Bourbon whiskey', 'Scotch whisky', 'Rum', 'Jamaican rum', 'Cynar', 'Falernum', 'Vodka', 'Cherry liqueur', 'Tequila reposado', 'Tequila']
    .map((name, id) => ({ id, name }));
  it.each([
    ['Rittenhouse', 'Straight Rye Whisky', 'rye', null, 'Rye whiskey'],
    ['Wild Turkey', 'Rare Breed', 'rye', 'Barrel Proof', 'Rye whiskey'],
    ['Woodford Reserve', 'Kentucky Straight Bourbon', 'bourbon', null, 'Bourbon whiskey'],
    ['The Dalmore', '12 Year Scotch', 'scotch', 'Single Malt', 'Scotch whisky'],
    ['Appleton Estate', '8 Year', 'rum', 'Jamaican', 'Jamaican rum'],
    ['Plantaray', 'O.F.T.D Rum', 'rum', null, 'Rum'],
    ['Cynar', 'Ricetta Originale', 'amaro', null, 'Cynar'],
    ['Velvet Falernum', 'Liqueur', 'liqueur', null, 'Falernum'],
    ['1800', 'Reposado Tequila', 'tequila', null, 'Tequila reposado'],
    ["Tito's", 'Vodka', 'vodka', null, 'Vodka'],
    ['St. George', 'Spiced Pear', 'liqueur', null, null],
  ])('%s %s', (brand, name, kind, style, want) => {
    expect(suggestIngredient({ brand, name, kind, style }, list)?.name ?? null).toBe(want);
  });
});
