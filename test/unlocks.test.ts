import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { bottleType } from '../src/unlocks';
import type { Env } from '../src/env';
import { SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
// An invented bar. Ids: 1 Spirits > 2 Gin > 3 London Dry Gin; 10 Wines > 11 Vermouth > 12 Sweet Vermouth > 13 a brand.
interface Ing { id: number; name: string; path?: string; stock?: boolean; strength?: number; parts?: number[] }
const INGREDIENTS: Ing[] = [
  { id: 1, name: 'Spirits' },
  { id: 2, name: 'Gin', path: '1/', strength: 40 },
  { id: 3, name: 'London Dry Gin', path: '1/2/', strength: 40 },
  { id: 4, name: 'Backyard Gin', path: '1/2/', strength: 40, stock: true },
  { id: 5, name: 'Bourbon', path: '1/', strength: 45, stock: true },
  { id: 6, name: 'Campari', strength: 24, stock: true },
  { id: 12, name: 'Sweet Vermouth', strength: 16 },
  { id: 13, name: 'Torino Rosso', path: '12/', strength: 16 },
  { id: 14, name: 'Coffee-Infused Sweet Vermouth', path: '12/', strength: 16 },
  { id: 15, name: 'Dry Vermouth', strength: 17 },
  { id: 20, name: 'Lemon', stock: true },
  { id: 21, name: 'Lemon juice', parts: [20] },
  { id: 22, name: 'Honey' },
  { id: 23, name: 'Honey syrup', parts: [22] },
  { id: 24, name: 'Mint' },
  { id: 30, name: 'Maraschino', strength: 32 },
  { id: 31, name: 'Maraschino Liqueur', strength: 32, stock: true },
  { id: 32, name: 'Violet Liqueur', strength: 20 },
  { id: 33, name: 'Crème de Violette', strength: 20 },
];
type Line = number | { id: number; exact?: boolean; optional?: boolean; subs?: number[] };
const DRINKS: [number, string, Line[]][] = [
  [101, 'Negroni', [2, 6, 12]],
  [102, 'Boulevardier', [5, 6, 12]],
  [103, 'Gin Sour', [2, 21, { id: 24, optional: true }]],      // makeable: any gin, juice from a lemon
  [104, 'London Collins', [{ id: 3, exact: true }, 21]],        // this gin only
  [105, 'Bees Knees', [2, 21, 23]],                             // honey syrup is made from honey
  [106, 'Blue Moon', [2, 21, { id: 32, subs: [33] }]],
  [107, 'Aviation', [2, 21, 30, { id: 33, subs: [32] }]],       // needs two
  [108, 'Mint Smash', [5, 21, 24]],
];

let env: Env;
let stock: Set<number>;
let down: boolean;
let creator: 'ok' | 'down' | { says: string }; // says: a 200 with something else, like a proxy's own page
let creatorBodies: any[];
let reads: string[];
let pending: Promise<unknown>[];
let owner: string;

const BOOKS = {
  drinks_total: 1700, makeable_now: 300, unknown_shelf: ['Mystery'], secret_field: 'nope',
  singles: [
    { key: 'sweet_vermouth', label: 'sweet vermouth', type: 'wine', unlocks: 57, drinks: [{ name: 'Manhattan', citation: 'Some Book, p. 12', make: [], pick_up: [], ingredients: ['2 oz rye'] }] },
    { key: 'dry_vermouth', label: 'dry vermouth', type: 'wine', unlocks: 42, drinks: [{ name: 'Martini', citation: 'Some Book, p. 13', make: [], pick_up: [] }] },
    { key: 'aquavit', label: 'aquavit', type: 'spirit', unlocks: 9, drinks: [] },
  ],
  pairs: [], next_three: [],
};

const inStock = (i: Ing) => stock.has(i.id);
const lines = (d: Line[], detail: boolean) => d.map(l => {
  const o = typeof l === 'number' ? { id: l } : l;
  return {
    ingredient: { id: o.id, name: INGREDIENTS.find(i => i.id === o.id)!.name }, amount: 22.5, units: 'ml',
    optional: !!o.optional, is_specified: !!o.exact,
    ...(detail ? { substitutes: (o.subs ?? []).map(id => ({ ingredient: { id, name: 'x' } })) } : {}),
  };
});
const cocktail = ([id, name, needs]: (typeof DRINKS)[number], detail = false) => ({
  ...SPEC_COCKTAIL, id, name, slug: name.toLowerCase().replace(/ /g, '-'), images: id === 101 ? SPEC_COCKTAIL.images : [],
  updated_at: '2026-12-01T00:00:00Z', in_bar_shelf: false, ingredients: lines(needs, detail),
});

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
async function api(method: string, path: string, body?: unknown, token?: string) {
  const r = await app.request(`/api/v2${path}`, {
    method, headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
  const text = await r.text();
  await Promise.all(pending.splice(0));
  return { status: r.status, body: JSON.parse(text) as any, text };
}
const login = async (password: string) => (await api('POST', '/login', { password })).body.token as string;
const get = (path: string, token = owner) => api('GET', path, undefined, token);
const gains = (list: any[]) => Object.fromEntries(list.map(b => [b.label, b.drinks.map((d: any) => d.name)]));

beforeEach(async () => {
  env = makeEnv({ CREATOR_URL: 'https://creator.test', CREATOR_TOKEN: 'ct' });
  stock = new Set(INGREDIENTS.filter(i => i.stock).map(i => i.id));
  down = false; creator = 'ok'; creatorBodies = []; reads = []; pending = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === 'creator.test') {
      if (creator === 'down') throw new Error('offline');
      if (creator !== 'ok') return new Response(creator.says);
      const body = JSON.parse(String(init?.body));
      creatorBodies.push(body);
      const known = /vermouth|tanqueray/i.test(body.what_if ?? '');
      return Response.json({ ...BOOKS, what_if: body.what_if ? { key: 'k', label: /tanq/i.test(body.what_if) ? 'gin' : 'sweet vermouth', type: 'wine', known, on_shelf: false, unlocks: 57, drinks: [] } : null });
    }
    if (down) return new Response('bad gateway', { status: 502 });
    const one = /^\/api\/cocktails\/(\d+)$/.exec(url.pathname);
    if (one) {
      reads.push(one[1]!);
      return Response.json({ data: cocktail(DRINKS.find(d => d[0] === Number(one[1]))!, true) });
    }
    if (url.pathname === '/api/cocktails') return Response.json({ data: DRINKS.map(d => cocktail(d)), meta: { last_page: 1 } });
    if (url.pathname === '/api/ingredients') {
      return Response.json({ meta: { last_page: 1 }, data: INGREDIENTS.map(i => ({
        id: i.id, name: i.name, strength: i.strength ?? 0, materialized_path: i.path ?? null, in_bar_shelf: inStock(i),
        prices: [{ price: 'PRICE' }], ingredient_parts: (i.parts ?? []).map(id => ({ ingredient: { id } })),
      })) });
    }
    return new Response('{}', { status: 404 });
  });
  owner = await login('own');
});

describe('our own recipes', () => {
  it('counts exactly the drinks each bottle completes', async () => {
    const { status, body } = await get('/unlocks');
    expect(status).toBe(200);
    expect(body.makeable_now).toBe(1);
    expect(gains(body.singles)).toEqual({
      'Sweet Vermouth': ['Boulevardier', 'Negroni'],
      'Violet Liqueur': ['Blue Moon'],
      'Crème de Violette': ['Blue Moon'],
      'London Dry Gin': ['London Collins'],
      Honey: ['Bees Knees'],
      Mint: ['Mint Smash'],
    });
    expect(body.singles[0]).toMatchObject({ label: 'Sweet Vermouth', type: 'wine', unlocks: 2 });
    expect(body.singles[0].drinks[1].thumb).toContain('/api/v2/');
  });

  it('delivers what it promised once the bottle is on the shelf', async () => {
    const before = (await get('/unlocks')).body;
    const buy = async (keys: string[]) => {
      stock = new Set([...INGREDIENTS.filter(i => i.stock).map(i => i.id), ...keys.map(Number)]);
      return (await get('/unlocks')).body.makeable_now - before.makeable_now;
    };
    for (const b of before.singles) expect(await buy([b.key]), b.label).toBe(b.unlocks);
    for (const p of before.pairs) expect(await buy(p.bottles.map((b: any) => b.key)), JSON.stringify(p.bottles)).toBe(p.unlocks);
    expect(await buy(before.next_three.map((b: any) => b.key))).toBe(before.next_three.at(-1).running_total);
  });

  it('finds a pair that is worth more than its two halves', async () => {
    const { pairs } = (await get('/unlocks')).body;
    const p = pairs.find((x: any) => x.bottles.some((b: any) => b.label === 'Maraschino'));
    // The one that already adds a drink by itself is named first.
    expect(p.bottles.at(-1).label).toBe('Maraschino');
    expect(p).toMatchObject({ unlocks: 2, only_together: 1 });
    expect(p.drinks.map((d: any) => d.name)).toEqual(['Aviation', 'Blue Moon']);
    expect(p.bottles.find((b: any) => b.label === 'Maraschino').similar).toBe('Maraschino Liqueur');
  });

  it('filters by kind, and treats mixers as a grocery run when asked', async () => {
    const spirits = (await get('/unlocks?types=spirit')).body;
    expect(spirits.singles.map((b: any) => b.label)).toEqual(['London Dry Gin']);
    const g = (await get('/unlocks?groceries=1')).body;
    expect(g.makeable_now).toBe(3); // Bees Knees and Mint Smash only lack honey syrup and mint
    expect(Object.keys(gains(g.singles))).not.toContain('Mint');
  });

  it('reads substitutes once per recipe, until the recipe changes', async () => {
    await get('/unlocks');
    expect(reads.length).toBe(DRINKS.length);
    await get('/unlocks');
    expect(reads.length).toBe(DRINKS.length);
  });

  it('still answers from the last copy when Bar Assistant is down', async () => {
    const first = (await get('/unlocks')).body;
    down = true;
    expect((await get('/unlocks')).body.singles).toEqual(first.singles);
  });
});

describe('the books', () => {
  it('sends the shelf and options, and saves the answer until the shelf changes', async () => {
    const { body } = await get('/unlocks?source=books&types=wine&groceries=1');
    expect(body).toMatchObject({ source: 'books', stale: false, makeable_now: 300, unknown_shelf: ['Mystery'] });
    expect(body.singles[0].drinks[0]).toEqual({ name: 'Manhattan', citation: 'Some Book, p. 12', make: [], pick_up: [] });
    expect(body.secret_field).toBeUndefined();
    expect(creatorBodies[0]).toMatchObject({ types: ['wine'], assume_groceries: true });
    expect(creatorBodies[0].shelf).toContain('Backyard Gin');
    await get('/unlocks?source=books&types=wine&groceries=1');
    expect(creatorBodies.length).toBe(1);
    stock.add(12);
    await get('/unlocks?source=books&types=wine&groceries=1');
    expect(creatorBodies.length).toBe(2);
  });

  it('says so when the creator is offline, and our own list keeps working', async () => {
    creator = 'down';
    const r = await get('/unlocks?source=books');
    expect([r.status, r.body.error?.code ?? r.body.code]).toEqual([503, 'books_offline']);
    expect((await get('/unlocks')).status).toBe(200);
    const w = (await get('/unlocks/what-if?bottle=sweet+vermouth')).body;
    expect(w).toMatchObject({ books: null, books_offline: true, ours: { unlocks: 2 } });
  });

  it('shows the last good answer, marked old, for the same view only', async () => {
    await get('/unlocks?source=books');
    creator = 'down';
    stock.add(12);
    expect((await get('/unlocks?source=books')).body).toMatchObject({ stale: true, makeable_now: 300 });
    expect((await get('/unlocks?source=books&types=spirit')).status).toBe(503);
    await api('POST', '/unlocks/hidden', { source: 'books', key: 'sweet_vermouth', label: 'sweet vermouth', hidden: true }, owner);
    const { body } = await get('/unlocks?source=books');
    expect([body.stale, ...body.singles.map((b: any) => b.key)]).toEqual([true, 'dry_vermouth', 'aquavit']);
  });

  it('treats a page that is not the answer as offline, and never keeps it', async () => {
    const junk = ['<!DOCTYPE html><title>Welcome</title>', '', '[]', '{"status":"starting"}', '{"drinks_total":0,"makeable_now":0,"singles":[]}'];
    for (const says of junk) {
      creator = { says };
      expect((await get('/unlocks?source=books')).body.code, says).toBe('books_offline');
      expect((await get('/unlocks/what-if?bottle=sweet+vermouth')).body, says).toMatchObject({ books: null, books_offline: true, ours: { unlocks: 2 } });
    }
    creator = 'ok';
    expect((await get('/unlocks?source=books')).body).toMatchObject({ stale: false, makeable_now: 300 });
    stock.add(12);
    for (const says of junk) {
      creator = { says };
      expect((await get('/unlocks?source=books')).body, says).toMatchObject({ stale: true, makeable_now: 300 });
    }
  });

  it('needs something on the shelf', async () => {
    stock.clear();
    expect((await get('/unlocks?source=books')).status).toBe(409);
  });
});

describe('what if', () => {
  it('answers from both lists', async () => {
    const { body } = await get('/unlocks/what-if?bottle=torino%20rosso');
    expect(body.ours).toMatchObject({ label: 'Torino Rosso', unlocks: 2, on_shelf: false });
    expect(body.books).toBeNull();
    expect((await get('/unlocks/what-if?bottle=bourbon')).body.ours).toMatchObject({ on_shelf: true, unlocks: 0 });
  });
  it('uses the kind the books recognize for a brand Bar Assistant has never seen', async () => {
    const { body } = await get('/unlocks/what-if?bottle=Tanqueray');
    expect(body.ours.label).toBe('Gin');
    expect((await get('/unlocks/what-if?bottle=x')).status).toBe(400);
  });
});

describe('hidden bottles', () => {
  it('stops suggesting one, per list, and brings it back', async () => {
    const sweet = { source: 'ours', key: '12', label: 'Sweet Vermouth' };
    expect((await api('POST', '/unlocks/hidden', { ...sweet, hidden: true }, owner)).status).toBe(200);
    expect((await api('POST', '/unlocks/hidden', { ...sweet, hidden: true }, owner)).status).toBe(200);
    const { body } = await get('/unlocks');
    expect(body.hidden).toEqual([{ key: '12', label: 'Sweet Vermouth' }]);
    expect(body.singles.map((b: any) => b.label)).not.toContain('Sweet Vermouth');
    expect((await get('/unlocks?source=books')).body.hidden).toEqual([]);
    await api('POST', '/unlocks/hidden', { ...sweet, hidden: false }, owner);
    expect((await get('/unlocks')).body.singles[0].label).toBe('Sweet Vermouth');
  });
  it('rejects junk', async () => {
    for (const b of [{}, { source: 'x', key: '1', label: 'a', hidden: true }, { source: 'ours', key: '<b>', label: 'a', hidden: true }, { source: 'ours', key: '1', label: 'a' }]) {
      expect((await api('POST', '/unlocks/hidden', b, owner)).status).toBe(400);
    }
  });
});

// A free Worker gets 50 outside calls per request, and edge cache calls come out of the same 50. Nothing local enforces that.
describe('stays inside the calls a free Worker gets', () => {
  let calls: number;
  let edge: Map<string, string>;
  let bar: { ingredients: number; drinks: number; makeable: number };
  const spend = () => { if (++calls > 50) throw new Error('Too many subrequests.'); };
  // Every drink we can't make lacks bottle 300, or bottle 301 by its own page only: a substitute.
  const drink = (n: number, detail: boolean) => ({
    ...SPEC_COCKTAIL, id: 1000 + n, slug: `drink-${n}`, name: `Drink ${n}`, images: [], updated_at: 'v1', in_bar_shelf: n < bar.makeable,
    ingredients: [{ ingredient: { id: n < bar.makeable ? 1 : 300, name: 'x' }, ...(detail ? { substitutes: [{ ingredient: { id: 301 } }] } : {}) }],
  });
  const cut = <T>(all: T[], url: URL) => {
    const page = Number(url.searchParams.get('page'));
    return Response.json({ data: all.slice((page - 1) * 100, page * 100), meta: { last_page: Math.ceil(all.length / 100) } });
  };
  const visit = async (path: string, token = owner) => {
    edge.clear(); // more than two minutes later
    calls = 0;
    const r = await get(path, token);
    return { ...r, calls };
  };
  const via301 = (body: any) => body.singles.find((b: any) => b.key === '301')?.unlocks ?? 0;

  beforeEach(() => {
    bar = { ingredients: 367, drinks: 55, makeable: 34 }; // the real bar's size
    edge = new Map();
    calls = 0;
    vi.stubGlobal('caches', { default: {
      match: async (q: Request) => { spend(); const hit = edge.get(q.url); return hit === undefined ? undefined : new Response(hit); },
      put: async (q: Request, r: Response) => { spend(); edge.set(q.url, await r.text()); },
    } });
    const small = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      spend();
      const url = new URL(String(input));
      const one = /^\/api\/cocktails\/(\d+)$/.exec(url.pathname);
      if (one) { reads.push(one[1]!); return Response.json({ data: drink(Number(one[1]) - 1000, true) }); }
      if (url.pathname === '/api/cocktails') return cut(Array.from({ length: bar.drinks }, (_, n) => drink(n, false)), url);
      if (url.pathname === '/api/ingredients') {
        return cut(Array.from({ length: bar.ingredients }, (_, i) => ({ id: i + 1, name: `Bottle ${i + 1}`, strength: 40, in_bar_shelf: i < 165 })), url);
      }
      return small(input, init);
    });
    return () => { vi.unstubAllGlobals(); };
  });

  it('on the first visit to every list, with room to spare', async () => {
    for (const path of ['/unlocks', '/unlocks?source=books', '/unlocks/what-if?bottle=sweet%20vermouth', '/unlocks/bring']) {
      await env.CACHE.delete('unlocks:subs');
      const r = await visit(path);
      expect(r.status, path).toBe(200);
      expect(r.calls, path).toBeLessThanOrEqual(45);
      if (path.includes('what-if')) expect(r.body.books_offline).toBe(false);
    }
    expect(creatorBodies.length).toBe(3); // every list that needs the books reached them
  });

  it('reads the rest on the next visit, and says how many are left until then', async () => {
    const first = await visit('/unlocks');
    expect(first.body.recipes_unread).toBeGreaterThan(0);
    expect(via301(first.body)).toBe(21 - first.body.recipes_unread);
    expect((await visit('/unlocks/what-if?bottle=bottle%20301')).body).toMatchObject({ recipes_unread: 0, ours: { unlocks: 21 } });
    const next = await visit('/unlocks');
    expect(next.body.recipes_unread).toBe(0);
    expect(via301(next.body)).toBe(21);
    expect(new Set(reads).size).toBe(reads.length); // none twice
  });

  it('still gets there with a much bigger library', async () => {
    bar = { ingredients: 690, drinks: 110, makeable: 100 };
    let left = 10;
    for (let n = 0; left && n < 5; n++) {
      const r = await visit('/unlocks?source=books');
      expect(r.status).toBe(200);
      expect(r.calls).toBeLessThan(50);
      left = (await visit('/unlocks')).body.recipes_unread;
    }
    expect(left).toBe(0);
  });
});

describe('who sees what', () => {
  it('keeps the full page to the owner', async () => {
    for (const [method, path] of [['GET', '/unlocks'], ['GET', '/unlocks?source=books'], ['GET', '/unlocks/what-if?bottle=gin'], ['POST', '/unlocks/hidden']] as const) {
      const body = method === 'POST' ? { source: 'ours', key: '12', label: 'x', hidden: true } : undefined;
      expect((await api(method, path, body)).status, path).toBe(401);
      for (const pw of ['cus', 'frd', 'stf']) expect((await api(method, path, body, await login(pw))).status, `${pw} ${path}`).toBe(403);
    }
  });

  it('gives friends five names at most and guests nothing', async () => {
    expect((await api('GET', '/unlocks/bring')).status).toBe(401);
    expect((await get('/unlocks/bring', await login('cus'))).status).toBe(403);
    await api('POST', '/unlocks/hidden', { source: 'books', key: 'dry_vermouth', label: 'dry vermouth', hidden: true }, owner);
    const { status, body } = await get('/unlocks/bring', await login('frd'));
    expect(status).toBe(200);
    // No groceries, no bottle twice (sweet vermouth is on both lists), none the owner hid, books last.
    expect(body.items.map((i: any) => `${i.source} ${i.label}`)).toEqual([
      'ours Sweet Vermouth', 'ours Crème de Violette', 'ours Violet Liqueur', 'ours London Dry Gin', 'books aquavit',
    ]);
    creator = 'down';
    stock.add(12);
    expect((await get('/unlocks/bring', await login('frd'))).body.items.length).toBeGreaterThan(2);
  });

  it('never sends amounts, methods, prices or Bar Assistant addresses', async () => {
    const friend = await login('frd');
    for (const r of [await get('/unlocks'), await get('/unlocks?source=books'), await get('/unlocks/what-if?bottle=sweet%20vermouth'), await get('/unlocks/bring', friend)]) {
      expect(r.status).toBe(200);
      expect(r.text).not.toMatch(/ba\.test|creator\.test|22\.5|"ml"|2 oz|Shake|PRICE|"amount"|"instructions"/);
    }
    // Friends also don't learn what is or isn't on the shelf.
    expect((await get('/unlocks/bring', friend)).text).not.toMatch(/shelf|Backyard|makeable|similar/);
  });
});

it('knows what kind of bottle something is', () => {
  const is = (name: string, above: string[] = [], strength = 0) => bottleType(name, above, strength);
  expect(is('Sweet Vermouth')).toBe('wine');
  expect(is('Hendrick\'s', ['Gin', 'Spirits'])).toBe('spirit');
  expect(is('Crème de Violette', ['Liqueurs'])).toBe('liqueur');
  expect(is('Campari', ['Apéritif'])).toBe('liqueur');
  expect(is('Peach bitters')).toBe('bitters');
  expect(is('Rum raisin syrup')).toBe('other');
  expect(is('Non-Alcoholic Rum', ['Spirits'])).toBe('other');
  expect(is('Lime juice', ['Juices'])).toBe('other');
  expect(is('Something strong', [], 40)).toBe('spirit');
});
