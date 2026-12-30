import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { STOCK_TIMING, forgetHangingStock } from '../src/ba-shelf';
import { isGeneral, kindOf } from '../src/bottle-kind';
import { handleBottlePhoto } from '../src/bottle-photos';
import type { Env } from '../src/env';
import { fakeStock } from './ba-stock';
import { JPEG, WEBP, makeEnv, makeR2 } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
let env: Env;
let ba: ReturnType<typeof fakeStock>;
let r2: ReturnType<typeof makeR2>;
let pending: Promise<unknown>[];
let owner: string, staff: string, guest: string;

const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
async function api(method: string, path: string, body?: unknown, token: string | null = owner) {
  const r = await app.request(`/api/v2${path}`, {
    method, headers: { Origin: 'https://streeter.cc', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text) as any, text };
}
const minutes = (n: number) => vi.setSystemTime(Date.now() + n * 60_000);
const mark = (id: number, in_stock: boolean, token = owner) => api('POST', `/stock/${id}`, { in_stock }, token);
const item = async (id: number, token = owner) => (await api('GET', '/stock', undefined, token)).body.items.find((i: any) => i.id === id);
const shelf = async (): Promise<any[]> => { const r = await api('GET', '/shelf', undefined, guest); await settle(); return r.body.bottles; };
const names = async () => (await shelf()).map(b => b.name);
const isIn = (id: number) => ba.all.get(id)!.in;
const sent = () => ba.writes.map(w => [w.path.split('/').pop(), w.body.ingredients ?? w.body.name ?? 'photo']);
async function bottle(ingredient_id: number, extra: object = {}) {
  const r = await api('POST', '/bottles', { brand: 'Brand', name: `Bottle ${ingredient_id}`, kind: 'gin', size_ml: 750, ingredient_id, level: 2, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body.bottle.id as string;
}
const row = (id: string) => raw().prepare('SELECT level_ml, spares, counted_at, listed, version FROM bottles WHERE id = ?').get(id) as any;
const photo = `data:image/png;base64,${Buffer.from(JPEG).toString('base64')}`; // says PNG, is a JPEG
const add = (extra: object = {}) => api('POST', '/stock', { name: 'Roku Gin', kind: 'gin', abv: 43, parent_id: 1, ...extra });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  forgetHangingStock();
  Object.assign(STOCK_TIMING, { guestWaitMs: 2500, turnRetryMs: 5, turnTries: 40 });
  r2 = makeR2();
  env = makeEnv({ PHOTOS: r2 as unknown as R2Bucket, BA_SHELF_TOKEN: 'shelf-token', BA_UI_URL: 'https://ba-ui.test' });
  ba = fakeStock([
    [1, { name: 'Gin', in: true, strength: 40, image: 91 }],
    [2, { name: 'Citadelle Gin', in: true, strength: 44, up: 1, image: 92 }],
    [3, { name: 'Knickerbocker Gin', in: true, strength: 42.5, up: 1 }],
    [4, { name: 'Juices', in: false }],
    [5, { name: 'Lime juice', in: true, up: 4 }],
    [6, { name: 'Simple Syrup', in: true }],
    [7, { name: 'Honey Syrup', in: true, up: 6 }],
    [8, { name: 'Orange Liqueur', in: true, strength: 40 }],
    [9, { name: 'Seedlip Spice 94', in: true, image: 99 }],
    [10, { name: 'Old Tom Gin', in: false, strength: 40, up: 1, image: 90 }],
  ]);
  pending = [];
  vi.stubGlobal('fetch', ba.fetch);
  const login = async (password: string) => (await api('POST', '/login', { password }, null)).body.token as string;
  [owner, staff, guest] = [await login('own'), await login('stf'), await login('cus')];
  return () => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); };
});

describe('who may do what', () => {
  it('lets staff see and mark, only the owner add, and guests nothing', async () => {
    const calls: [string, string, unknown?][] = [['GET', '/stock'], ['POST', '/stock/2', { in_stock: false }], ['POST', '/stock', { name: 'X', kind: null }], ['POST', '/stock/2/shelf', { shown: false }]];
    for (const [token, want] of [[null, [401, 401, 401, 401]], [guest, [403, 403, 403, 403]], [staff, [200, 200, 403, 403]]] as const) {
      expect(await Promise.all(calls.map(async ([m, p, b]) => (await api(m, p, b, token)).status))).toEqual(want);
    }
    expect(sent()).toEqual([['batch-delete', [2]]]);
  });

  it('tells staff nothing about the bottles, and nobody the key or what Bar Assistant has in its notes', async () => {
    await bottle(2);
    const [mine, theirs] = [await api('GET', '/stock'), await api('GET', '/stock', undefined, staff)];
    expect(mine.body).toMatchObject({ checked: true, can_mark: true, can_add: true, ba_url: 'https://ba-ui.test' });
    expect(theirs.body).toMatchObject({ checked: true, can_mark: true, can_add: false, ba_url: null });
    expect(theirs.text).not.toMatch(/level_ml|spares|Bottle 2/);
    for (const r of [mine, theirs]) expect(r.text).not.toMatch(/shelf-token|ba-token|Private note|uploads/);
  });
});

describe('the list', () => {
  it('has everything with what it is, where it belongs and what is in stock', async () => {
    const { items } = (await api('GET', '/stock')).body;
    expect(items.map((i: any) => [i.name, i.in_stock, i.kind, i.group, i.on_shelf])).toEqual([
      ['Gin', true, 'gin', null, false],               // there are real gins
      ['Citadelle Gin', true, 'gin', 'Gin', true],
      ['Knickerbocker Gin', true, 'gin', 'Gin', true],
      ['Juices', false, null, null, false],
      ['Lime juice', true, null, 'Juices', false],
      ['Simple Syrup', true, null, null, false],
      ['Honey Syrup', true, null, 'Simple Syrup', false],
      ['Orange Liqueur', true, 'liqueur', null, false], // what a recipe calls for, and no picture
      ['Seedlip Spice 94', true, 'zero', null, true],
      ['Old Tom Gin', false, 'gin', 'Gin', true],       // it would be, once it is in
    ]);
  });

  it('shows what was changed in Bar Assistant within seconds', async () => {
    expect((await item(3)).in_stock).toBe(true);
    ba.all.get(3)!.in = false;
    vi.setSystemTime(Date.now() + 16_000);
    expect((await item(3)).in_stock).toBe(false);
  });

  it('says when it could not check, and does without the homelab until it was reached once', async () => {
    ba.down = true;
    expect((await api('GET', '/stock')).body.code).toBe('library_unavailable');
    ba.down = false;
    await api('GET', '/stock');
    ba.down = true;
    minutes(2);
    expect((await api('GET', '/stock')).body).toMatchObject({ checked: false, items: { length: 10 } });
  });
});

describe('in and out', () => {
  it('goes to Bar Assistant with the key that may, and counts at once', async () => {
    await api('GET', '/stock');
    const reads = ba.reads;
    const r = await mark(3, false, staff);
    expect(r.body).toMatchObject({ items: [{ id: 3, in_stock: false }], bottles: null });
    expect(ba.writes).toEqual([{ path: '/api/bars/1/inventory/ingredients/batch-delete', token: 'Bearer shelf-token', body: { ingredients: [3] } }]);
    expect([(await item(3)).in_stock, ba.reads]).toEqual([false, reads]); // the saved copy still says it is in
    expect(await names()).not.toContain('Knickerbocker Gin');
    expect((await mark(3, true)).body.items).toMatchObject([{ id: 3, in_stock: true }]);
  });

  it('empties the bottles we count, and gives them back as they were when it was a wrong tap', async () => {
    const [a, b] = [await bottle(2, { level: 3, spares: 2 }), await bottle(2, { level: null })];
    const before = [row(a), row(b)];
    minutes(1);
    expect((await mark(2, false)).body.bottles).toBe('emptied');
    expect([row(a), row(b)]).toMatchObject([{ level_ml: 0, spares: 0 }, { level_ml: 0, spares: 0 }]);
    await mark(2, false); // tapping it twice must not forget what was in them
    minutes(9 * 60); // the next morning, and there were spares
    expect((await mark(2, true)).body.bottles).toBe('restored');
    expect([row(a), row(b)]).toEqual(before);
    raw().exec('UPDATE bottles SET level_ml = 0, spares = 0');
    expect((await mark(2, true)).body.bottles, 'that was then').toBe('full');
  });

  it('takes one that comes back later for a full bottle', async () => {
    const a = await bottle(2);
    minutes(1);
    const b = await bottle(2); // the newest of the two
    await mark(2, false);
    minutes(31);
    expect((await mark(2, true)).body).toMatchObject({ bottles: 'full', items: [{ in_stock: true, bottles: [{ id: b, level_ml: 750, spares: 0 }, { id: a, level_ml: 0 }] }] });
    expect((await mark(2, true)).body.bottles).toBeNull();
  });

  it('takes one that was nearly empty for a new bottle when it comes back', async () => {
    const a = await bottle(2, { level: 1 });
    await mark(2, false);
    minutes(10);
    expect((await mark(2, true)).body.bottles).toBe('full');
    expect(row(a).level_ml).toBe(750);
  });

  it('goes through with it when the phone is gone before the answer', async () => {
    const kept: Promise<unknown>[] = [];
    const held = { ...ctx(), waitUntil: (p: Promise<unknown>) => { kept.push(p); } } as unknown as ExecutionContext;
    const send = (path: string, body: object) => app.request(`/api/v2${path}`, { method: 'POST', headers: { Origin: 'https://streeter.cc', Authorization: `Bearer ${owner}` }, body: JSON.stringify(body) }, env, held);
    const a = await bottle(2);
    for (const [path, body] of [['/stock/3', { in_stock: false }], ['/stock', { name: 'Roku Gin', kind: 'gin' }], [`/bottles/${a}/level`, { level: 0 }], [`/bottles/${a}/stock`, { in_stock: true }]] as const) {
      kept.length = 0;
      const answer = send(path, body);
      await vi.waitFor(() => expect(kept.length, path).toBeGreaterThan(0));
      await answer;
    }
  });

  it('looks again when Bar Assistant did not answer in time, and goes on when it was done', async () => {
    const a = await bottle(2);
    const real = globalThis.fetch;
    const lost = async (input: any, init: any) => { const r = await real(input, init); if (init?.method === 'POST') throw new DOMException('late', 'TimeoutError'); return r; };
    vi.stubGlobal('fetch', lost);
    expect((await mark(2, false)).body).toMatchObject({ bottles: 'emptied', items: [{ in_stock: false }] });
    expect([isIn(2), row(a).level_ml]).toEqual([false, 0]);
    const r = await add();
    expect([r.status, r.body.item?.name, r.body.item?.kind, r.body.in_stock]).toEqual([201, 'Roku Gin', 'gin', true]);
    vi.stubGlobal('fetch', async (input: any, init: any) => { if (init?.method === 'POST') throw new DOMException('late', 'TimeoutError'); return real(input, init); });
    expect(await mark(3, false)).toMatchObject({ status: 503, body: { code: 'ba_unavailable' } });
    expect((await add({ name: 'Never arrived' })).status).toBe(503);
    expect(await names()).toContain('Knickerbocker Gin');
  });

  it('takes "Gin" out when the other gin is only still in because nobody answered the countdown', async () => {
    const a = await bottle(2);
    raw().prepare('UPDATE bottles SET level_ml = 0 WHERE id = ?').run(a);
    expect((await mark(3, false)).body.items.map((i: any) => i.name)).toEqual(['Knickerbocker Gin', 'Gin']);
    expect([isIn(1), isIn(2)]).toEqual([false, true]);
  });

  it('calls out what the countdown emptied, so that one tap brings its drinks back', async () => {
    const a = await bottle(2);
    raw().prepare('UPDATE bottles SET level_ml = 0 WHERE id = ?').run(a);
    expect(await item(2, staff)).toMatchObject({ in_stock: false });
    expect((await mark(2, true, staff)).body).toMatchObject({ bottles: 'full', items: [{ in_stock: true }] });
    expect(row(a).level_ml).toBe(750);
  });

  it('brings "Gin" back with the first gin, whichever that is', async () => {
    await mark(2, false);
    await mark(3, false);
    expect(isIn(1)).toBe(false);
    minutes(3 * 60);
    expect((await mark(10, true)).body.items.map((i: any) => i.name)).toEqual(['Old Tom Gin', 'Gin']);
    expect(isIn(1)).toBe(true);
  });

  it('takes "Gin" out along with the last gin, and brings it back with it', async () => {
    await mark(2, false);
    expect(isIn(1)).toBe(true);
    const r = await mark(3, false);
    expect(r.body.items.map((i: any) => [i.name, i.in_stock])).toEqual([['Knickerbocker Gin', false], ['Gin', false]]);
    expect(sent().at(-1)).toEqual(['batch-delete', [3, 1]]);
    await mark(3, true);
    expect([isIn(1), isIn(2), isIn(3)]).toEqual([true, false, true]);
  });

  it('leaves "Gin" alone when it was in on its own before a wrong tap, or when this one was not in at all', async () => {
    for (const id of [2, 3]) ba.all.get(id)!.in = false;
    expect((await mark(10, false)).body.items.map((i: any) => i.name)).toEqual(['Old Tom Gin']);
    expect(isIn(1)).toBe(true);
    await mark(10, true);
    minutes(1);
    expect((await mark(10, false)).body.items.map((i: any) => i.name)).toEqual(['Old Tom Gin']);
    expect(isIn(1)).toBe(true);
    await mark(10, true);
    minutes(3 * 60);
    expect((await mark(10, false)).body.items.map((i: any) => i.name), 'that one was poured').toEqual(['Old Tom Gin', 'Gin']);
  });

  it('leaves "Gin" alone while we count a bottle by that name, and simple syrup always', async () => {
    await bottle(1);
    await mark(2, false);
    await mark(3, false);
    await mark(7, false);
    expect([isIn(1), isIn(6)]).toEqual([true, true]);
  });

  it('changes nothing here when Bar Assistant does not', async () => {
    const a = await bottle(2);
    for (const [status, code] of [[403, 'ba_forbidden'], [500, 'ba_unavailable'], [422, 'unknown_ingredient']] as const) {
      ba.refuse = status;
      expect((await mark(2, false)).body.code).toBe(code);
    }
    ba.refuse = null;
    expect((await mark(77, true)).body.code).toBe('unknown_ingredient');
    env.BA_SHELF_TOKEN = undefined;
    expect((await mark(2, false)).body.code).toBe('not_configured');
    expect([row(a).level_ml, (await item(2)).in_stock]).toEqual([375, true]);
    for (const bad of [{}, { in_stock: 1 }]) expect((await api('POST', '/stock/2', bad)).status).toBe(400);
    expect((await api('POST', '/stock/x', { in_stock: true })).status).toBe(404);
  });

  it('loses neither of two changes at the same moment', async () => {
    ba.slow = () => new Promise(done => { setTimeout(done, 20); });
    const [a, b] = await Promise.all([mark(2, false), mark(5, false, staff)]);
    expect([a.status, b.status, isIn(2), isIn(5)]).toEqual([200, 200, false, false]);
    raw().prepare("UPDATE stock_turn SET holder = 'gone', since = ?").run(Date.now()); // one that never gave its turn back
    STOCK_TIMING.turnTries = 2;
    expect((await mark(2, true)).body.code).toBe('ba_unavailable');
    minutes(1);
    expect((await mark(2, true)).status).toBe(200);
  });
});

describe('the shelf page', () => {
  it('has what is in stock and comes in a bottle, and nothing about how much', async () => {
    await bottle(3, { brand: 'New Holland', name: 'Knickerbocker', abv: 42.5 });
    const list = await shelf();
    expect(list.map(b => [b.kind, b.brand, b.name, b.abv])).toEqual([
      ['gin', '', 'Citadelle Gin', 44], ['gin', 'New Holland', 'Knickerbocker', 42.5], ['zero', '', 'Seedlip Spice 94', null],
    ]);
    for (const b of list) expect(Object.keys(b).sort()).toEqual(['abv', 'brand', 'kind', 'name', 'photo', 'style']);
  });

  it('drops a bottle that is out in Bar Assistant, finished, or kept off by the owner', async () => {
    const a = await bottle(3);
    await bottle(10, { level: null, name: 'Never counted' }); // out in Bar Assistant
    expect(await names()).toEqual(['Bottle 3', 'Citadelle Gin', 'Seedlip Spice 94']);
    raw().prepare('UPDATE bottles SET level_ml = 0 WHERE id = ?').run(a); // the countdown got there
    expect(await names()).toEqual(['Citadelle Gin', 'Seedlip Spice 94']);
    expect((await api('POST', '/stock/2/shelf', { shown: false })).body.item).toMatchObject({ in_stock: true, on_shelf: false });
    expect(await names()).toEqual(['Seedlip Spice 94']);
  });

  it('lets the owner put something on it, move it, or say it is no bottle', async () => {
    await api('POST', '/stock/8/shelf', { shown: true });
    await api('POST', '/stock/2/shelf', { kind: 'other' });
    expect((await shelf()).map(b => [b.name, b.kind])).toEqual([['Orange Liqueur', 'liqueur'], ['Knickerbocker Gin', 'gin'], ['Seedlip Spice 94', 'zero'], ['Citadelle Gin', 'other']].sort((a, b) =>
      ['gin', 'liqueur', 'zero', 'other'].indexOf(a[1]!) - ['gin', 'liqueur', 'zero', 'other'].indexOf(b[1]!)));
    expect((await api('POST', '/stock/2/shelf', { kind: null, shown: false })).body.item).toMatchObject({ kind: null, on_shelf: false });
    const own = await bottle(3);
    expect((await api('POST', '/stock/3/shelf', { shown: false })).body.item.on_shelf).toBe(false);
    expect(row(own)).toMatchObject({ listed: 0, version: 2 }); // a form that was open can't bring it back
    for (const bad of [{}, { shown: 1 }, { kind: 'x' }]) expect((await api('POST', '/stock/2/shelf', bad)).status).toBe(400);
    expect((await api('POST', '/stock/77/shelf', { shown: true })).status).toBe(404);
  });

  it('has a bottle once, linked or not, and none of what the owner keeps off it', async () => {
    const a = await bottle(3, { ingredient_id: null, brand: 'New Holland', name: 'Knickerbocker' });
    expect(await names()).toEqual(['Citadelle Gin', 'Knickerbocker', 'Seedlip Spice 94']);
    await api('PATCH', `/bottles/${a}`, { version: 1, listed: false });
    expect(await names()).toEqual(['Citadelle Gin', 'Seedlip Spice 94']);
    const b = await bottle(2);
    await api('POST', '/stock/2/shelf', { shown: false });
    await api('DELETE', `/bottles/${b}`);
    expect(await names(), 'also when its record is gone').toEqual(['Seedlip Spice 94']);
  });

  it('follows what the owner says it is', async () => {
    const { id } = (await add({ name: 'Coco Lopez', kind: 'liqueur', parent_id: null, abv: null })).body;
    expect(await names()).toContain('Coco Lopez');
    expect((await api('POST', `/stock/${id}/shelf`, { kind: null })).body.item).toMatchObject({ kind: null, on_shelf: false });
    expect(await names()).not.toContain('Coco Lopez');
    expect((await api('POST', `/stock/${id}/shelf`, { kind: 'other' })).body.item).toMatchObject({ kind: 'other', on_shelf: true });
    await api('POST', `/stock/${id}/shelf`, { shown: false });
    await api('POST', `/stock/${id}/shelf`, { shown: false, kind: 'liqueur' });
    expect(await names()).not.toContain('Coco Lopez');
  });

  it('keeps showing what was bought, until the owner says otherwise about that bottle', async () => {
    const { line } = (await api('POST', '/shopping', { label: 'Citadelle Gin', ingredient_id: 2, section: 'spirits' })).body;
    await api('POST', '/shopping/bought', { op: 'inventory-shown', line });
    await settle();
    expect(await names()).toContain('Citadelle Gin');
    expect(await item(2)).toMatchObject({ on_shelf: true, bottles: [{ level_ml: 750 }] });
    expect((await api('POST', '/stock/2/shelf', { shown: false })).body.item.on_shelf).toBe(false);
    expect(await names()).not.toContain('Citadelle Gin');
  });

  it('has a wine that is only called that, but no "Orange Liqueur" without a picture', async () => {
    ba.all.set(30, { name: 'Cava', in: true });
    expect(await names()).toContain('Cava');
    expect(await names()).not.toContain('Orange Liqueur');
  });

  it('tells names apart that have no Latin letters', async () => {
    ba.all.set(20, { name: '\u5c71\u5d0e', in: true, strength: 43, up: 21 });
    ba.all.set(21, { name: 'Whiskey', in: true, strength: 40 });
    ba.all.set(22, { name: '\u767d\u5dde', in: true, strength: 43, up: 21 });
    expect((await names()).filter(n => /[^ -~]/.test(n))).toHaveLength(2);
  });

  it('asks Bar Assistant once, however many guests come at the same time or while it hangs', async () => {
    await shelf();
    minutes(6);
    const before = ba.reads;
    await Promise.all(Array.from({ length: 20 }, () => api('GET', '/shelf', undefined, guest)));
    await settle();
    expect(ba.reads - before).toBe(Math.ceil(ba.all.size / 2)); // one for every page
  });

  it('never keeps a guest waiting for the homelab, and catches up after the answer', async () => {
    await shelf();
    ba.all.get(2)!.in = false;
    minutes(4);
    expect(await names()).toContain('Citadelle Gin');
    minutes(2);
    expect(await names(), 'the old list, while it is read again').toContain('Citadelle Gin');
    expect(await names()).not.toContain('Citadelle Gin');
    ba.down = true;
    minutes(60);
    expect(await names()).toEqual(['Knickerbocker Gin', 'Seedlip Spice 94']);
    minutes(1);
    STOCK_TIMING.guestWaitMs = 10;
    vi.stubGlobal('fetch', () => new Promise(() => {})); // it hangs
    const r = await api('GET', '/shelf', undefined, guest);
    expect(r.body.bottles).toHaveLength(2);
    pending = [];
  });

  it('still has our own bottles when Bar Assistant was never reached', async () => {
    const id = await bottle(3);
    (env.CACHE as any).map.clear();
    ba.down = true;
    expect(await names()).toEqual(['Bottle 3']);
    expect(row(id).level_ml).toBe(375);
  });

  it('shows Bar Assistant\'s picture to who is signed in, from our own copy', async () => {
    const list = await shelf();
    const path = list.find(b => b.name === 'Citadelle Gin').photo as string;
    expect(path).toMatch(/^\/api\/v2\/bottle-photos\/ba-92-[0-9a-f]{8}\/[0-9a-f]{40}$/);
    const get = async (p: string) => { const r = await handleBottlePhoto(new Request(`https://streeter.cc${p}`), env, ctx()); await settle(); return r; };
    const r = await get(path);
    expect([r.status, r.headers.get('Content-Type'), r.headers.get('Cache-Control')]).toEqual([200, 'image/webp', 'private, max-age=86400, immutable']);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(WEBP);
    ba.down = true;
    expect((await get(path)).status, 'with the homelab down').toBe(200);
    ba.down = false;
    for (const bad of [path.replace(/ba-92/, 'ba-1'), path.replace(/ba-92-./, 'ba-92-z'), path.replace(/.$/, c => (c === '0' ? '1' : '0')), path.replace(/ba-92-[0-9a-f]{8}/, 'ba-92-00000000')]) {
      expect((await get(bad)).status, bad).toBe(404);
    }
    expect([...r2.map.keys()]).toHaveLength(1);
    expect((await get(path.replace('ba-92', 'ba-092'))).status, 'another spelling of the same picture').toBe(404);
    expect(list.find(b => b.name === 'Knickerbocker Gin').photo).toBeNull();
    await bottle(2);
    expect((await shelf())[0]).toMatchObject({ name: 'Bottle 2', photo: path }); // our bottle has none of its own
  });
});

describe('adding right after something else', () => {
  it('has the new one in the saved list, though KV takes only one copy a second', async () => {
    await api('GET', '/stock');
    minutes(1);
    const kv = env.CACHE as any;
    const put = kv.put.bind(kv);
    let last = -Infinity;
    kv.put = async (key: string, ...rest: unknown[]) => {
      if (key === 'stock:ingredients') { if (Date.now() - last < 1000) throw new Error('429'); last = Date.now(); }
      return put(key, ...rest);
    };
    expect((await add()).status).toBe(201);
    expect((await api('GET', '/stock')).body.items.map((i: any) => i.name)).toContain('Roku Gin');
    expect(await names()).toContain('Roku Gin');
  });
});

describe('marked in Bar Assistant itself', () => {
  it('makes a finished bottle a full one, and leaves the others alone', async () => {
    const [a, b] = [await bottle(2), await bottle(3)];
    await api('POST', `/bottles/${a}/level`, { level: 0 });
    expect(isIn(2)).toBe(false);
    minutes(1);
    await api('GET', '/stock');
    ba.all.get(2)!.in = true;
    ba.all.get(3)!.in = false;
    minutes(1);
    await api('GET', '/stock');
    expect([row(a).level_ml, row(b).level_ml]).toEqual([750, 375]);
    expect((await api('GET', '/bottles')).body.bottles.map((x: any) => [x.name, x.offer])).toEqual([['Bottle 2', null], ['Bottle 3', 'in']]);
  });

  it('puts back what a wrong tap here had emptied', async () => {
    const a = await bottle(2, { level: 1, spares: 2 });
    await mark(2, false, staff);
    await api('GET', '/stock');
    expect(row(a)).toMatchObject({ level_ml: 0, spares: 0 });
    minutes(2);
    ba.all.get(2)!.in = true;
    await api('GET', '/stock');
    expect(row(a)).toMatchObject({ level_ml: 188, spares: 2 });
  });

  it('is not mistaken for a change made here while the list was on its way', async () => {
    const a = await bottle(2);
    await mark(2, false);
    minutes(1);
    await api('GET', '/stock');
    minutes(1);
    await mark(2, true);
    await mark(2, false);
    ba.all.get(2)!.in = true; // the list was read a moment before
    raw().prepare('UPDATE stock_changes SET at = ?').run(new Date(Date.now() + 60_000).toISOString());
    minutes(0.3);
    await api('GET', '/stock');
    expect(row(a).level_ml).toBe(0);
  });
});

describe('adding', () => {
  it('puts it in Bar Assistant under the right thing, in stock and on the shelf', async () => {
    const r = await add({ name: '  Roku   Gin ' });
    expect([r.status, r.body]).toMatchObject([201, { in_stock: true, photo_saved: true, item: { id: 11, name: 'Roku Gin', in_stock: true, kind: 'gin', group: 'Gin', abv: 43, on_shelf: true } }]);
    expect(ba.writes).toEqual([
      { path: '/api/ingredients', token: 'Bearer shelf-token', body: { name: 'Roku Gin', strength: 43, parent_ingredient_id: 1 } },
      { path: '/api/bars/1/inventory/ingredients/batch-store', token: 'Bearer shelf-token', body: { ingredients: [11] } },
    ]);
    expect(await names()).toContain('Roku Gin');
    expect((await api('GET', '/bottles/ingredients')).text).toContain('Roku Gin');
  });

  it('keeps what is not a bottle off the shelf, whatever it is called, and can add without having it', async () => {
    await add({ name: 'Bourbon cherries', kind: null, parent_id: null });
    const r = await add({ name: 'Monkey 47', in_stock: false });
    expect(r.body.item).toMatchObject({ in_stock: false, on_shelf: true });
    expect(await names()).toEqual(['Citadelle Gin', 'Knickerbocker Gin', 'Seedlip Spice 94']);
    await mark(r.body.id, true);
    expect(await names()).toContain('Monkey 47');
  });

  it('finds one that is there already instead of adding it twice', async () => {
    const r = await add({ name: 'citadelle GIN' });
    expect([r.status, r.body.code, r.body.item]).toMatchObject([409, 'exists', { id: 2, name: 'Citadelle Gin' }]);
    await add();
    expect((await add()).body.item.id).toBe(11);
    expect(sent().filter(([, what]) => typeof what === 'string')).toHaveLength(1);
  });

  it('sends the photo along, for what it is and not what it says it is', async () => {
    await add({ photo });
    expect(ba.writes[0]).toMatchObject({ path: '/api/images', body: { images: [{ image: photo.replace('image/png', 'image/jpeg'), sort: 1 }] } });
    expect(ba.writes[1]!.body.images).toEqual([501]);
    ba.refusePhotos = true;
    expect((await add({ name: 'Monkey 47', photo })).body).toMatchObject({ photo_saved: false, in_stock: true });
    for (const bad of ['https://evil.test/a.png', `data:image/png;base64,${Buffer.from('<svg onload=alert(1)></svg>').toString('base64')}`, 'data:image/png;base64,***', 7]) {
      expect((await add({ name: 'Bad', photo: bad })).body.code).toBe('bad_photo');
    }
  });

  it('adds nothing when something is wrong, and says what', async () => {
    for (const bad of [{ name: ' ' }, { kind: undefined }, { kind: 'wine' }, { abv: 101 }, { abv: '40' }, { parent_id: 'x' }, { in_stock: 'yes' }]) expect((await add(bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await add({ parent_id: 77 })).body.code).toBe('unknown_parent');
    ba.refuse = 403;
    expect((await add()).body.code).toBe('ba_forbidden');
    ba.refuse = null;
    ba.down = true;
    expect((await add()).body.code).toBe('ba_unavailable');
    ba.down = false;
    env.BA_SHELF_TOKEN = undefined;
    expect((await add()).body.code).toBe('not_configured');
    expect(ba.all.size).toBe(10);
  });
});

describe('the shopping list', () => {
  let op = 0;
  const buy = async (line: string) => { const id = `inventory-${++op}`; await api('POST', '/shopping/bought', { op: id, line }); await settle(); return id; };
  const undo = async (id: string) => { await api('DELETE', `/shopping/bought/${id}`); await settle(); };

  it('marks what was bought in stock, and out again when that was a mistake', async () => {
    ba.all.get(5)!.in = false;
    ba.all.get(10)!.in = false;
    const limes = await buy((await api('POST', '/shopping', { label: 'Lime juice', ingredient_id: 5 })).body.line);
    const tom = await buy((await api('POST', '/shopping', { label: 'Old Tom Gin', ingredient_id: 10 })).body.line);
    expect([isIn(5), isIn(10)]).toEqual([true, true]);
    await undo(limes);
    await undo(tom);
    expect([isIn(5), isIn(10)]).toEqual([false, false]);
  });

  it('undoes all of it: the general entry it brought back, and one that Bar Assistant was still busy with', async () => {
    await mark(2, false);
    await mark(3, false);
    const line = async (id: number, label: string) => (await api('POST', '/shopping', { label, ingredient_id: id })).body.line;
    const gin = await buy(await line(3, 'Knickerbocker Gin'));
    expect([isIn(1), isIn(3)]).toEqual([true, true]);
    await undo(gin);
    expect([isIn(1), isIn(3)]).toEqual([false, false]);

    ba.all.get(5)!.in = false;
    minutes(2);
    const limes = await line(5, 'Lime juice');
    let go = () => {};
    ba.slow = () => new Promise(done => { go = done; });
    const buying = api('POST', '/shopping/bought', { op: 'inventory-slow', line: limes });
    await vi.waitFor(() => expect(ba.writes.at(-1)!.body.ingredients).toEqual([5]));
    ba.slow = null;
    raw().exec("DELETE FROM shopping_bought WHERE id = 'inventory-slow'"); // what the undo did
    go();
    await buying;
    await settle();
    expect(isIn(5)).toBe(false);
  });

  it('leaves alone what was in stock before', async () => {
    const id = await buy((await api('POST', '/shopping', { label: 'Lime juice', ingredient_id: 5 })).body.line);
    await undo(id);
    expect([isIn(5), ba.writes]).toEqual([true, []]);
  });

  it('follows a bottle we count', async () => {
    const a = await bottle(2, { target: 1 });
    await api('POST', `/bottles/${a}/level`, { level: 0 });
    const id = await buy(`b-${a}`);
    expect([isIn(2), row(a).level_ml]).toEqual([true, 750]);
    await undo(id);
    expect([isIn(2), row(a).level_ml]).toEqual([false, 0]);
  });
});

describe('what a name says', () => {
  it.each([
    ['Rittenhouse Rye', ['Whiskey', 'Rye whiskey'], 50, 'rye'],
    ['The Botanist', ['Spirits', 'Gin'], 46, 'gin'],
    ['Some 8 Year Bourbon', ['Whiskey', 'Rye whiskey'], 50, 'bourbon'], // its own name first
    ['Appleton Signature', ['Spirits', 'Rum', 'Jamaican Rum'], 40, 'rum'],
    ['Blanco 1800', ['Mezcal', 'Tequila'], 40, 'tequila'], // then the nearest one above it
    ['Amaro Nonino', ['Apéritif', 'Amaro'], 35, 'amaro'],
    ['Cynar', ['Apéritif', 'Amaro'], 16.5, 'amaro'],
    ['Fino', ['Fortified wine', 'Sherry'], 0, 'fortified'],
    ['Peychaud’s', ['Bitters'], 35, 'bitters'],
    ['Seedlip Garden 108', [], 0, 'zero'],
    ['The Spirit of Tequila', ['Tequila', 'Non-Alcoholic Tequila'], 0, 'zero'],
    ['Whiskey Alternative', [], 0, 'zero'],
    ['Extra Virgin Olive Oil', [], 0, null],
    ['Milk alternative', [], 0, null],
    ['Non-Alcoholic Ginger Beer', [], 0, null],
    ['Lime juice', ['Juices'], 0, null],
    ['Honey syrup', ['Sweeteners', 'Syrups'], 0, null],
    ['Vanilla extract', [], 0, null],
    ['Egg', ['Dairy'], 0, null],
  ])('%s', (name, above, strength, want) => { expect(kindOf(name, above, strength)).toBe(want); });

  it('tells a label from what a recipe calls for', () => {
    expect(['Gin', 'Orange Liqueur', 'Blended Scotch Whisky', 'Crème de Cacao (White)', 'Crème de banane'].map(isGeneral)).toEqual([true, true, true, true, true]);
    expect(['Citadelle Gin', 'Campari', 'St-Germain', 'Smith & Cross Rum'].map(isGeneral)).toEqual([false, false, false, false]);
  });
});
