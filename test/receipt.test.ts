// What drinks cost on the receipts: worked out from bottle prices, the same for a guest and for the whole party, and the
// real cost only ever for the owner.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaIngredient } from '../src/ba-shelf';
import { kindOf } from '../src/bottle-kind';
import { LOWEST_PRICE, barPrice, pourCoster } from '../src/pour-cost';
import { fakePrice } from '../src/receipt';
import { SPEC_COCKTAIL } from './helpers';
import { type Guest, customItem, guest, json, menuItem, night, order, raw, setStatus, useNight } from './night';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('what a pour costs', () => {
  const TREE: [number, string, number[], number, number?][] = [
    [1, 'Agave', [], 0], [2, 'Mezcal', [1], 40], [3, 'Tequila', [1, 2], 40], [4, 'Casa Uno Blanco Tequila', [1, 2, 3], 40],
    [5, 'Whiskey', [], 40], [6, 'Bourbon Whiskey', [5], 40], [7, 'Old Barn Bourbon', [5, 6], 45], [8, 'Hilltop Bourbon', [5, 6], 50, 0.03],
    [9, 'Green Chartreuse', [], 55], [10, 'Pine Genepy Liqueur', [9], 40], [11, 'Lemon juice', [], 0], [12, 'Egg', [], 0], [13, 'Aromatic Bitters', [], 44],
    [14, 'Gin', [], 40], [15, 'Coast Gin', [14], 42, 0.05], [16, 'Coffee beans', [], 0], [17, 'Crushed ice', [], 0], [18, 'Champagne', [], 12], [19, 'Lemon peel', [], 0],
  ];
  const names = new Map(TREE.map(([id, name]) => [id, name]));
  const ingredients: BaIngredient[] = TREE.map(([id, name, up, abv, price]) => ({
    id, name, up, abv, in_stock: true, kind: kindOf(name, up.map(a => names.get(a)!), abv), general: false, image: null, price: price ?? null,
  }));
  const paid = (ingredient_id: number | null, price_cents: number | null, size_ml = 750) => ({ ingredient_id, price_cents, size_ml });
  const line = (id: number, amount: number, units = 'ml', extra: object = {}) => ({ ingredient: { id, name: names.get(id) ?? 'Mystery' }, amount, units, ...extra });
  const cost = (lines: object[], bottles: ReturnType<typeof paid>[] = [], swap: any = null) => {
    const r = pourCoster(ingredients, bottles)({ ingredients: lines }, swap);
    return { cost: Math.round(r.cost * 100) / 100, bottles: Object.fromEntries(r.bottles) };
  };

  it('takes what was paid for that bottle first, then the price in Bar Assistant, then a guess', () => {
    expect(cost([line(7, 60)], [paid(7, 3000)])).toEqual({ cost: 2.4, bottles: { 'Old Barn Bourbon': 'paid' } });
    expect(cost([line(8, 60)], [paid(8, 3000)])).toEqual({ cost: 2.4, bottles: { 'Hilltop Bourbon': 'paid' } });
    expect(cost([line(8, 60)])).toEqual({ cost: 1.8, bottles: { 'Hilltop Bourbon': 'listed' } });
    expect(cost([line(7, 60)])).toEqual({ cost: 2.56, bottles: { 'Old Barn Bourbon': 'guessed' } });
    // No price, a present, or a bottle that isn't linked says nothing.
    expect(cost([line(7, 60)], [paid(7, null), paid(7, 0), paid(null, 100)]).bottles).toEqual({ 'Old Barn Bourbon': 'guessed' });
  });

  it('counts the cheapest bottle we have for "bourbon", but never a cheaper one for a drink that names its bottle', () => {
    expect(cost([line(6, 60)], [paid(7, 3000), paid(7, 2250), paid(8, 6000)])).toEqual({ cost: 1.8, bottles: { 'Bourbon Whiskey': 'paid' } });
    expect(cost([line(14, 60)])).toEqual({ cost: 3, bottles: { Gin: 'listed' } });
    expect(cost([line(5, 60)], [paid(7, 1500)])).toEqual({ cost: 1.2, bottles: { Whiskey: 'paid' } }); // a bourbon is a whiskey
    expect(cost([line(9, 30)], [paid(10, 750)]).bottles).toEqual({ 'Green Chartreuse': 'guessed' });
  });

  it('never takes a tequila for mezcal, wherever Bar Assistant files it', () => {
    expect(cost([line(2, 60), line(3, 60)], [paid(4, 1500)])).toEqual({ cost: 4.4, bottles: { Mezcal: 'guessed', Tequila: 'paid' } });
  });

  it('reads the units of a recipe, and leaves out what is optional', () => {
    const bottle = [paid(7, 3000)];
    for (const [amount, units] of [[2, 'oz'], [6, 'cl'], [60, 'ml'], [4, 'Tbsp']] as const) expect(cost([line(7, amount, units)], bottle).cost, units).toBe(2.4);
    expect(cost([line(7, 2, 'oz', { optional: true }), line(7, 1, 'rim'), line(7, null as never, 'oz')], bottle)).toEqual({ cost: 0, bottles: {} });
    expect(cost([line(13, 2, 'dashes')])).toEqual({ cost: 0.16, bottles: { 'Aromatic Bitters': 'guessed' } });
    expect(cost([line(12, 1, 'whole'), line(11, 20)])).toEqual({ cost: 0.7, bottles: {} }); // groceries are no bottles
    expect(cost([{ amount: 1, units: 'oz' }])).toEqual({ cost: 0, bottles: {} });
    expect(cost([line(12, 1, 'whole'), line(16, 3, 'whole'), line(19, 1, 'piece')]).cost).toBe(0.6); // a bean is no egg
    expect(cost([line(7, 60), line(17, 2, 'cups')], bottle).cost).toBe(2.4); // ice is free, and doesn't make a punch of it
  });

  it('still counts a bottle whose amount is not a measure', () => {
    for (const [units, costs] of [['part', 1.8], ['float', 0.9], ['to top', 3.6], ['topped', 3.6], ['splash', 0.9]] as const) {
      expect(cost([line(18, 1, units)]), units).toEqual({ cost: costs, bottles: { Champagne: 'guessed' } });
    }
    expect(cost([line(7, 250), line(18, 1, 'bottle')], [paid(7, 3000)]).cost).toBe(6.6); // a punch: 55 for a liter, and a glass is 120 ml
  });

  it('pours the base the guest picked instead', () => {
    const swap = { id: 7, name: 'Old Barn Bourbon', from: 'Gin' };
    expect(cost([line(14, 60), line(11, 20)], [paid(7, 3000)], swap)).toEqual({ cost: 2.7, bottles: { 'Old Barn Bourbon': 'paid' } });
  });

  it('counts one glass of a punch bowl', () => {
    const bowl = cost([line(7, 750), line(11, 250)], [paid(7, 3000)]);
    expect(bowl.cost).toBe(4.05); // 33.75 for a liter, and a glass is 120 ml
  });

  it('asks five times the pour in whole dollars, and never less than the lowest price', () => {
    expect([0, 0.4, 2.4, 3.07, 5.33].map(barPrice)).toEqual([LOWEST_PRICE, LOWEST_PRICE, 12, 15, 27]);
  });
});

describe('the receipts', () => {
  useNight();
  let prices: object[] | undefined; // what Bar Assistant has for the rye
  let recipe: any;
  let baDown: boolean;
  beforeEach(() => {
    prices = undefined;
    recipe = SPEC_COCKTAIL;
    baDown = false;
    const before = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://ba.test') && baDown) return new Response('bad gateway', { status: 502 });
      if (url.startsWith('https://ba.test/api/cocktails?')) return Response.json({ data: [recipe], meta: { last_page: 1 } });
      if (!url.startsWith('https://ba.test/api/ingredients?')) return before(input, init);
      const asked = new URL(url).searchParams.get('include')!.split(',');
      return Response.json({ data: [
        { id: 7, name: 'Rye', strength: 45, in_bar_shelf: true, materialized_path: null, ...(asked.includes('prices') ? { prices } : {}) },
        { id: 8, name: 'Green Chartreuse', strength: 55, in_bar_shelf: true, materialized_path: null },
      ], meta: { last_page: 1 } });
    });
  });

  const bottle = (ingredient_id: number, price_cents: number) => raw().prepare(
    `INSERT INTO bottles (id, brand, name, kind, size_ml, spares, listed, ingredient_id, price_cents, created_at, updated_at)
     VALUES (?, 'Test', ?, 'rye', 750, 0, 1, ?, ?, '2026-01-01', '2026-01-01')`).run(crypto.randomUUID(), `Bottle ${price_cents}`, ingredient_id, price_cents);
  const serveAll = async (g: Guest, items: unknown[]) => {
    const r = await order(g, items);
    expect(r.status).toBe(201);
    for (const i of r.body.round.items) await setStatus(await setStatus(await setStatus(i, 'making'), 'ready'), 'completed');
    return r.body.round.items as any[];
  };
  const mine = async (g: Guest) => (await json('GET', '/tabs/me/receipt', undefined, { token: g.token, tab: g.key })).body;
  const tonight = async () => (await json('GET', '/bar')).body.night_id as string;
  const party = async (token = night.owner, id?: string) => json('GET', `/stats/nights/${id ?? await tonight()}/receipt`, undefined, { token });

  it("adds everybody's receipts up to the party's", async () => {
    bottle(7, 3000); // 23 ml is 0.92, and the Chartreuse a guess
    const ana = await guest('Ana');
    const ben = await guest('Ben');
    await serveAll(ana, [menuItem, { ...menuItem, for_name: 'Cy' }]);
    await serveAll(ben, [menuItem]);
    const [custom] = await serveAll(ben, [customItem]);
    await order(ben, [menuItem]); // still on its way: on nobody's receipt

    const r = await party();
    expect(r.status).toBe(200);
    const [drink, special] = r.body.lines;
    expect(drink).toEqual({ name: 'Final Ward', qty: 3, price: 15, cost: 9.02 });
    expect(special).toEqual({ name: "Custom request + bartender's ego surcharge", qty: 1, price: 18, cost: null });
    expect(r.body).toMatchObject({
      night: { closed_at: null }, subtotal: 63, tax: 0, tip: -63, total: 0,
      tabs: [{ name: 'Ana', qty: 2, total: 30 }, { name: 'Ben', qty: 2, total: 33 }],
      cost: { total: 9.02, unknown: 1, paid: ['Rye'], listed: [], guessed: ['Green Chartreuse'] },
    });
    expect(r.body.footer[1]).toBe('4 drinks enjoyed by 2 guests');
    expect((await mine(ana)).subtotal + (await mine(ben)).subtotal).toBe(r.body.subtotal);

    // Once the bartender says what the custom was, its pour counts too. Its price stays.
    raw().prepare("UPDATE items SET made_slug = 'final-ward-1', made_name = 'Final Ward' WHERE id = ?").run(custom.id);
    const named = (await party()).body;
    expect(named.lines[1]).toEqual({ name: "Final Ward + bartender's ego surcharge", qty: 1, price: 18, cost: 3.01 });
    expect(named.cost).toMatchObject({ total: 12.02, unknown: 0 });

    // The same name on a custom nobody has a recipe for: one line, and no cost that would only be half of it.
    const [other] = await serveAll(ana, [customItem]);
    raw().prepare("UPDATE items SET made_name = 'Final Ward' WHERE id = ?").run(other.id);
    const both = (await party()).body;
    expect(both.lines[1]).toEqual({ name: "Final Ward + bartender's ego surcharge", qty: 2, price: 18, cost: null });
    expect(both.cost).toMatchObject({ total: 12.02, unknown: 1 });
  });

  it('takes the tabs somebody opened on a kiosk for one guest, and two phones for two', async () => {
    const served = async (name: string, items: unknown[], kiosk = 0) => {
      const g = await guest(name);
      raw().prepare('UPDATE tabs SET kiosk = ? WHERE id = ?').run(kiosk, g.id);
      await serveAll(g, items);
      return g.code;
    };
    await served('Dee', [menuItem], 1);
    await served('dee', [menuItem, menuItem], 1);
    const one = await served('Sam', [menuItem, menuItem]);
    const two = await served('Sam', [menuItem]);
    const r = (await party()).body;
    expect(r.tabs).toEqual([{ name: 'Dee', qty: 3, total: 45 }, { name: `Sam #${one}`, qty: 2, total: 30 }, { name: `Sam #${two}`, qty: 1, total: 15 }]);
    expect(r.footer[1]).toBe('6 drinks enjoyed by 3 guests');
  });

  it('follows a price saved in Bar Assistant, whatever size it is for, and a bottle of ours before that', async () => {
    const g = await guest();
    await serveAll(g, [menuItem]);
    const usd = (price: number, amount: number, units: string, currency = 'USD') => ({ price: { price, currency }, amount, units });
    prices = [usd(1, 750, 'ml', 'EUR'), usd(120, 1, 'l'), usd(90, 75, 'cl'), usd(5, 0, 'ml'), { price: null }];
    const r = (await party()).body;
    expect(r.cost).toMatchObject({ total: 4.85, listed: ['Rye'], guessed: ['Green Chartreuse'] });
    expect(r.subtotal).toBe(24);
    expect((await mine(g)).subtotal).toBe(24);
    bottle(7, 1500);
    expect((await party()).body).toMatchObject({ subtotal: 13, cost: { total: 2.55, paid: ['Rye'], listed: [] } });
  });

  it('keeps what anything cost away from everybody but the owner', async () => {
    bottle(7, 3000);
    prices = [{ price: { price: 30, currency: 'USD' }, amount: 750, units: 'ml' }];
    const g = await guest();
    await serveAll(g, [menuItem]);
    expect((await party()).status).toBe(200);
    expect(Object.keys(await mine(g)).sort()).toEqual(['footer', 'lines', 'night', 'subtotal', 'tab', 'tax', 'tax_label', 'tip', 'tip_label', 'total']);
    expect(Object.keys((await mine(g)).lines[0]).sort()).toEqual(['for_name', 'name', 'price', 'qty']);
    for (const path of ['/shelf', '/stock', '/menu']) expect(JSON.stringify((await json('GET', path, undefined, { token: night.staff })).body), path).not.toMatch(/price_cents|"cost"|"price":0\.0/);
    expect((await party(g.token)).status).toBe(403);
    expect((await party(night.staff)).status).toBe(403);
    expect((await json('GET', `/stats/nights/${await tonight()}/receipt`)).status).toBe(401);
  });

  it('still works for a night with nothing served, and knows a night that is not there', async () => {
    const r = await party();
    expect(r.body).toMatchObject({ lines: [], tabs: [], subtotal: 0, tip: 0, cost: { total: 0, unknown: 0, paid: [], listed: [], guessed: [] } });
    expect((await party(night.owner, 'NOPE')).status).toBe(404);
  });

  it('has a price for everything when Bar Assistant is down or the recipe is gone', async () => {
    const g = await guest();
    await serveAll(g, [menuItem]);
    recipe = { ...SPEC_COCKTAIL, slug: 'another-1' };
    const made_up = fakePrice('Final Ward');
    expect((await party()).body).toMatchObject({ lines: [{ qty: 1, price: made_up, cost: null }], cost: { total: 0, unknown: 1 } });
    night.env.CACHE = { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ keys: [], list_complete: true }) } as unknown as KVNamespace;
    baDown = true;
    expect((await party()).body.subtotal).toBe(made_up);
    expect((await mine(g)).subtotal).toBe(made_up);
  });
});
