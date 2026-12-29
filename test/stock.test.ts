import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { runPosCron } from '../src/cron';
import type { Env } from '../src/env';
import { catchUpStock, planPours, pourMl, syncStock, wantedPour } from '../src/stock';
import { MENU, SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const SLUG = 'final-ward-1';
const RYE = 7, CHARTREUSE = 8, CAMPARI = 9, SCOTCH = 10;

let env: Env;
let down: boolean;
let recipes: Map<string, any>;
let recipeReads: number;
let gate: Promise<void> | null; // holds Bar Assistant's answer to a recipe
let pending: Promise<unknown>[];
let events: any[];
let owner: string, staff: string, guest: string, tabKey: string;

const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
/** One request. Background work is left running unless `wait` is on. */
async function api(method: string, path: string, body?: unknown, token: string | null = staff, wait = true) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', 'X-Tab-Key': tabKey ?? '', 'Idempotency-Key': crypto.randomUUID(), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
  if (wait) await settle();
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) as any };
}
const tick = (ms = 1000) => { vi.setSystemTime(Date.now() + ms); };

let n = 0;
function bottle(ingredient: number | null, level: number | null, extra: { spares?: number; size?: number; id?: string } = {}) {
  const id = extra.id ?? `B${++n}`;
  const at = new Date().toISOString();
  raw().prepare(`INSERT INTO bottles (id, brand, name, kind, size_ml, level_ml, spares, counted_at, ingredient_id, ingredient_name, created_at, updated_at)
    VALUES (?, 'Brand', ?, 'other', ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, id, extra.size ?? 750, level, extra.spares ?? 0, level === null ? null : at, ingredient,
    ingredient === null ? null : { [RYE]: 'Rye', [CHARTREUSE]: 'Green Chartreuse', [CAMPARI]: 'Campari', [SCOTCH]: 'Scotch' }[ingredient] ?? 'Other', at, at);
  tick();
  return id;
}
const row = (id: string) => ({ ...raw().prepare('SELECT level_ml, spares FROM bottles WHERE id = ?').get(id) as any }) as { level_ml: number | null; spares: number };
const level = (id: string) => row(id).level_ml;
const moves = () => raw().prepare('SELECT bottle_id, ml FROM stock_moves ORDER BY bottle_id, item_id').all().map(x => ({ ...x })) as any[];
const itemNow = (id: string) => raw().prepare('SELECT * FROM items WHERE id = ?').get(id) as any;

const menuItem = { type: 'menu', cocktail: SLUG };
const custom = { type: 'custom', custom: { base: 'mezcal', vibes: [], strength: null, avoid: '', description: 'smoky', bartenders_choice: false, no_alcohol: false } };
async function order(...items: unknown[]): Promise<string[]> {
  const r = await api('POST', '/rounds', { items }, guest);
  expect(r.status, r.text).toBe(201);
  tick();
  return r.body.round.items.map((i: any) => i.id);
}
/** Moves a drink along, as the queue screen does: with the version it last saw. */
async function to(id: string, status: string, wait = true) {
  const r = await api('POST', `/items/${id}/status`, { status, version: itemNow(id).version }, staff, wait);
  tick();
  return r;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-27T01:00:00Z'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  events = [];
  pending = [];
  down = false;
  recipeReads = 0;
  gate = null;
  recipes = new Map([[SLUG, SPEC_COCKTAIL]]);
  env = makeEnv({
    QUEUE_HUB: { idFromName: (x: string) => x, get: () => ({ fetch: async (_: string, init?: RequestInit) => { events.push(JSON.parse(String(init?.body))); return Response.json({}); } }) } as unknown as DurableObjectNamespace,
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (down) throw new TypeError('offline');
    const url = new URL(String(input));
    if (url.pathname === '/api/menu') return Response.json(MENU);
    if (url.pathname === '/api/bars/1') return Response.json({ data: { name: 'Streeters' } });
    if (url.pathname === '/api/ingredients') return Response.json({ data: [{ id: RYE, name: 'Rye' }], meta: { last_page: 1 } });
    if (url.pathname === '/api/cocktails') {
      const ids = url.searchParams.get('filter[id]')?.split('|');
      return Response.json({ data: [...recipes.values()].filter(c => !ids || ids.includes(String(c.id))), meta: { last_page: 1 } });
    }
    recipeReads++;
    await gate;
    const c = recipes.get(url.pathname.replace('/api/cocktails/', ''));
    return c ? Response.json({ data: c }) : new Response('{}', { status: 404 });
  });
  tabKey = '';
  const login = async (password: string) => (await api('POST', '/login', { password }, null)).body.token as string;
  [owner, staff, guest] = [await login('own'), await login('stf'), await login('cus')];
  tabKey = (await api('POST', '/tabs', { name: 'Mike' }, guest)).body.tab_key;
  await api('POST', '/bar/open', undefined, owner);
  return () => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); };
});

describe('one pour per drink', () => {
  it('takes the recipe when a drink is Ready, not before, and not again when it is picked up', async () => {
    const [rye, char] = [bottle(RYE, 750), bottle(CHARTREUSE, 300)];
    const [id] = await order(menuItem);
    await to(id!, 'making');
    expect([level(rye), level(char)]).toEqual([750, 300]);
    await to(id!, 'ready');
    expect([level(rye), level(char)]).toEqual([727, 277]);
    await to(id!, 'completed');
    await to(id!, 'ready'); // reopened
    await to(id!, 'completed');
    expect([level(rye), level(char)]).toEqual([727, 277]);
  });

  it('Ready, undo, Ready again leaves exactly one pour gone', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    await to(id!, 'making');
    expect(level(rye)).toBe(750);
    expect(moves()).toEqual([]);
    await to(id!, 'ready');
    expect(level(rye)).toBe(727);
    expect(moves()).toHaveLength(1);
  });

  it('two bartenders tapping Ready at once pour once', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    const answers = await Promise.all([to(id!, 'ready', false), to(id!, 'ready', false), to(id!, 'ready', false)]);
    await settle();
    expect(answers.map(r => r.status).sort()).toEqual([200, 409, 409]);
    expect(level(rye)).toBe(727);
  });

  it('counting the same drink many times at once pours once', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    down = true;
    await to(id!, 'ready');
    down = false;
    expect(level(rye)).toBe(750);
    await Promise.all(Array.from({ length: 8 }, () => syncStock(env, id!)));
    expect(level(rye)).toBe(727);
  });

  it('an undo that overtakes a slow count leaves nothing gone', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    let open = () => {};
    gate = new Promise(done => { open = done; });
    await to(id!, 'ready', false); // counting, but Bar Assistant is taking its time
    await vi.waitFor(() => expect(recipeReads).toBe(1));
    await to(id!, 'making', false);
    open();
    await settle();
    expect(level(rye)).toBe(750);
    expect(itemNow(id!).poured).toBeNull();
    await to(id!, 'ready');
    expect(level(rye)).toBe(727);
  });

  it('keeps the pour when a finished drink is declined, and still pours once if it comes back', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    await to(id!, 'declined');
    expect(level(rye)).toBe(727);
    await to(id!, 'received');
    expect(level(rye)).toBe(750);
    await to(id!, 'ready');
    expect(level(rye)).toBe(727);
  });

  it('counts a round of six tapped ready together', async () => {
    const rye = bottle(RYE, 750);
    const ids = await order(...Array(6).fill(menuItem));
    await Promise.all(ids.map(id => to(id, 'ready', false)));
    await settle();
    expect(level(rye)).toBe(750 - 6 * 23);
    await Promise.all(ids.map(id => to(id, 'making', false)));
    await settle();
    expect(level(rye)).toBe(750);
  });
});

describe('customs and swaps', () => {
  it('counts a custom only once we know which recipe was made', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(custom);
    await to(id!, 'ready');
    expect(level(rye)).toBe(750);
    expect(recipeReads).toBe(0);
    await api('POST', `/items/${id}/made`, { slug: SLUG });
    expect(level(rye)).toBe(727);
    await api('POST', `/items/${id}/made`, { name: 'Something else entirely' });
    expect(level(rye)).toBe(750);
  });

  it('a different recipe replaces the pour instead of adding one', async () => {
    recipes.set('boulevardier-1', { ...SPEC_COCKTAIL, id: 43, slug: 'boulevardier-1', name: 'Boulevardier', ingredients: [{ ingredient: { id: CAMPARI }, amount: 30, units: 'ml' }] });
    const [rye, campari] = [bottle(RYE, 750), bottle(CAMPARI, 500)];
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    await api('POST', `/items/${id}/made`, { slug: 'boulevardier-1' });
    expect([level(rye), level(campari)]).toEqual([750, 470]);
  });
});

describe('spares and empty bottles', () => {
  it('opens the next spare when a bottle runs dry mid-pour, and undo closes it again', async () => {
    const rye = bottle(RYE, 10, { spares: 2 });
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    expect(row(rye)).toEqual({ level_ml: 737, spares: 1 });
    await to(id!, 'making');
    expect(row(rye)).toEqual({ level_ml: 10, spares: 2 });
  });

  it('handles bottles smaller than the pour', async () => {
    const mini = bottle(RYE, 5, { spares: 3, size: 10 });
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    expect(row(mini)).toEqual({ level_ml: 2, spares: 1 }); // 35 - 23 = 12
    await to(id!, 'making');
    expect(row(mini)).toEqual({ level_ml: 5, spares: 3 });
  });

  it('stops at empty and gives back only what it took', async () => {
    const rye = bottle(RYE, 10);
    const [a, b] = await order(menuItem, menuItem);
    expect((await to(a!, 'ready')).status).toBe(200);
    expect(level(rye)).toBe(0);
    expect((await to(b!, 'ready')).status).toBe(200); // never blocks
    expect(level(rye)).toBe(0);
    await to(b!, 'making');
    expect(level(rye)).toBe(0);
    await to(a!, 'making');
    expect(level(rye)).toBe(10);
  });
});

describe('a recount wins', () => {
  it('is not changed by undoing a drink poured before it', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    await api('POST', `/bottles/${rye}/level`, { level: 2 }, owner);
    tick();
    await to(id!, 'making');
    expect(level(rye)).toBe(375);
    await to(id!, 'ready');
    expect(level(rye)).toBe(352);
  });

  it('is not changed by a drink that was poured before it but counted late', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    down = true;
    await to(id!, 'ready');
    down = false;
    await api('POST', `/bottles/${rye}/level`, { level: 2 }, owner);
    tick();
    await runPosCron(env);
    expect(level(rye)).toBe(375);
    expect(itemNow(id!).poured).toBe(SLUG);
  });

  it('correcting the size takes the poured amounts along, saving the form without touching it changes nothing', async () => {
    const rye = bottle(RYE, 1000, { size: 1000 });
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    const shown = async () => (await api('GET', '/bottles', undefined, owner)).body.bottles.find((b: any) => b.id === rye);
    const save = async (extra: object) => {
      const { version, size_ml, spares } = await shown(); // the form always sends the size
      expect((await api('PATCH', `/bottles/${rye}`, { version, size_ml, spares, ...extra }, owner)).status).toBe(200);
    };
    await save({ notes: 'top shelf' });
    expect(await shown()).toMatchObject({ level_ml: 977, pours: 1 });
    await to(id!, 'making');
    expect(row(rye)).toEqual({ level_ml: 1000, spares: 0 });
    await to(id!, 'ready');
    await save({ size_ml: 750 });
    expect(await shown()).toMatchObject({ level_ml: 733, pours: 1 }); // still a guess, so still on the recount list
    tick();
    await to(id!, 'making');
    expect(row(rye)).toEqual({ level_ml: 750, spares: 0 }); // not a spare that never existed
    await to(id!, 'ready');
    expect(row(rye)).toEqual({ level_ml: 727, spares: 0 }); // one drink, one pour
  });

  it('a size typed far too big and then corrected: taking the drinks back fills the bottle, and makes no spare', async () => {
    const rye = bottle(RYE, 20000, { size: 20000 });
    const ids = await order(menuItem, menuItem, menuItem);
    for (const id of ids) await to(id, 'ready');
    const { version } = (await api('GET', '/bottles', undefined, owner)).body.bottles.find((b: any) => b.id === rye);
    expect((await api('PATCH', `/bottles/${rye}`, { version, size_ml: 375 }, owner)).status).toBe(200);
    for (const id of ids) await to(id, 'making');
    expect(row(rye).spares).toBe(0);
    expect(row(rye).level_ml).toBeGreaterThanOrEqual(373); // three pours of less than 1 ml each
  });

  it('"looks right" keeps the estimate and starts the count over; uncounted bottles have nothing to confirm', async () => {
    const [rye, fresh] = [bottle(RYE, 750), bottle(CAMPARI, null)];
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    const pours = async () => (await api('GET', '/bottles', undefined, owner)).body.bottles.find((b: any) => b.id === rye).pours;
    expect(await pours()).toBe(1);
    expect((await api('POST', `/bottles/${rye}/level`, { confirm: true }, owner)).body.bottle).toMatchObject({ level_ml: 727, pours: 0 });
    expect(await api('POST', `/bottles/${fresh}/level`, { confirm: true }, owner)).toMatchObject({ status: 409, body: { code: 'not_counted' } });
    expect((await api('POST', `/bottles/${rye}/level`, { confirm: true }, staff)).status).toBe(403);
  });
});

describe('never in the way', () => {
  it('answers Ready while Bar Assistant is down; the cron counts it later, once', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    down = true;
    expect((await to(id!, 'ready')).status).toBe(200);
    await runPosCron(env);
    expect(level(rye)).toBe(750);
    down = false;
    await runPosCron(env);
    await runPosCron(env);
    expect(level(rye)).toBe(727);
  });

  it('answers Ready and shows the queue even when the stock tables are broken', async () => {
    const [id] = await order(menuItem);
    raw().exec('DROP TABLE stock_moves');
    expect((await to(id!, 'ready')).status).toBe(200);
    const q = await api('GET', '/queue?v=2');
    expect(q.status).toBe(200);
    expect(q.body).toMatchObject({ low: [], open: [{ items: [{ status: 'ready' }] }] });
  });

  it('counts drinks that closing the bar completed', async () => {
    const rye = bottle(RYE, 750);
    await order(menuItem, menuItem);
    await api('POST', '/bar/close', { open_items: 'complete' });
    await runPosCron(env);
    expect(level(rye)).toBe(750 - 2 * 23);
  });

  it('leaves drinks from before the last day alone', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    down = true;
    await to(id!, 'ready');
    down = false;
    tick(25 * 3600_000);
    await runPosCron(env);
    expect(level(rye)).toBe(750);
  });

  it('a recipe deleted from Bar Assistant counts as nothing and is not asked for again', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    recipes.clear();
    await to(id!, 'ready');
    await runPosCron(env);
    expect(level(rye)).toBe(750);
    expect(recipeReads).toBe(1);
  });
});

describe('catching up', () => {
  const cron = async (times = 3) => { for (let k = 0; k < times; k++) await runPosCron(env); };

  it('counts what was really made when the first recount failed', async () => {
    recipes.set('boulevardier-1', { ...SPEC_COCKTAIL, id: 43, slug: 'boulevardier-1', name: 'Boulevardier', ingredients: [{ ingredient: { id: CAMPARI }, amount: 30, units: 'ml' }] });
    const [rye, campari] = [bottle(RYE, 750), bottle(CAMPARI, 500)];
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    // The route's own lookup works, then the homelab drops out before the bottles are counted.
    const online = globalThis.fetch;
    let gone = true;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (gone && String(input).endsWith('/cocktails/boulevardier-1')) throw new TypeError('offline');
      return online(input, init);
    });
    expect((await api('POST', `/items/${id}/made`, { slug: 'boulevardier-1' })).status).toBe(200);
    expect([level(rye), level(campari)]).toEqual([727, 500]);
    gone = false;
    await cron();
    expect([level(rye), level(campari)]).toEqual([750, 470]);
  });

  it('counts a drink that was made while the homelab was down and then declined, once', async () => {
    const rye = bottle(RYE, 750);
    const [id] = await order(menuItem);
    down = true;
    await to(id!, 'ready');
    await to(id!, 'declined');
    down = false;
    await cron();
    expect(level(rye)).toBe(727);
    await to(id!, 'received'); // reopened: not made after all
    expect(level(rye)).toBe(750);
  });

  it('never counts a drink that was declined before it was made, or after Ready was taken back', async () => {
    const rye = bottle(RYE, 750);
    const [a, b] = await order(menuItem, menuItem);
    await to(a!, 'making');
    await to(a!, 'declined');
    down = true;
    await to(b!, 'ready');
    await to(b!, 'making');
    await to(b!, 'declined');
    down = false;
    await cron();
    expect(level(rye)).toBe(750);
  });

  // Three drinks that are looked at on every run and never settle would keep all others from being counted.
  it('looks at exactly the drinks that need it, and never again once they are settled', async () => {
    const [id] = await order(menuItem);
    const set = raw().prepare('UPDATE items SET status = ?, cocktail_slug = ?, made_slug = ?, made_name = ?, ready_at = ?, poured = ? WHERE id = ?');
    let looked = 0;
    for (const status of ['received', 'making', 'needs_reply', 'ready', 'completed', 'declined', 'cancelled']) {
      for (const slug of [SLUG, null]) for (const made of ['deleted-9', '', null]) for (const name of ['Something else', '', null]) {
        for (const ready of [new Date().toISOString(), null]) for (const poured of [SLUG, 'deleted-9', '', null]) {
          set.run(status, slug, made, name, ready, poured, id!);
          const what = JSON.stringify([status, slug, made, name, ready, poured]);
          const want = wantedPour(itemNow(id!));
          expect(await catchUpStock(env), what).toBe(want === undefined || want === poured ? 0 : 1);
          if (want !== undefined) expect(itemNow(id!).poured, what).toBe(want);
          else expect(itemNow(id!).poured, what).toBe(poured);
          expect(await catchUpStock(env), `${what} again`).toBe(0);
          looked++;
        }
      }
    }
    expect(looked).toBe(7 * 2 * 3 * 3 * 2 * 4);
  });
});

describe('running low', () => {
  const low = async () => (await api('GET', '/queue?v=2')).body.low;

  it('names what is down to its last pour, over all bottles of it, and only what was poured tonight', async () => {
    const rye = bottle(RYE, 80);
    bottle(CHARTREUSE, 750);
    bottle(CAMPARI, 0); // empty for weeks: not news
    const [a, b, c, d] = await order(menuItem, menuItem, menuItem, menuItem);
    await to(a!, 'ready');
    expect(await low()).toEqual([{ name: 'Rye', empty: false }]); // 57 left
    expect(events.at(-1)).toMatchObject({ type: 'stock.updated', low: [{ name: 'Rye', empty: false }] });
    await to(b!, 'ready');
    await to(c!, 'ready');
    await to(d!, 'ready');
    expect(await low()).toEqual([{ name: 'Rye', empty: true }]);
    const second = bottle(RYE, 700);
    expect(await low()).toEqual([]);
    raw().prepare('UPDATE bottles SET level_ml = NULL, counted_at = NULL WHERE id = ?').run(second);
    expect(await low()).toEqual([]); // one nobody counted could be full
    raw().prepare('DELETE FROM bottles WHERE id = ?').run(second);
    await api('POST', `/bottles/${rye}/level`, { level: 4 }, owner);
    expect(await low()).toEqual([]);
  });

  it('still warns after the tab that drank it is deleted, but not on the next night', async () => {
    bottle(RYE, 40);
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    const warning = [{ name: 'Rye', empty: false }];
    expect(await low()).toEqual(warning);
    expect((await api('DELETE', `/tabs/${itemNow(id!).tab_id}`, undefined, owner)).status).toBe(200);
    expect(await low()).toEqual(warning);
    await api('POST', '/bar/close', { open_items: 'complete' });
    tick();
    await api('POST', '/bar/open');
    expect(await low()).toEqual([]);
  });

  it('leaves a drink finished at closing time, and counted after the next night opened, out of that night', async () => {
    const rye = bottle(RYE, 40);
    await order(menuItem);
    await api('POST', '/bar/close', { open_items: 'complete' });
    tick();
    await api('POST', '/bar/open');
    await runPosCron(env);
    expect(level(rye)).toBe(17);
    expect(await low()).toEqual([]);
  });

  it('never reaches a guest or the public', async () => {
    bottle(RYE, 30);
    const [id] = await order(menuItem);
    await to(id!, 'ready');
    expect(await low()).toHaveLength(1);
    for (const [path, token] of [['/rounds/mine', guest], ['/bar', null], ['/menu', guest], ['/shelf', guest], ['/tabs/me/receipt', guest]] as const) {
      const r = await api('GET', path, undefined, token);
      expect(r.status, path).toBe(200);
      expect(r.text, path).not.toMatch(/"low"|poured|pours|level_ml|stock_moves/);
    }
    expect((await api('GET', '/queue?v=2', undefined, guest)).status).toBe(403);
    for (const e of events.filter(x => x.type !== 'stock.updated')) expect(JSON.stringify(e)).not.toMatch(/"low"|poured|level_ml/);
  });
});

describe('which bottle', () => {
  const b = (id: string, ingredient_id: number, level_ml: number | null, spares = 0) => ({ id, ingredient_id, level_ml, spares, size_ml: 750 });
  const line = (id: number, extra: object = {}) => ({ ingredient: { id }, amount: 45, units: 'ml', ...extra });
  const plan = (lines: object[], bottles: ReturnType<typeof b>[]) => planPours({ ingredients: lines }, bottles);

  it('prefers the ingredient itself, then a substitute, then something more specific', () => {
    const subs = { substitutes: [{ ingredient: { id: 2 }, amount: 60, units: 'ml' }], variants_in_shelf: [{ id: 3 }] };
    const all = [b('variant', 3, 500), b('sub', 2, 500), b('exact', 1, 500)];
    expect(plan([line(1, subs)], all)).toEqual([{ bottle_id: 'exact', ml: 45 }]);
    expect(plan([line(1, subs)], all.slice(0, 2))).toEqual([{ bottle_id: 'sub', ml: 60 }]);
    expect(plan([line(1, subs)], all.slice(0, 1))).toEqual([{ bottle_id: 'variant', ml: 45 }]);
    expect(plan([line(1, { ...subs, is_specified: true })], all.slice(0, 1))).toEqual([]);
  });

  it('pours from the open bottle, but not from one that no longer covers it', () => {
    expect(plan([line(1)], [b('full', 1, 750), b('open', 1, 200)])).toEqual([{ bottle_id: 'open', ml: 45 }]);
    expect(plan([line(1)], [b('full', 1, 750), b('dregs', 1, 20)])).toEqual([{ bottle_id: 'full', ml: 45 }]);
    expect(plan([line(1)], [b('dregs', 1, 20), b('uncounted', 1, null), b('empty', 1, 0)])).toEqual([{ bottle_id: 'dregs', ml: 45 }]);
  });

  it('adds up two lines of one bottle; skips optional lines, dashes, garnishes and unknown ingredients', () => {
    expect(plan([line(1), line(1, { amount: 15 }), line(1, { optional: true }), line(1, { amount: 2, units: 'dashes' }), line(1, { amount: 1, units: 'twist' }), line(99)], [b('x', 1, 500)]))
      .toEqual([{ bottle_id: 'x', ml: 60 }]);
    expect(planPours(null, [])).toEqual([]);
  });

  it('reads the units Bar Assistant uses', () => {
    expect([pourMl(22.5, 'ml'), pourMl(0.75, 'oz'), pourMl(2, 'OZ.'), pourMl(3, 'cl'), pourMl(1, 'barspoons'), pourMl(2, 'tbsp')]).toEqual([23, 23, 60, 30, 5, 30]);
    for (const [a, u] of [[2, 'dashes'], [3, 'drops'], [6, 'leaves'], [1, 'topup'], [null, 'ml'], [-5, 'ml'], [NaN, 'ml'], ['45', 'ml'], [45, null]]) expect(pourMl(a, u)).toBe(0);
  });
});

it('never loses or invents a drop over a messy night', async () => {
  // Same seed every run: random taps on 8 drinks and two rye bottles with spares.
  let seed = 42;
  const rnd = (k: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return (seed >> 12) % k; };
  const [x, y] = [bottle(RYE, 100, { spares: 1, size: 200 }), bottle(RYE, 60, { size: 200 })];
  const total = () => [x, y].reduce((sum, id) => sum + row(id).level_ml! + row(id).spares * 200, 0);
  const start = total();
  const ids = [...await order(...Array(4).fill(menuItem)), ...await order(...Array(4).fill(menuItem))];
  for (let k = 0; k < 250; k++) {
    const status = ['making', 'ready', 'ready', 'completed', 'received', 'declined'][rnd(6)]!;
    await to(ids[rnd(8)]!, status, rnd(3) === 0);
    if (rnd(25) === 0) { down = !down; }
  }
  down = false;
  await settle();
  for (let k = 0; k < 6; k++) await runPosCron(env);
  const poured = moves().reduce((sum, m) => sum + m.ml, 0);
  expect(start - total()).toBe(poured);
  expect(poured).toBeGreaterThan(0);
  expect(ids.filter(id => itemNow(id).version > 5).length).toBeGreaterThan(5); // it really was messy
  for (const id of ids) {
    const i = itemNow(id);
    const mine = raw().prepare('SELECT COUNT(*) AS n FROM stock_moves WHERE item_id = ?').get(id) as any;
    if (i.status === 'making' || i.status === 'received') expect(mine.n).toBe(0);
    if (i.status === 'ready' || i.status === 'completed') expect(mine.n).toBe(1);
  }
});
