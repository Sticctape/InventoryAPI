// Ordering a drink that isn't on tonight's menu: only one we can make, and only while staff have it switched on.
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { BA_TIMING, forgetHanging } from '../src/ba';
import { CAN_MAKE_TIMING, coveredDrinks, forgetAsked } from '../src/can-make';
import type { Env } from '../src/env';
import { MENU, SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ing = (id: number, name: string, in_bar_shelf = true, extra: object = {}) => ({ id, name, in_bar_shelf, strength: 40, materialized_path: null, ingredient_parts: [], ...extra });
const line = (id: number, extra: object = {}) => ({ ingredient: { id, name: `Ingredient ${id}` }, amount: 30, units: 'ml', optional: false, is_specified: false, ...extra });
const drink = (id: number, slug: string, lines: object[], extra: object = {}) => ({ ...SPEC_COCKTAIL, id, slug, name: slug.toUpperCase(), images: [], ingredients: lines, ...extra });

const INGREDIENTS = [
  ing(1, 'Rye Whiskey', false),
  ing(2, 'Rittenhouse Rye', true, { materialized_path: '1/' }),
  ing(3, 'Old Overholt Rye', true, { materialized_path: '1/' }),
  ing(4, 'Honey Syrup', false, { ingredient_parts: [{ ingredient: { id: 5 } }, { ingredient: { id: 6 } }] }),
  ing(5, 'Honey'),
  ing(6, 'Water'),
  ing(7, 'Rye'),
  ing(8, 'Green Chartreuse'),
  ing(9, 'Lime Juice'),
  ing(10, 'Absinthe', false),
];
const LIBRARY = [
  SPEC_COCKTAIL, // the only one on tonight's menu
  drink(50, 'any-rye', [line(1), line(9)]),
  drink(51, 'overholt-only', [line(3), line(9)]),
  drink(52, 'honey-sour', [line(4), line(9)]),
  drink(53, 'by-substitute', [line(10), line(9)]),
  drink(54, 'not-tonight', [line(10)], { in_bar_shelf: false }),
  drink(55, 'optional-rye', [line(9), line(3, { optional: true })]),
];

let env: Env;
let bar: any[];
let shelf: any[];
let down: boolean;
let asked: URL[];
let hub: any[];
let pending: Promise<unknown>[];
let owner: string, staff: string, friend: string, guest: string, tabKey: string;

const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
const kv = () => (env.CACHE as unknown as { map: Map<string, string> }).map;
async function api(method: string, path: string, body?: unknown, token: string | null = guest, headers: Record<string, string> = {}) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', 'X-Tab-Key': tabKey, 'Idempotency-Key': crypto.randomUUID(), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext);
  while (pending.length) await Promise.all(pending.splice(0));
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) as any };
}
const order = (...cocktails: string[]) => api('POST', '/rounds', { items: cocktails.map(cocktail => ({ type: 'menu', cocktail })) });
const allow = (on: unknown, token: string | null = staff) => api('POST', '/bar/off-menu', { on }, token);
const inStock = async (path = '/cocktails') => (await api('GET', path, undefined, null)).body.data.filter((c: any) => c.in_stock).map((c: any) => c.slug);
const passes = (minutes: number) => {
  const list = JSON.parse(kv().get('can-make')!);
  kv().set('can-make', JSON.stringify({ ...list, at: list.at - minutes * 60_000 }));
  forgetAsked();
};
const slowed = (ms: number) => {
  const inner = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => { await new Promise(done => { setTimeout(done, ms); }); init?.signal?.throwIfAborted(); return inner(input, init); });
};
const paths = () => asked.map(u => u.pathname);
function bottle(ingredient: number, level: number | null, spares = 0) {
  const id = `B${ingredient}${level}${spares}`;
  const at = '2026-12-01T00:00:00.000Z';
  raw().prepare(`INSERT INTO bottles (id, brand, name, kind, size_ml, level_ml, spares, counted_at, ingredient_id, ingredient_name, created_at, updated_at)
    VALUES (?, 'Brand', ?, 'other', 750, ?, ?, ?, ?, 'x', ?, ?)`).run(id, id, level, spares, level === null ? null : at, ingredient, at, at);
  return { set: (ml: number) => raw().prepare('UPDATE bottles SET level_ml = ? WHERE id = ?').run(ml, id) };
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  forgetHanging();
  forgetAsked();
  Object.assign(BA_TIMING, { timeoutMs: 6000, noCopyMs: 14_000 });
  CAN_MAKE_TIMING.waitMs = 2500;
  pending = []; hub = []; asked = [];
  down = false;
  bar = [...LIBRARY];
  shelf = [...INGREDIENTS];
  env = makeEnv({
    QUEUE_HUB: { idFromName: (n: string) => n, get: () => ({ fetch: async (_: string, init?: RequestInit) => { hub.push(JSON.parse(String(init?.body))); return Response.json({ sent: 1 }); } }) } as unknown as DurableObjectNamespace,
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(url);
    if (down) throw new TypeError('offline');
    const change = /inventory\/ingredients\/batch-(store|delete)$/.exec(url.pathname);
    if (change) {
      const { ingredients } = JSON.parse(String(init!.body));
      shelf = shelf.map(i => (ingredients.includes(i.id) ? { ...i, in_bar_shelf: change[1] === 'store' } : i));
      const has = (id: number) => shelf.some(i => i.in_bar_shelf && (i.id === id || String(i.materialized_path ?? '').split('/').includes(String(id))));
      bar = bar.map(c => (/rye|overholt/.test(c.slug) ? { ...c, in_bar_shelf: c.ingredients.every((l: any) => l.optional || has(l.ingredient.id)) } : c));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/menu') return Response.json(MENU);
    if (url.pathname === '/api/ingredients') return Response.json({ data: shelf, meta: { last_page: 1 } });
    if (url.pathname === '/api/cocktails') {
      const ids = url.searchParams.get('filter[id]')?.split('|');
      const name = url.searchParams.get('filter[name]')?.toLowerCase();
      const data = bar.filter(c => (!ids || ids.includes(String(c.id))) && (!name || c.name.toLowerCase().includes(name)) && (!url.searchParams.has('filter[bar_shelf]') || c.in_bar_shelf));
      return Response.json({ data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const one = bar.find(c => url.pathname === `/api/cocktails/${c.slug}`);
    return one ? Response.json({ data: one }) : new Response('{}', { status: 404 });
  });
  tabKey = '';
  const login = async (password: string) => (await api('POST', '/login', { password }, null)).body.token as string;
  [owner, staff, friend, guest] = [await login('own'), await login('stf'), await login('frd'), await login('cus')];
  tabKey = (await api('POST', '/tabs', { name: 'Mike' })).body.tab_key;
  await api('POST', '/bar/open', undefined, owner);
  return () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); };
});

describe('what covers a drink', () => {
  it('is the bottle itself, a more specific one, or all the parts of something we make', () => {
    const lines = Object.fromEntries(coveredDrinks(LIBRARY, INGREDIENTS).map(d => [d.slug, d.lines]));
    expect(lines).toEqual({
      'final-ward-1': [[[7]], [[8]]],
      'any-rye': [[[2], [3]], [[9]]],
      'overholt-only': [[[3]], [[9]]],
      'honey-sour': [[[5, 6]], [[9]]],
      'by-substitute': [[[9]]], // Bar Assistant's word for the absinthe
      'optional-rye': [[[9]]],
    });
  });
  it('is only the bottle itself when the recipe insists on it', () => {
    const [d] = coveredDrinks([drink(60, 'exact', [line(1, { is_specified: true })])], shelf.map(i => (i.id === 1 ? { ...i, in_bar_shelf: true } : i)));
    expect(d!.lines).toEqual([[[1]]]);
  });
});

describe('ordering off the menu', () => {
  it('takes any drink we can make, by its real name, next to one from the menu', async () => {
    const r = await order('final-ward-1', 'any-rye', 'honey-sour');
    expect(r.status, r.text).toBe(201);
    expect(r.body.round.items.map((i: any) => [i.type, i.cocktail_slug, i.cocktail_name])).toEqual([
      ['menu', 'final-ward-1', 'Final Ward'], ['menu', 'any-rye', 'ANY-RYE'], ['menu', 'honey-sour', 'HONEY-SOUR'],
    ]);
  });
  it('refuses what we cannot make and what does not exist, and says which', async () => {
    for (const slug of ['not-tonight', 'made-up']) {
      const r = await order('final-ward-1', slug, 'any-rye');
      expect([r.status, r.body.code, r.body.items], slug).toEqual([409, 'unavailable', [1]]);
    }
    expect(raw().prepare('SELECT COUNT(*) AS n FROM rounds').get()).toMatchObject({ n: 0 });
  });
  it('never takes a drink from another bar the token can see', async () => {
    const inner = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string) => (String(input).includes('/cocktails/secret-2')
      ? Response.json({ data: drink(150, 'secret-2', [line(9)], { bar_id: 2 }) }) : inner(input)));
    expect((await order('secret-2')).body.code).toBe('unavailable');
  });
  it('stops for one drink with an 86, and for everything with a pause', async () => {
    await api('POST', '/menu/86', { slug: 'any-rye', out: true }, staff);
    expect((await order('any-rye')).body).toMatchObject({ code: 'unavailable', items: [0], names: ['ANY-RYE'] });
    expect((await order('honey-sour')).status).toBe(201);
    await api('POST', '/bar/pause', { paused: true }, staff);
    expect((await order('honey-sour')).body.code).toBe('paused');
  });
  it('has no options, only a note', async () => {
    const r = await api('POST', '/rounds', { items: [{ type: 'menu', cocktail: 'any-rye', options: { sweet: 'less' } }] });
    expect([r.status, r.body.code, r.body.items]).toEqual([409, 'option_unavailable', [0]]);
    expect((await api('POST', '/rounds', { items: [{ type: 'menu', cocktail: 'any-rye', notes: 'less sweet' }] })).status).toBe(201);
  });
  it('asks Bar Assistant for nothing more when the round is all from the menu', async () => {
    asked = [];
    expect((await order('final-ward-1')).status).toBe(201);
    expect(paths()).not.toContain('/api/ingredients');
  });
  it('is not for the kiosk', async () => {
    const { kiosk_key } = (await api('POST', '/kiosks', undefined, staff)).body;
    const kiosk = (cocktail: string) => api('POST', '/kiosk/rounds', { name: 'Ann', items: [{ type: 'menu', cocktail }] }, null, { 'X-Kiosk-Key': kiosk_key });
    expect((await kiosk('any-rye')).body.code).toBe('unavailable');
    expect((await kiosk('final-ward-1')).status).toBe(201);
  });
});

describe('a finished bottle', () => {
  it('takes its drinks off, although Bar Assistant still has it in stock', async () => {
    const last = bottle(3, 30);
    expect((await order('overholt-only')).status).toBe(201);
    last.set(0);
    expect((await order('overholt-only')).body.code).toBe('unavailable');
    expect((await order('any-rye')).status).toBe(201); // there is another rye
    expect((await order('optional-rye')).status).toBe(201);
    bottle(2, 0);
    expect((await order('any-rye')).body.code).toBe('unavailable');
    bottle(2, 0, 1); // a spare turned up
    expect((await order('any-rye')).status).toBe(201);
  });
  it('and a part of something we make takes that off', async () => {
    bottle(5, 0);
    expect((await order('honey-sour')).body.code).toBe('unavailable');
  });
  it('leaves a drink on the menu alone: that one is up to the bartender', async () => {
    bottle(7, 0);
    expect((await order('final-ward-1')).status).toBe(201);
  });
  it('counts although its category is in stock as well', async () => {
    shelf = shelf.map(i => (i.id === 1 ? { ...i, in_bar_shelf: true } : i)); // "Rye Whiskey", next to the two ryes under it
    shelf = [...shelf, ing(30, 'Rye Syrup', false, { ingredient_parts: [{ ingredient: { id: 1 } }] })];
    bar = [...bar, drink(57, 'just-says-rye', [line(1, { is_specified: true })]), drink(58, 'homemade', [line(30)])];
    bottle(2, 0);
    expect((await order('any-rye')).status).toBe(201); // the other rye
    const last = bottle(3, 200);
    expect((await order('any-rye', 'just-says-rye', 'homemade')).status).toBe(201);
    last.set(0);
    expect((await order('any-rye', 'just-says-rye', 'homemade')).body.items).toEqual([0, 1, 2]);
    const generic = bottle(1, 400); // a bottle we count under the category's own name
    expect((await order('any-rye')).status).toBe(201);
    generic.set(0);
    expect((await order('any-rye')).body.code).toBe('unavailable');
  });
  it('still counts once it is out in Bar Assistant too, while its category is not', async () => {
    shelf = [ing(40, 'Whiskey'), ...shelf.map(i => (i.id === 1 ? { ...i, in_bar_shelf: true, materialized_path: '40/' } : i.materialized_path === '1/' ? { ...i, materialized_path: '40/1/' } : i))];
    bar = [...bar, drink(59, 'any-whiskey', [line(40)])];
    bottle(2, 0);
    bottle(3, 0);
    expect((await order('any-rye', 'any-whiskey')).body.items).toEqual([0, 1]);
    shelf = shelf.map(i => ([2, 3].includes(i.id) ? { ...i, in_bar_shelf: false } : i));
    passes(20);
    expect((await order('any-rye', 'any-whiskey')).body.items).toEqual([0, 1]);
    raw().exec('DELETE FROM bottles'); // nothing of ours to go by: Bar Assistant's word
    expect((await order('any-rye', 'any-whiskey')).status).toBe(201);
  });
  it('counts under its other spelling too', async () => {
    shelf = [...shelf, ing(20, 'Vida Del Maguey Mezcal'), ing(21, 'Del Maguey Vida Mezcal')];
    bar = [...bar, drink(56, 'smoky', [line(21)])];
    bottle(20, 0);
    expect((await order('smoky')).body.code).toBe('unavailable');
  });
});

describe('marked on the stock screen', () => {
  it('goes all the way to an order: the last one out takes "any rye" along, whatever the countdown left in, and one in brings it back', async () => {
    env.BA_SHELF_TOKEN = 'shelf-token';
    const mark = (id: number, in_stock: boolean) => api('POST', `/stock/${id}`, { in_stock }, staff);
    shelf = shelf.map(i => (i.id === 1 ? { ...i, in_bar_shelf: true } : i));
    bottle(2, 0); // the countdown got there, and nobody answered the question
    expect((await order('any-rye')).status).toBe(201);
    expect((await mark(3, false)).body.items.map((i: any) => i.id)).toEqual([3, 1]);
    expect((await order('any-rye')).body.code, 'at once').toBe('unavailable');
    passes(6);
    expect((await order('any-rye')).body.code, 'and later').toBe('unavailable');
    forgetAsked();
    await mark(2, true);
    expect((await order('any-rye')).status).toBe(201);
    expect((await order('overholt-only')).body.code).toBe('unavailable');
  });
  it('leaves a bottle alone that others stand under: no genepy is no reason to refuse Green Chartreuse', async () => {
    shelf = [...shelf, ing(30, 'Mountain Genepy', true, { materialized_path: '8/' })];
    bar = [...bar, drink(56, 'last-word', [line(8), line(9)])];
    expect((await order('last-word')).status).toBe(201);
    change(30, 0);
    expect((await order('last-word')).status).toBe(201);
    bottle(30, 0);
    passes(6);
    expect((await order('last-word')).status).toBe(201);
  });
  const change = (id: number, inStock: number) => raw().prepare("INSERT OR REPLACE INTO stock_changes (ingredient_id, in_stock, source, at) VALUES (?, ?, 'owner', ?)").run(id, inStock, new Date(Date.now() + 5).toISOString());
  it('counts before the list is read again', async () => {
    expect((await order('overholt-only')).status).toBe(201);
    down = true; // so there is no newer list
    change(3, 0);
    expect((await order('overholt-only')).body.code).toBe('unavailable');
    expect((await order('any-rye')).status).toBe(201);
    change(2, 0); // the general entry stays: whoever marks the last one out says so about that one too
    expect((await order('any-rye')).body.code).toBe('unavailable');
  });
  it('brings back what needs it at the next look', async () => {
    shelf = shelf.map(i => (i.id === 3 ? { ...i, in_bar_shelf: false } : i));
    bar = LIBRARY.map(c => (c.slug === 'overholt-only' ? { ...c, in_bar_shelf: false } : c));
    expect(await inStock()).not.toContain('overholt-only');
    shelf = [...INGREDIENTS];
    bar = [...LIBRARY];
    change(3, 1);
    forgetAsked();
    expect(await inStock()).toContain('overholt-only');
  });
});

describe('the switch', () => {
  it('starts on, tells every screen, and stays as it is from night to night', async () => {
    expect((await api('GET', '/bar', undefined, null)).body.off_menu).toBe(true);
    hub = [];
    const off = await allow(false);
    expect([off.status, off.body.off_menu, off.body.open]).toEqual([200, false, true]);
    expect(hub).toMatchObject([{ type: 'bar.updated', bar: { off_menu: false } }]);
    expect((await order('any-rye')).body.code).toBe('unavailable');
    expect((await order('final-ward-1')).status).toBe(201);
    await api('POST', '/bar/close', { open_items: 'cancel' }, owner);
    expect((await api('GET', '/bar', undefined, null)).body).toMatchObject({ open: false, off_menu: false });
    expect((await allow(true, owner)).body).toMatchObject({ open: false, off_menu: true }); // the bar is closed
    await api('POST', '/bar/open', undefined, owner);
    expect((await order('any-rye')).status).toBe(201);
    expect((await api('GET', '/queue?v=2', undefined, staff)).body.bar.off_menu).toBe(true);
  });
  it('is for staff only', async () => {
    for (const [token, status] of [[null, 401], [guest, 403], [friend, 403]] as const) expect((await allow(false, token)).status).toBe(status);
    for (const bad of [undefined, null, 'off', 0]) expect((await allow(bad)).body.code).toBe('bad_request');
    expect((await api('GET', '/bar', undefined, null)).body.off_menu).toBe(true);
  });
  it('is off without its table, and the bar goes on', async () => {
    raw().exec('DROP TABLE settings');
    expect((await api('GET', '/bar', undefined, null)).body).toMatchObject({ open: true, off_menu: false });
    expect((await api('GET', '/queue?v=2', undefined, staff)).status).toBe(200);
    expect((await order('final-ward-1')).status).toBe(201);
    expect((await order('any-rye')).body.code).toBe('unavailable');
  });
});

describe('in_stock in the library', () => {
  const CAN = ['final-ward-1', 'any-rye', 'overholt-only', 'honey-sour', 'by-substitute', 'optional-rye'];
  it('goes by the same list as an order', async () => {
    expect(await inStock()).toEqual(CAN);
    bottle(3, 0);
    expect(await inStock()).toEqual(CAN.filter(s => s !== 'overholt-only'));
    expect((await api('GET', '/cocktails/overholt-only', undefined, null)).body.in_stock).toBe(false);
    expect((await api('GET', '/cocktails/any-rye', undefined, null)).body.in_stock).toBe(true);
    expect((await api('GET', '/cocktails/not-tonight', undefined, null)).body.in_stock).toBe(false);
  });
  it('filters by it, together with a search', async () => {
    bottle(3, 0);
    const r = await api('GET', '/cocktails?in_stock=true', undefined, null);
    expect(r.body.data.map((c: any) => c.slug)).toEqual(CAN.filter(s => s !== 'overholt-only'));
    expect(r.body.meta.total).toBe(5);
    expect((await api('GET', '/cocktails?in_stock=true&q=rye', undefined, null)).body.data.map((c: any) => c.slug)).toEqual(['any-rye', 'optional-rye']);
  });
  it('an empty shelf is an empty list, not all of them', async () => {
    bar = LIBRARY.map(c => ({ ...c, in_bar_shelf: false }));
    expect((await api('GET', '/cocktails?in_stock=true', undefined, null)).body.data).toEqual([]);
  });
  it('shows no amounts, bottles or stock numbers to the public', async () => {
    for (const path of ['/cocktails', '/cocktails/any-rye', '/bar']) {
      expect((await api('GET', path, undefined, null)).text).not.toMatch(/amount|units|instructions|level_ml|"lines"|in_bar_shelf|ingredient_id/);
    }
  });
  it("falls back to Bar Assistant's own answer when ours can't be worked out", async () => {
    raw().exec('DROP TABLE bottles');
    expect(await inStock()).toEqual(CAN);
    expect((await api('GET', '/cocktails?in_stock=true', undefined, null)).body.meta.total).toBe(6);
    expect((await order('any-rye')).body.code).toBe('unavailable'); // but no order on a guess
  });
});

describe('the saved list', () => {
  it('is used for 5 minutes, then a new shelf shows for the next one who asks', async () => {
    expect((await order('any-rye')).status).toBe(201);
    bar = LIBRARY.map(c => (c.slug === 'any-rye' ? { ...c, in_bar_shelf: false } : c));
    asked = [];
    expect((await order('any-rye')).status).toBe(201);
    expect(paths()).not.toContain('/api/ingredients');
    passes(5);
    expect((await order('any-rye')).status).toBe(201); // nobody waits for the new one
    expect((await order('any-rye')).body.code).toBe('unavailable');
  });
  it('keeps orders going while the homelab is down', async () => {
    await order('any-rye');
    down = true;
    passes(60);
    expect((await order('honey-sour')).status).toBe(201);
    asked = [];
    expect((await order('honey-sour')).status).toBe(201);
    expect(paths()).not.toContain('/api/ingredients'); // not again right away
    kv().delete('can-make');
    const r = await order('honey-sour');
    expect([r.status, r.body.code]).toEqual([409, 'unavailable']);
    expect((await order('final-ward-1')).status).toBe(201);
  });
  it('is worth a short wait after a quiet time, and no more than that', async () => {
    await order('any-rye');
    bar = LIBRARY.map(c => (c.slug === 'any-rye' ? { ...c, in_bar_shelf: false } : c));
    passes(20);
    expect((await order('any-rye')).body.code).toBe('unavailable');
    bar = [...LIBRARY];
    passes(20);
    CAN_MAKE_TIMING.waitMs = 5;
    slowed(60);
    expect((await order('any-rye')).body.code).toBe('unavailable'); // still the last list
    expect((await order('any-rye')).status).toBe(201);
  });
  it('is read once when everybody asks at the same moment', async () => {
    await order('any-rye');
    passes(5);
    asked = [];
    await Promise.all(Array.from({ length: 8 }, () => api('GET', '/cocktails', undefined, null)));
    expect(paths().filter(p => p === '/api/ingredients')).toHaveLength(1);
  });
  it('is not mixed with older pages, and a slow page does not put the menu back to an older copy', async () => {
    await api('GET', '/unlocks', undefined, owner); // saves the pages for itself
    expect([...kv().keys()].filter(k => k.startsWith('ba:/ingredients'))).toHaveLength(1);
    BA_TIMING.noCopyMs = 20;
    slowed(60);
    expect((await order('any-rye')).body.code).toBe('unavailable');
    expect(kv().has('can-make')).toBe(false);
    asked = [];
    await api('GET', '/menu', undefined, null);
    expect(paths()).toContain('/api/menu');
  });
  it('survives an empty answer and a copy that cannot be read', async () => {
    await order('any-rye');
    passes(5);
    const whole = kv().get('can-make')!;
    for (const empty of [() => { bar = []; }, () => { bar = [...LIBRARY]; shelf = []; }]) {
      empty();
      forgetAsked();
      expect((await order('honey-sour')).status).toBe(201);
      expect(kv().get('can-make')).toBe(whole);
    }
    shelf = [...INGREDIENTS];
    kv().set('can-make', whole.slice(0, 100));
    expect((await order('honey-sour')).status).toBe(201);
    expect(JSON.parse(kv().get('can-make')!).drinks).toHaveLength(6);
  });
  it('has room for a lot of drinks: with Bar Assistant down the filtered library says so', async () => {
    bar = Array.from({ length: 150 }, (_, i) => drink(1000 + i, `drink-${i}`, [line(9)]));
    expect((await api('GET', '/cocktails?in_stock=true', undefined, null)).body.meta.total).toBe(150);
    down = true;
    expect((await api('GET', '/cocktails?in_stock=true&q=x', undefined, null)).status).toBe(502);
  });
  it('is used even when it cannot be saved', async () => {
    env.CACHE.put = async () => { throw new Error('KV PUT failed: 429'); };
    expect((await order('any-rye')).status).toBe(201);
  });
});
