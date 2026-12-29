import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { guessKind, guessSection } from '../src/shopping';
import { makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
let env: Env;
let owner: string;
let ops = 0;

const sql = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
async function api(method: string, path: string, body?: unknown, token: string | null = owner) {
  const r = await app.request(`/api/v2${path}`, {
    method, headers: { Origin: 'https://streeter.cc', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text) as any, text, headers: r.headers };
}
const login = async (password: string) => (await api('POST', '/login', { password }, null)).body.token as string;

async function make(extra: Record<string, unknown> = {}) {
  const r = await api('POST', '/bottles', { brand: 'Campari', name: 'Campari', kind: 'amaro', size_ml: 750, level: 4, target: 1, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body.bottle.id as string;
}
const bottle = (id: string) => sql().prepare('SELECT * FROM bottles WHERE id = ?').get(id) as any;
const level = (id: string, n: number) => api('POST', `/bottles/${id}/level`, { level: n });
const list = async () => (await api('GET', '/shopping')).body;
const add = (body: object) => api('POST', '/shopping', body);
const buy = (line: string, extra: object = {}) => api('POST', '/shopping/bought', { op: `test-op-${++ops}`, line, ...extra });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  env = makeEnv();
  // Bar Assistant is down for this whole file: the shopping list must never need it.
  vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
  owner = await login('own');
  return () => { vi.useRealTimers(); vi.unstubAllGlobals(); };
});

describe('who may use it', () => {
  it('is for the owner only, and the shelf page says nothing about targets', async () => {
    const id = await make({ target: 3 });
    const line = (await add({ label: 'Limes' })).body.line;
    const calls: [string, string, unknown?][] = [
      ['GET', '/shopping'], ['POST', '/shopping', { label: 'x' }], ['PATCH', `/shopping/${line}`, { qty: 2 }], ['DELETE', `/shopping/${line}`],
      ['POST', '/shopping/targets', { ids: [id], target: 9 }], ['POST', '/shopping/bought', { op: 'abcdefgh', line }], ['DELETE', '/shopping/bought/abcdefgh'],
    ];
    for (const password of [null, 'cus', 'frd', 'stf']) {
      const token = password && await login(password);
      for (const [m, p, body] of calls) {
        const r = await api(m, p, body, token);
        expect(r.status, `${m} ${p} as ${password}`).toBe(password ? 403 : 401);
        expect(r.text).not.toMatch(/campari|limes/i);
      }
    }
    expect((await api('GET', '/shopping')).headers.get('Cache-Control')).toBe('no-store');
    expect(bottle(id).target).toBe(3);
    const shelf = await api('GET', '/shelf', undefined, await login('cus'));
    expect(Object.keys(shelf.body.bottles[0]).sort()).toEqual(['abv', 'brand', 'kind', 'name', 'photo', 'style']);
  });
});

describe('low bottles', () => {
  it('lists a bottle once when it drops below target, and buying it clears the line', async () => {
    const id = await make();
    expect((await list()).lines).toEqual([]);
    await level(id, 2);
    expect((await list()).lines).toEqual([]);
    for (const n of [1, 0, 1, 0]) await level(id, n);
    const { lines } = await list();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ id: `b-${id}`, label: 'Campari', section: 'liqueurs', qty: 1, need: 1, have: 0, target: 1 });
    const after = (await buy(`b-${id}`)).body;
    expect(after.lines).toEqual([]);
    expect(after.bought).toMatchObject([{ bottle_id: id, label: 'Campari', qty: 1, new_bottle: false }]);
    expect(bottle(id)).toMatchObject({ level_ml: 750, spares: 0 }); // the shelf was empty, so it is the open one now
  });

  it('counts spares and uncounted bottles, rounds odd sizes right, and ignores bottles without a target', async () => {
    const uncounted = await make({ brand: 'A', level: null, target: 1 });
    const three = await make({ brand: 'B', target: 3, spares: 1 });
    await make({ brand: 'C', target: null, level: 0 });
    for (const size_ml of [375, 750, 1000, 1750]) await level(await make({ brand: `Q${size_ml}`, size_ml }), 1);
    const { lines } = await list();
    expect(lines.map((l: any) => [l.label, l.qty])).toEqual([['B Campari', 1], ['Q1000 Campari', 1], ['Q1750 Campari', 1], ['Q375 Campari', 1], ['Q750 Campari', 1]]);
    await buy(`b-${three}`);
    expect(bottle(three)).toMatchObject({ level_ml: 750, spares: 2 });
    await api('POST', '/shopping/targets', { ids: [uncounted], target: 2 });
    await buy(`b-${uncounted}`);
    expect(bottle(uncounted)).toMatchObject({ level_ml: null, spares: 1 });
  });

  it('keeps the rest of the line when only some were bought', async () => {
    const id = await make({ target: 3, level: 0 });
    expect((await list()).lines[0].qty).toBe(3);
    expect((await buy(`b-${id}`, { qty: 2 })).body.lines).toMatchObject([{ qty: 1, have: 2 }]);
    expect(bottle(id)).toMatchObject({ level_ml: 750, spares: 1 });
  });

  it('leaves a waved off bottle alone for a week, or until it is bought', async () => {
    const id = await make({ level: 0 });
    expect((await api('DELETE', `/shopping/b-${id}`)).body.lines).toEqual([]);
    vi.setSystemTime(Date.now() + 6 * 24 * 3600_000);
    owner = await login('own');
    expect((await list()).lines).toEqual([]);
    vi.setSystemTime(Date.now() + 2 * 24 * 3600_000);
    owner = await login('own');
    expect((await list()).lines).toHaveLength(1);
    await api('DELETE', `/shopping/b-${id}`);
    // Asking for it by name puts it back.
    expect((await add({ label: 'campari' })).body).toMatchObject({ already: false, line: `b-${id}`, lines: [{ need: 1 }] });
  });

  it('keeps a note on a low bottle, and stores no amount it would ask for anyway', async () => {
    const id = await make({ level: 0, target: 2 });
    await api('PATCH', `/shopping/b-${id}`, { note: 'Costco has the big one', qty: 2 });
    expect((await list()).lines).toMatchObject([{ note: 'Costco has the big one', qty: 2 }]);
    await api('POST', '/shopping/targets', { ids: [id], target: null });
    expect((await list()).lines).toEqual([]);
    await api('POST', '/shopping/targets', { ids: [id], target: 1 });
    expect((await api('PATCH', `/shopping/b-${id}`, { qty: 4 })).body.lines[0].qty).toBe(4);
  });

  it('sets targets without disturbing an open edit form, and refuses bad ones', async () => {
    const [a, b] = [await make({ target: null }), await make({ brand: 'B', target: null, level: 0 })];
    const r = await api('POST', '/shopping/targets', { ids: [a, b, 'nope'], target: 1 });
    expect(r.body.lines).toHaveLength(1);
    expect(r.body.bottles.map((x: any) => x.target)).toEqual([1, 1]);
    expect((await api('PATCH', `/bottles/${a}`, { version: 1, target: 2 })).body.bottle.target).toBe(2);
    for (const body of [{ ids: [a], target: 25 }, { ids: [a], target: -1 }, { ids: [a], target: 1.5 }, { ids: [a] }, { ids: [], target: 1 }, { ids: 'a', target: 1 }, null]) {
      expect((await api('POST', '/shopping/targets', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await api('PATCH', `/bottles/${a}`, { version: 2, target: 25 })).status).toBe(400);
  });
});

describe('things added by hand', () => {
  it('sorts them into sections, once each', async () => {
    await add({ label: ' Limes ', qty: 12, note: 'for\nSaturday' });
    await add({ label: 'Suze' , section: 'liqueurs' });
    const again = await add({ label: 'LIMES!' });
    expect(again.status).toBe(200);
    expect(again.body.already).toBe(true);
    expect(again.body.lines).toMatchObject([{ label: 'Suze', section: 'liqueurs' }, { label: 'Limes', qty: 12, note: 'for Saturday', section: 'fresh', bottle_id: null }]);
    for (const bad of [{}, { label: '  ' }, { label: 'x', qty: 0 }, { label: 'x', qty: 25 }, { label: 'x', section: 'nope' }, { label: 'x', ingredient_id: 'y' }]) expect((await add(bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it('guesses sections and kinds', () => {
    const s = Object.fromEntries(['Rittenhouse Rye', 'Orange Bitters', 'Sweet Vermouth', 'Campari', 'Lime juice', 'Ginger beer', 'Fresh ginger', 'Cream of coconut', 'Heavy cream', 'Mint', 'Tonic'].map(l => [l, guessSection(l)]));
    expect(s).toEqual({ 'Rittenhouse Rye': 'spirits', 'Orange Bitters': 'bitters', 'Sweet Vermouth': 'wine', Campari: 'liqueurs', 'Lime juice': 'fresh', 'Ginger beer': 'mixers', 'Fresh ginger': 'fresh', 'Cream of coconut': 'mixers', 'Heavy cream': 'fresh', Mint: 'fresh', Tonic: 'mixers' });
    expect([guessKind('Rye Whiskey', 'spirits'), guessKind('Smith & Cross', 'spirits'), guessKind('Rhum Agricole', 'spirits'), guessKind('Sweet Vermouth', 'wine'), guessKind('Prosecco', 'wine'), guessKind('Amaro Nonino', 'liqueurs')])
      .toEqual(['rye', 'other', 'rum', 'fortified', 'other', 'amaro']);
  });

  it('clears groceries without touching the shelf', async () => {
    const { line } = (await add({ label: 'Limes', qty: 6 })).body;
    expect((await buy(line, { qty: 2 })).body.lines).toMatchObject([{ qty: 4 }]);
    expect((await buy(line)).body.lines).toEqual([]);
    expect((await list()).bottles).toEqual([]);
  });

  it('turns a bought bottle into a full one on the shelf, off the public page until it is filled in', async () => {
    vi.setSystemTime(new Date('2027-01-01T01:00:00Z')); // 8 pm on New Year's Eve at the bar
    owner = await login('own');
    const { line } = (await add({ label: 'Sweet Vermouth', ingredient_id: 12, note: '+2 drinks', qty: 2 })).body;
    const r = (await buy(line)).body;
    expect(r.lines).toEqual([]);
    expect(r.bought).toMatchObject([{ label: 'Sweet Vermouth', qty: 2, new_bottle: true }]);
    expect(bottle(r.bought[0].bottle_id)).toMatchObject({
      brand: 'Sweet Vermouth', name: 'Sweet Vermouth', kind: 'fortified', size_ml: 750, level_ml: 750, spares: 1, listed: 0, ingredient_id: 12, ingredient_name: 'Sweet Vermouth',
      bought_on: '2026-12-31',
    });
    expect((await api('GET', '/shelf', undefined, await login('cus'))).body.bottles).toEqual([]);
    expect((await api('GET', '/bottles')).body.bottles).toHaveLength(1);
  });

  it('uses the bottle we already have a record of, by name or by its only ingredient match', async () => {
    const id = await make({ brand: 'Rittenhouse', name: 'Straight Rye', kind: 'rye', target: null });
    sql().prepare('UPDATE bottles SET ingredient_id = 7 WHERE id = ?').run(id);
    expect((await add({ label: 'rittenhouse straight rye' })).body.lines).toMatchObject([{ id: `b-${id}`, need: 0, qty: 1 }]);
    expect((await add({ label: 'Rye whiskey', ingredient_id: 7 })).body).toMatchObject({ already: true, lines: [{ id: `b-${id}` }] });
    expect((await api('DELETE', `/shopping/b-${id}`)).body.lines).toEqual([]);
    await make({ brand: 'Old Overholt', name: 'Rye', kind: 'rye', target: null });
    sql().exec('UPDATE bottles SET ingredient_id = 7');
    expect((await add({ label: 'Rye whiskey', ingredient_id: 7 })).body.lines).toMatchObject([{ bottle_id: null, label: 'Rye whiskey' }]);
  });

  it('edits a line, but not into one that is already there', async () => {
    await add({ label: 'Limes' });
    const { line } = (await add({ label: 'Lemons' })).body;
    expect((await api('PATCH', `/shopping/${line}`, { label: 'limes' })).body.code).toBe('already');
    const r = await api('PATCH', `/shopping/${line}`, { label: 'Straws', section: 'other', qty: 3, note: 'paper' });
    expect(r.body.lines.at(-1)).toMatchObject({ label: 'Straws', section: 'other', qty: 3, note: 'paper' });
    expect((await api('PATCH', `/shopping/${line}`, { note: '' })).body.lines.at(-1)).toMatchObject({ label: 'Straws', qty: 3, note: null });
    for (const bad of [{ qty: 0 }, { section: 'x' }, { label: ' ' }]) expect((await api('PATCH', `/shopping/${line}`, bad)).status).toBe(400);
    expect((await api('PATCH', '/shopping/i-NOPE', { qty: 1 })).body.code).toBe('gone');
  });

  it('stops at 200 lines', async () => {
    const at = new Date().toISOString();
    for (let i = 0; i < 200; i++) sql().prepare("INSERT INTO shopping_items (id, label, key, qty, created_at) VALUES (?, ?, ?, 1, ?)").run(`${i}`, `n${i}`, `n${i}`, at);
    expect((await add({ label: 'one more' })).body.code).toBe('too_many');
    expect((await add({ label: 'N5' })).body).toMatchObject({ already: true, line: 'i-5' });
  });
});

describe('buying', () => {
  it('counts one tap once, however often it is sent', async () => {
    const id = await make({ level: 0, target: 2 });
    const body = { op: 'same-tap-1', line: `b-${id}`, qty: 1 };
    const both = await Promise.all([api('POST', '/shopping/bought', body), api('POST', '/shopping/bought', body)]);
    expect(both.map(r => r.status)).toEqual([200, 200]);
    await api('POST', '/shopping/bought', body);
    expect(bottle(id)).toMatchObject({ level_ml: 750, spares: 0 });
    const { line } = (await add({ label: 'Suze', section: 'liqueurs' })).body;
    const suze = { op: 'same-tap-2', line };
    await Promise.all([api('POST', '/shopping/bought', suze), api('POST', '/shopping/bought', suze)]);
    expect((await list()).bottles.filter((b: any) => b.label === 'Suze')).toHaveLength(1);
    expect((await buy(line)).body.code).toBe('gone');
    for (const bad of [{ line }, { op: 'short', line }, { op: 'long-enough', line, qty: 0 }]) expect((await api('POST', '/shopping/bought', bad)).status).toBe(400);
  });

  it('counts a line once when two phones get it at the same moment', async () => {
    // Runs after the next purchase has looked at the list, and before it writes.
    const meanwhile = (what: () => unknown) => {
      const db = env.DB as any;
      const batch = db.batch;
      db.batch = async (steps: unknown[]) => { db.batch = batch; await what(); return batch(steps); };
    };
    for (const [label, bottles] of [['Suze liqueur', 1], ['Limes', 0]] as const) {
      const { line } = (await add({ label })).body;
      meanwhile(async () => expect((await buy(line)).status).toBe(200));
      expect((await buy(line)).body.code, label).toBe('gone');
      const now = await list();
      expect(now.bought.filter((b: any) => b.label === label), label).toHaveLength(1);
      expect(now.bottles.filter((b: any) => b.label === label), label).toHaveLength(bottles);
    }
    const one = await make({ level: 0 });
    meanwhile(() => buy(`b-${one}`, { qty: 1 }));
    expect((await buy(`b-${one}`, { qty: 1 })).body.code).toBe('gone');
    expect(bottle(one)).toMatchObject({ level_ml: 750, spares: 0 });
    // Each got one of the two that were wanted, and a drink poured meanwhile is no reason to refuse.
    const two = await make({ name: 'Riserva', level: 1, target: 2 });
    meanwhile(() => buy(`b-${two}`, { qty: 1 }));
    expect((await buy(`b-${two}`, { qty: 1 })).status).toBe(200);
    expect(bottle(two).spares).toBe(2);
    const three = await make({ name: 'Third', level: 1 });
    meanwhile(() => sql().prepare('UPDATE bottles SET level_ml = level_ml - 60 WHERE id = ?').run(three));
    expect((await buy(`b-${three}`)).status).toBe(200);
    expect(bottle(three).spares).toBe(1);
  });

  it('undoes a purchase: the shelf and the line are as they were', async () => {
    const id = await make({ level: 0, target: 2 });
    await api('PATCH', `/shopping/b-${id}`, { note: 'big one' });
    const before = await list();
    const { bought } = (await buy(`b-${id}`)).body;
    expect(bottle(id)).toMatchObject({ level_ml: 750, spares: 1 });
    const undo = () => api('DELETE', `/shopping/bought/${bought[0].id}`);
    await Promise.all([undo(), undo()]);
    expect((await undo()).status).toBe(200);
    expect(bottle(id)).toMatchObject({ level_ml: 0, spares: 0 });
    expect(await list()).toEqual(before);
  });

  it('undoes a new bottle, unless the owner already filled it in', async () => {
    const { line } = (await add({ label: 'Suze', section: 'liqueurs', note: 'n' })).body;
    const first = (await buy(line)).body.bought[0];
    const back = (await api('DELETE', `/shopping/bought/${first.id}`)).body;
    expect(back).toMatchObject({ bought: [], bottles: [], lines: [{ id: line, note: 'n' }] });
    const second = (await buy(line)).body.bought[0];
    await api('PATCH', `/bottles/${second.bottle_id}`, { version: 1, brand: 'Pernod' });
    expect((await api('DELETE', `/shopping/bought/${second.id}`)).body.code).toBe('edited');
    expect(bottle(second.bottle_id).brand).toBe('Pernod');
  });

  it('survives the bottle being deleted, and forgets purchases after a day', async () => {
    const id = await make({ level: 0 });
    await api('PATCH', `/shopping/b-${id}`, { note: 'x' });
    const { bought } = (await buy(`b-${id}`)).body;
    await api('DELETE', `/bottles/${id}`);
    expect((await list()).bought).toMatchObject([{ bottle_id: null, label: 'Campari' }]);
    expect((await api('DELETE', `/shopping/bought/${bought[0].id}`)).body).toMatchObject({ lines: [], bought: [] });
    await buy((await add({ label: 'Limes' })).body.line);
    vi.setSystemTime(Date.now() + 25 * 3600_000);
    owner = await login('own');
    expect((await list()).bought).toEqual([]);
  });
});
