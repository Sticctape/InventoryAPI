import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { buildShelf, offerFor, forgetShelfRead } from '../src/options';
import { ntfyRoundMessage } from '../src/pos-notify';
import { fromBa } from '../src/views';
import { MENU, SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const SLUG = 'final-ward-1';
const ing = (id: number, name: string, in_bar_shelf = true, extra: object = {}) => ({ id, name, in_bar_shelf, strength: 0, materialized_path: null, ...extra });
const INGREDIENTS = [
  ing(1, 'Spirits', false),
  ing(2, 'Gin', true, { materialized_path: '1/' }),
  ing(3, 'Citadelle Gin', true, { materialized_path: '1/2/' }),
  ing(4, 'Bourbon', false, { materialized_path: '1/' }),
  ing(5, 'Eastern Kille Cognac Finished Bourbon', true, { materialized_path: '1/' }),
  ing(6, 'Del Maguey Vida', true, { materialized_path: '1/60/' }),
  ing(60, 'Mezcal', false, { materialized_path: '1/' }),
  ing(7, 'Rye', true),
  ing(8, 'Green Chartreuse', true),
  ing(9, 'Ginger beer', true),
  ing(10, 'Grated Nutmeg', true),
  ing(11, 'Sloe Gin', true),
  ing(12, 'Smirnoff Vodka', false),
  ing(13, 'Bourbon Cherries', true),
  ing(14, 'Non-alcoholic Rum', true, { strength: 0.5 }),
  ing(15, 'Rittenhouse Rye Whiskey', true),
];
const SWAPS = ['Eastern Kille Cognac Finished Bourbon', 'Del Maguey Vida', 'Citadelle Gin'];
const line = (id: number, name: string, amount: number, units = 'ml', optional = false) => ({ ingredient: { id, name }, amount, units, optional });
const drink = (ingredients: any[], extra: object = {}) => ({ ...SPEC_COCKTAIL, ingredients, ...extra });
const offer = (ingredients: any[], extra: object = {}, shelf = INGREDIENTS) => offerFor(fromBa(drink(ingredients, extra)), buildShelf(shelf));

describe('what a drink offers', () => {
  it('sweetness, strength and every other spirit in stock, close relatives first', () => {
    expect(offer(SPEC_COCKTAIL.ingredients)).toEqual({ less_sweet: true, lighter: true, stronger: true, base: 'Rye', swaps: SWAPS });
  });
  it('swaps the biggest pour, and never for something already in the drink', () => {
    const o = offer([line(3, 'Citadelle Gin', 15), line(7, 'Rye', 45), line(6, 'Del Maguey Vida', 5, 'ml', true)])!;
    expect(o.base).toBe('Rye');
    expect(o.swaps).toEqual(['Eastern Kille Cognac Finished Bourbon']);
  });
  it('an alcohol-free drink has no strength and no base', () => {
    const soft = { less_sweet: true, lighter: false, stronger: false, base: null, swaps: [] };
    expect(offer([line(9, 'Ginger beer', 120), line(20, 'Lime juice', 20)])).toEqual(soft);
    expect(offer([line(14, 'Non-alcoholic Rum', 45), line(21, 'Honey syrup', 20)])).toEqual(soft);
    expect(offer([line(7, 'Rye', 45), line(21, 'Honey syrup', 20)], { tags: [{ name: 'Mocktail' }] })).toEqual(soft);
    expect(offer([line(20, 'Lime juice', 20), line(22, 'Soda water', 120)])).toBeNull();
  });
  it('a dry drink is not offered less sweet, and a liqueur drink has no base to swap', () => {
    expect(offer([line(3, 'Citadelle Gin', 60), line(23, 'Dry vermouth', 10)])).toMatchObject({ less_sweet: false, stronger: true });
    expect(offer([line(8, 'Green Chartreuse', 45), line(20, 'Lime juice', 20)])).toEqual({ less_sweet: true, lighter: true, stronger: true, base: null, swaps: [] });
  });
  it('knows a spirit Bar Assistant has never listed, and works without a shelf', () => {
    expect(offer([line(99, 'Bulleit Bourbon Whiskey', 60)], {}, [])).toEqual({ less_sweet: false, lighter: true, stronger: true, base: null, swaps: [] });
    expect(offer([line(99, 'Bulleit Bourbon Whiskey', 60)])!.base).toBe('Bulleit Bourbon Whiskey');
  });
});

describe('a full shelf', () => {
  const full = ['Bulleit Bourbon', 'Elijah Craig Bourbon', 'Woodford Reserve Bourbon', 'Old Overholt Rye Whiskey', 'Rittenhouse Rye Whiskey', 'Del Maguey Vida Mezcal',
    'Vida Del Maguey Mezcal', 'Adictivo Tequila', 'Lalo Tequila', 'Smirnoff Vodka', 'Doorlys 12 year Rum', 'Smith & Cross Rum', 'Plantaray O.F.T.D Overproof Rum',
    'Plantaray Pineapple Rum', 'Pierre Ferrand 1840 Cognac', 'Citadelle Gin', 'Aviation Gin'].map((name, i) => ing(200 + i, name));
  it('offers every kind before a second bottle of one, once each, and no overproof or flavored rum', () => {
    expect(offer([line(215, 'Citadelle Gin', 60)], {}, full)!.swaps).toEqual([
      'Bulleit Bourbon', 'Elijah Craig Bourbon', 'Old Overholt Rye Whiskey', 'Rittenhouse Rye Whiskey', 'Del Maguey Vida Mezcal',
      'Adictivo Tequila', 'Lalo Tequila', 'Smirnoff Vodka', 'Doorlys 12 year Rum', 'Pierre Ferrand 1840 Cognac',
    ]);
  });
  it('leaves flavored whiskey out, but not apple brandy', () => {
    const shelf = ['Crown Royal Regal Apple Whisky', 'Tennessee Honey Whiskey', "Laird's Apple Brandy", 'Citadelle Gin'].map((name, i) => ing(300 + i, name));
    expect(offer([line(303, 'Citadelle Gin', 60)], {}, shelf)!.swaps).toEqual(["Laird's Apple Brandy"]);
  });
  it('keeps the sipping bottles back', () => {
    const shelf = ['Ardbeg 17 Year Scotch', 'Monkey Shoulder Scotch', 'Citadelle Gin', "Dragon's Milk Origin D&D Mead Cask Whiskey", 'Hibiki Harmony Japanese Whisky'].map((name, i) => ing(310 + i, name));
    expect(offer([line(312, 'Citadelle Gin', 60)], {}, shelf)!.swaps).toEqual(['Monkey Shoulder Scotch']);
  });
  it('knows liqueurs by name', () => {
    expect(offer([line(99, 'Disaronno Amaretto', 45), line(20, 'Lemon juice', 20)])).toEqual({ less_sweet: true, lighter: true, stronger: true, base: null, swaps: [] });
  });
});

let env: Env;
let down: boolean;
let ntfy: string[];
let recipe: any;
let owner: string, staff: string, friend: string, guest: string, tabKey: string;
const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
const itemRow = (id: string) => raw().prepare('SELECT * FROM items WHERE id = ?').get(id) as any;
let pending: Promise<unknown>[];
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;

async function api(method: string, path: string, body?: unknown, token: string | null = guest, headers: Record<string, string> = {}) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', 'X-Tab-Key': tabKey ?? '', 'Idempotency-Key': crypto.randomUUID(), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
  while (pending.length) await Promise.all(pending.splice(0));
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) as any };
}
const order = (options?: unknown, extra: object = {}) => api('POST', '/rounds', { items: [{ type: 'menu', cocktail: SLUG, ...(options === undefined ? {} : { options }), ...extra }] });
const offered = async (token: string | null = null) => (await api('GET', '/menu', undefined, token)).body.categories[0].items[0].options;
const switchTo = (cocktail_id: string, on: boolean, token: string | null = owner) => api('POST', '/options', { cocktail_id, on }, token);
let n = 0;
function bottle(ingredient: number, level: number | null, spares = 0) {
  const id = `B${++n}`;
  const at = '2026-12-01T00:00:00.000Z';
  raw().prepare(`INSERT INTO bottles (id, brand, name, kind, size_ml, level_ml, spares, counted_at, ingredient_id, ingredient_name, created_at, updated_at)
    VALUES (?, 'Brand', ?, 'other', 750, ?, ?, ?, ?, 'x', ?, ?)`).run(id, id, level, spares, level === null ? null : at, ingredient, at, at);
  return id;
}
/** Another shelf than INGREDIENTS. */
const fillShelf = (list: any[]) => env.CACHE.put('options:shelf', JSON.stringify({ at: Date.now(), list: buildShelf(list) }));
const TWINS = [ing(7, 'Rye'), ing(8, 'Green Chartreuse'), ing(40, 'Del Maguey Vida Mezcal'), ing(41, 'Vida Del Maguey Mezcal'), ing(42, 'Citadelle Gin')];
const level = (id: string) => (raw().prepare('SELECT level_ml FROM bottles WHERE id = ?').get(id) as any).level_ml;
const to = (id: string, status: string) => api('POST', `/items/${id}/status`, { status, version: itemRow(id).version }, staff);

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  pending = [];
  down = false;
  ntfy = [];
  recipe = SPEC_COCKTAIL;
  env = makeEnv({ NTFY_URL: 'https://ntfy.test/bar' } as Partial<Env>);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'ntfy.test') { ntfy.push(String(init?.body)); return new Response('{}'); }
    if (down) throw new TypeError('offline');
    if (url.pathname === '/api/menu') return Response.json(MENU);
    if (url.pathname === '/api/ingredients') return Response.json({ data: INGREDIENTS, meta: { last_page: 1 } });
    if (url.pathname === '/api/cocktails') return Response.json({ data: [recipe], meta: { last_page: 1 } });
    if (url.pathname === `/api/cocktails/${SLUG}`) return Response.json({ data: recipe });
    return new Response('{}', { status: 404 });
  });
  tabKey = '';
  const login = async (password: string) => (await api('POST', '/login', { password }, null)).body.token as string;
  [owner, staff, friend, guest] = [await login('own'), await login('stf'), await login('frd'), await login('cus')];
  tabKey = (await api('POST', '/tabs', { name: 'Mike' })).body.tab_key;
  await api('POST', '/bar/open', undefined, owner);
  return () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); };
});

describe('GET /menu', () => {
  it('lists the options for everyone, by name only', async () => {
    for (const token of [null, guest, friend]) expect(await offered(token)).toEqual({ less_sweet: true, lighter: true, stronger: true, base: 'Rye', swaps: SWAPS });
    const { text } = await api('GET', '/menu', undefined, null);
    for (const secret of ['amount', 'units', 'instructions', 'Shake hard', 'ba.test', 'level_ml', 'in_bar_shelf']) expect(text).not.toContain(secret);
    expect((await api('GET', '/menu', undefined, friend)).text).toContain('Shake hard');
  });
  it('leaves out a spirit whose bottles are all finished', async () => {
    bottle(6, 0);
    expect((await offered()).swaps).not.toContain('Del Maguey Vida');
    bottle(6, 0, 1); // there is a spare
    expect((await offered()).swaps).toContain('Del Maguey Vida');
    bottle(3, null); // nobody counted it
    expect((await offered()).swaps).toContain('Citadelle Gin');
  });
  it('leaves out a finished bottle under its other spelling too, unless there is a full one by that name', async () => {
    await fillShelf(TWINS);
    bottle(40, 0);
    expect((await offered()).swaps).toEqual(['Citadelle Gin']);
    expect((await order({ base: 'Vida Del Maguey Mezcal' })).body.code).toBe('option_unavailable');
    bottle(41, 750);
    expect((await offered()).swaps).toEqual(['Vida Del Maguey Mezcal', 'Citadelle Gin']);
  });
  it('knows at once what was marked on the stock screen', async () => {
    const change = (inStock: number) => raw().prepare("INSERT OR REPLACE INTO stock_changes (ingredient_id, in_stock, source, at) VALUES (3, ?, 'staff', ?)").run(inStock, new Date().toISOString());
    expect((await offered()).swaps).toContain('Citadelle Gin');
    change(0);
    expect((await offered()).swaps).not.toContain('Citadelle Gin');
    change(1);
    expect((await offered()).swaps).toContain('Citadelle Gin');
  });
  it('still knows it in an outage, when an older list is all there is', async () => {
    const kv = (env.CACHE as any).map;
    expect((await offered()).swaps).toContain('Citadelle Gin');
    const age = (minutes: number) => kv.set('options:shelf', JSON.stringify({ ...JSON.parse(kv.get('options:shelf')), at: Date.now() - minutes * 60_000 }));
    age(10);
    raw().prepare("INSERT INTO stock_changes (ingredient_id, in_stock, source, at) VALUES (3, 0, 'staff', ?)").run(new Date(Date.now() - 7 * 60_000).toISOString());
    down = true;
    forgetShelfRead();
    expect((await offered()).swaps).not.toContain('Citadelle Gin');
    expect((await offered()).swaps).not.toContain('Citadelle Gin');
  });
  it('still answers when the options cannot be worked out', async () => {
    raw().exec('DROP TABLE options_off');
    const r = await api('GET', '/menu', undefined, null);
    expect([r.status, r.body.categories[0].items[0].name, r.body.categories[0].items[0].options]).toEqual([200, 'Final Ward', null]);
  });
  it('uses the last copy of the shelf while the homelab is down', async () => {
    await offered();
    down = true;
    expect((await offered()).swaps).toEqual(SWAPS);
    (env.CACHE as any).map.set('options:shelf', JSON.stringify({ ...JSON.parse((env.CACHE as any).map.get('options:shelf')), at: 0 }));
    expect((await offered()).swaps).toEqual(SWAPS);
  });
});

describe('a party menu', () => {
  it('has the same options and switches, also from its saved recipes while the homelab is down', async () => {
    const made = await api('POST', '/parties', { name: 'NYE', sections: [{ name: 'Midnight', items: [{ slug: SLUG }] }] }, owner);
    expect(made.status, made.text).toBe(201);
    await api('POST', `/parties/${made.body.id ?? made.body.party.id}/live`, { live: true }, owner);
    expect(await offered()).toMatchObject({ base: 'Rye', swaps: SWAPS });
    const page = await api('GET', '/parties/nye/menu', undefined, null); // what the party's QR code opens
    expect(page.body.categories[0].items[0].options).toMatchObject({ base: 'Rye', swaps: SWAPS });
    expect(page.text).not.toMatch(/amount|instructions|Shake hard/);
    down = true;
    for (const k of [...(env.CACHE as any).map.keys()]) if (k.startsWith('ba:')) (env.CACHE as any).map.delete(k);
    expect(await offered()).toMatchObject({ base: 'Rye', swaps: SWAPS });
    expect((await order({ base: 'Citadelle Gin' })).status).toBe(201);
    await switchTo('42', false);
    expect(await offered()).toBeNull();
  });
});

describe('ordering', () => {
  it('stores what was picked and tells the bartender', async () => {
    const r = await order({ sweet: 'less', strength: 'stronger', base: 'Del Maguey Vida' });
    expect(r.status, r.text).toBe(201);
    const picked = { sweet: 'less', strength: 'stronger', base: { name: 'Del Maguey Vida', from: 'Rye' } };
    expect(r.body.round.items[0].options).toEqual(picked);
    expect((await api('GET', '/queue?v=2', undefined, staff)).body.open[0].items[0].options).toEqual(picked);
    expect((await api('GET', '/rounds/mine')).body.open[0].items[0].options).toEqual(picked);
    expect(ntfy.join()).toContain('Final Ward (less sweet, stronger, Del Maguey Vida instead of Rye)');
  });
  it('changes nothing for a drink without options, or an app that has never heard of them', async () => {
    for (const o of [undefined, null, {}, { sweet: null, strength: null, base: null }]) {
      const r = await order(o);
      expect([r.status, r.body.round.items[0].options]).toEqual([201, null]);
    }
    expect(ntfy.at(-1)).toMatch(/: Final Ward$/);
  });
  it('counts drinks with different options apart in the alert', () => {
    const item = (options: any) => ({ type: 'menu', cocktail_name: 'Paloma', options, custom: null, notes: '' });
    const less = { sweet: 'less', strength: null, base: null };
    expect(ntfyRoundMessage({ tab: { name: 'Mike', code: 'K7QD' }, items: [item(null), item(less), item(less)] } as any)).toBe('Mike #K7QD: Paloma, 2x Paloma (less sweet)');
  });
  it('takes every bottle it offers, however its name was typed into Bar Assistant', async () => {
    const names = ['Plantaray  3 Star Rum', 'Adictivo\u00a0Tequila', 'Rhum Cle\u0301ment Agricole Rum', 'Smirnoff\u200b Vodka', ' Citadelle Gin ', `Very ${'long '.repeat(30)}Gin`];
    for (const name of names) {
      await fillShelf([ing(7, 'Rye'), ing(8, 'Green Chartreuse'), ing(30, name)]);
      expect((await offered()).swaps, name).toEqual([name]);
      const r = await order({ sweet: 'less', base: name });
      expect(r.status, `${name}: ${r.text}`).toBe(201);
      expect(r.body.round.items[0].options.base).toEqual({ name, from: 'Rye' });
      await to(r.body.round.items[0].id, 'declined'); // at most 8 on the go
    }
  });
  it('refuses the whole round when an option is not offered', async () => {
    recipe = drink([line(3, 'Citadelle Gin', 60), line(23, 'Dry vermouth', 10)]);
    for (const o of [{ sweet: 'less' }, { base: 'Smirnoff Vodka' }, { base: 'Citadelle Gin' }, { base: 'Gin' }, { base: 'Grated Nutmeg' }, { base: '<img src=x>' }, { strength: 'lighter', base: 'Absinthe' }]) {
      const r = await order(o);
      expect([o, r.status, r.body.code, r.body.items, r.body.names]).toEqual([o, 409, 'option_unavailable', [0], ['Final Ward']]);
    }
    expect(raw().prepare('SELECT COUNT(*) AS n FROM rounds').get()).toMatchObject({ n: 0 });
    const ok = { type: 'menu', cocktail: SLUG };
    const mixed = await api('POST', '/rounds', { items: [ok, { ...ok, options: { sweet: 'less' } }] });
    expect([mixed.status, mixed.body.items]).toEqual([409, [1]]);
  });
  it('refuses strength and a base on an alcohol-free drink', async () => {
    recipe = drink([line(9, 'Ginger beer', 120)]);
    for (const o of [{ strength: 'stronger' }, { strength: 'lighter' }, { base: 'Citadelle Gin' }]) expect((await order(o)).body.code).toBe('option_unavailable');
    expect((await order({ sweet: 'less' })).status).toBe(201);
  });
  it('refuses what makes no sense', async () => {
    for (const o of ['less', ['less'], { sweet: 'more' }, { strength: 'double' }, { base: 5 }, { base: ' ' }, { price: 0 }, { strength: ['lighter', 'stronger'] }]) {
      expect([o, (await order(o)).body.code]).toEqual([o, 'bad_request']);
    }
    const custom = { type: 'custom', custom: { base: 'gin' }, options: { sweet: 'less' } };
    expect((await api('POST', '/rounds', { items: [custom] })).status).toBe(400);
  });
  it('a retry gets the first round back, even after the option was switched off', async () => {
    const key = { 'Idempotency-Key': 'same-key-1234' };
    const items = { items: [{ type: 'menu', cocktail: SLUG, options: { sweet: 'less' } }] };
    const first = await api('POST', '/rounds', items, guest, key);
    await switchTo('42', false);
    const again = await api('POST', '/rounds', items, guest, key);
    expect([again.status, again.body.round.id]).toEqual([200, first.body.round.id]);
  });
});

describe('owner switches', () => {
  it('one drink off, then everything off', async () => {
    expect((await switchTo('42', false)).status).toBe(200);
    expect((await switchTo('42', false)).status).toBe(200); // tapped twice
    expect(await offered()).toBeNull();
    expect((await order({ sweet: 'less' })).body.code).toBe('option_unavailable');
    expect((await order()).status).toBe(201);
    let page = (await api('GET', '/options', undefined, owner)).body;
    expect([page.on, page.categories[0].items[0].on, page.categories[0].items[0].offer.base]).toEqual([true, false, 'Rye']);

    await switchTo('42', true);
    expect(await offered()).not.toBeNull();
    await switchTo('*', false);
    expect(await offered()).toBeNull();
    expect((await order({ sweet: 'less' })).body.code).toBe('option_unavailable');
    page = (await api('GET', '/options', undefined, owner)).body;
    expect([page.on, page.categories[0].items[0].on]).toEqual([false, true]);
  });
  it('a bottle off for every drink, and back on', async () => {
    const swapBottle = (bottle_id: string, on: boolean, token: string | null = owner) => api('POST', '/options', { bottle_id, on }, token);
    const bottles = async () => (await api('GET', '/options', undefined, owner)).body.bottles;
    expect((await bottles()).find((b: any) => b.id === '6')).toEqual({ id: '6', name: 'Del Maguey Vida', kind: 'mezcal', on: true });
    expect((await bottles()).map((b: any) => b.name)).not.toContain('Smirnoff Vodka'); // not in stock

    expect((await swapBottle('6', false, staff)).status).toBe(403);
    expect((await swapBottle('6', false)).status).toBe(200);
    expect((await bottles()).find((b: any) => b.id === '6').on).toBe(false);
    expect((await offered()).swaps).toEqual(SWAPS.filter(s => s !== 'Del Maguey Vida'));
    expect((await order({ base: 'Del Maguey Vida' })).body.code).toBe('option_unavailable');

    await swapBottle('6', true);
    expect((await offered()).swaps).toEqual(SWAPS);
    expect((await order({ base: 'Del Maguey Vida' })).status).toBe(201);
  });
  it('a bottle entered twice goes off under both names, and either switch brings it back', async () => {
    await fillShelf(TWINS);
    const mezcals = async () => (await api('GET', '/options', undefined, owner)).body.bottles.filter((b: any) => b.kind === 'mezcal').map((b: any) => [b.id, b.on]);
    const flip = (bottle_id: string, on: boolean) => api('POST', '/options', { bottle_id, on }, owner);
    expect((await offered()).swaps).toEqual(['Del Maguey Vida Mezcal', 'Citadelle Gin']);
    await flip('40', false);
    expect((await offered()).swaps).toEqual(['Citadelle Gin']);
    expect((await order({ base: 'Vida Del Maguey Mezcal' })).body.code).toBe('option_unavailable');
    expect(await mezcals()).toEqual([['40', false], ['41', false]]); // the page shows what guests get
    await flip('41', true);
    expect(await mezcals()).toEqual([['40', false], ['41', true]]);
    expect((await offered()).swaps).toEqual(['Vida Del Maguey Mezcal', 'Citadelle Gin']);
    await flip('41', false);
    await flip('40', true);
    expect((await offered()).swaps).toEqual(['Del Maguey Vida Mezcal', 'Citadelle Gin']);
  });
  it('a bottle that starts off can be switched on', () => {
    const shelf = buildShelf([ing(320, 'Hibiki Harmony Japanese Whisky'), ing(321, 'Citadelle Gin')]);
    const swaps = (list: typeof shelf) => offerFor(fromBa(drink([line(321, 'Citadelle Gin', 60)])), list)!.swaps;
    expect(swaps(shelf)).toEqual([]);
    expect(swaps(shelf.map(b => ({ ...b, allowed: true })))).toEqual(['Hibiki Harmony Japanese Whisky']);
  });
  it('are for the owner only', async () => {
    for (const [token, status] of [[null, 401], [guest, 403], [friend, 403], [staff, 403]] as const) {
      expect((await api('GET', '/options', undefined, token)).status).toBe(status);
      expect((await switchTo('42', false, token)).status).toBe(status);
    }
    expect(await offered()).not.toBeNull();
    for (const bad of [{ cocktail_id: 42, on: true }, { cocktail_id: 'x', on: true }, { cocktail_id: '42' }, { bottle_id: '*', on: true }, { bottle_id: 6, on: true }, { bottle_id: '6' }, { cocktail_id: '42', bottle_id: '6', on: true }, null]) {
      expect((await api('POST', '/options', bad, owner)).status).toBe(400);
    }
  });
});

describe('a swapped base and the bottles', () => {
  it('counts down the bottle that was picked, and undo gives it back', async () => {
    const [rye, char, mezcal] = [bottle(7, 750), bottle(8, 750), bottle(6, 750)];
    const id = (await order({ base: 'Del Maguey Vida' })).body.round.items[0].id;
    await to(id, 'ready');
    expect([level(rye), level(char), level(mezcal)]).toEqual([750, 727, 727]);
    await to(id, 'making');
    expect([level(rye), level(char), level(mezcal)]).toEqual([750, 750, 750]);
  });
  it('never falls back to the bottle it replaced', async () => {
    const rye = bottle(7, 750);
    const id = (await order({ base: 'Del Maguey Vida' })).body.round.items[0].id; // nobody counts the mezcal
    await to(id, 'ready');
    expect(level(rye)).toBe(750);
  });
  it('less sweet and stronger pour the recipe as written', async () => {
    const [rye, char] = [bottle(7, 750), bottle(8, 750)];
    const id = (await order({ sweet: 'less', strength: 'stronger' })).body.round.items[0].id;
    await to(id, 'ready');
    expect([level(rye), level(char)]).toEqual([727, 727]);
  });
});
