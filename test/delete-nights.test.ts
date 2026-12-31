// Deleting past nights from the owner's stats: everything of that night goes, nothing else does, and never a night that is open.
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { deleteNights } from '../src/nights';
import { guestVotes } from '../src/ratings';
import { tabServed } from '../src/served';
import { NIGHTS_LISTED } from '../src/stats';
import { MIN, count, customItem, guest, json, later, night, order, raw, serve, setStatus, useNight } from './night';

/* eslint-disable @typescript-eslint/no-explicit-any */
useNight();

const TABLES = ['bar_sessions', 'rounds', 'items', 'item_events', 'item_messages', 'eighty_six', 'orders', 'order_events', 'tabs', 'tab_keys', 'stock_moves'];
/** Every row of every table that could lose one. */
const everything = () => Object.fromEntries(TABLES.map(t => [t, raw().prepare(`SELECT * FROM ${t}`).all()]));
const sizes = () => Object.fromEntries(TABLES.map(t => [t, count(`SELECT COUNT(*) AS n FROM ${t}`)]));

const nights = async () => (await json('GET', '/stats/nights', undefined, { token: night.owner })).body.nights as any[];
const tonight = async () => (await json('GET', '/bar')).body.night_id as string;
const close = async () => { await json('POST', '/bar/close', { open_items: 'cancel' }, { token: night.owner }); later(60 * MIN); };
const open = async () => { await json('POST', '/bar/open', undefined, { token: night.owner }); return tonight(); };
const remove = (ids: unknown, token = night.owner) => json('POST', '/stats/nights/delete', { ids }, { token });

/** A bit of everything in the night that is open. */
async function fill(name: string) {
  const id = await tonight();
  const g = await guest(name);
  await serve(g);
  const custom = (await order(g, [customItem])).body.round.items[0];
  await json('POST', `/items/${custom.id}/ask`, { message: 'Egg white?', version: custom.version }, { token: night.staff });
  await json('POST', '/menu/86', { slug: 'final-ward-1', out: true }, { token: night.staff });
  const [drink] = raw().prepare("SELECT id FROM items WHERE night_id = ? AND status = 'completed'").all(id) as { id: string }[];
  expect((await json('POST', `/items/${drink!.id}/rating`, { rating: 1 }, { token: g.token, tab: g.key })).status).toBe(200);
  raw().prepare("INSERT INTO stock_moves (item_id, bottle_id, ml, at) VALUES (?, 'B1', 60, '2026-12-31T23:00:00.000Z')").run(drink!.id);
  // An order from before tabs, as the live database may still have.
  raw().prepare(`INSERT INTO orders (id, bar_session_id, session_hash, guest_name, cocktail_slug, cocktail_name, qty, status)
    VALUES (?, ?, 'h', 'Old', 'final-ward-1', 'Final Ward', 1, 'Ready')`).run(`old-${id}`, id);
  raw().prepare("INSERT INTO order_events (order_id, to_status, by_role) VALUES (?, 'Ready', 'staff')").run(`old-${id}`);
  return { id, g };
}
/** The same, and the bar is closed afterwards. */
async function busyNight(name: string) {
  const filled = await fill(name);
  await close();
  return filled;
}

describe('deleting past nights', () => {
  it('takes everything of that night and leaves every other night as it was', async () => {
    const kept = await busyNight('Ana');
    const before = everything();
    const test = await (async () => { await open(); return busyNight('Test'); })();
    expect((await nights()).map(n => n.id)).toEqual([test.id, kept.id]);

    const r = await remove([test.id]);
    expect(r).toEqual({ status: 200, body: { deleted: [test.id] } });

    const after = everything();
    for (const t of ['bar_sessions', 'rounds', 'items', 'item_events', 'item_messages', 'eighty_six', 'orders', 'order_events']) {
      expect(before[t]!.length, t).toBeGreaterThan(0);
      expect(after[t], t).toEqual(before[t]);
    }
    // The guest's tab stays (it has a Delete of its own), and what was poured is still gone from the bottle.
    expect(sizes()).toMatchObject({ tabs: 2, tab_keys: 2, stock_moves: 2 });
    // But the bar has not served that tab any more, as far as the abuse limits can tell (README).
    const tabs = raw().prepare('SELECT id, name FROM tabs ORDER BY name').all() as { id: string; name: string }[];
    expect(await Promise.all(tabs.map(async t => [t.name, await tabServed(night.env, t.id)]))).toEqual([['Ana', true], ['Test', false]]);
    expect(raw().prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    expect((await nights()).map(n => n.id)).toEqual([kept.id]);
    expect((await json('GET', `/stats/nights/${test.id}`, undefined, { token: night.owner })).status).toBe(404);
    const mine = (g: { token: string; key: string }) => json('GET', '/rounds/mine', undefined, { token: g.token, tab: g.key });
    expect((await mine(test.g)).body).toMatchObject({ open: [], history: [] });
    expect((await mine(kept.g)).body.history).toHaveLength(1);
    expect(await guestVotes(night.env)).toEqual([{ slug: 'final-ward-1', up: 1, down: 0 }]);
  });

  it('takes many at once, as many as the list shows, and an id that is gone already is no error', async () => {
    const ids = [await tonight()];
    await close();
    for (let i = 0; i < 4; i++) { ids.push(await open()); await close(); }
    const [last, ...rest] = ids.reverse();
    const r = await remove([...rest, rest[0], ...Array(NIGHTS_LISTED - rest.length - 1).fill('NOPE')]);
    expect(r.status).toBe(200);
    expect(r.body.deleted.sort()).toEqual([...rest].sort());
    expect((await nights()).map(n => n.id)).toEqual([last]);
    expect(await remove(rest)).toEqual({ status: 200, body: { deleted: [] } });
  });

  it('never touches the night that is open, and then deletes none of the others either', async () => {
    const past = await busyNight('Ana');
    await open();
    const { id: now, g } = await fill('Mike');
    const before = everything();
    expect(await remove([past.id, now])).toMatchObject({ status: 409, body: { code: 'night_open' } });
    expect(await remove([now])).toMatchObject({ status: 409, body: { code: 'night_open' } });
    expect(everything()).toEqual(before);
    // The statements look for themselves too, whatever the route saw a moment earlier.
    expect(await deleteNights(night.env, [now])).toEqual([]);
    expect(everything()).toEqual(before);
    // And the evening goes on while an old night is deleted.
    expect((await remove([past.id])).body.deleted).toEqual([past.id]);
    await json('POST', '/menu/86', { slug: 'final-ward-1', out: false }, { token: night.staff });
    const next = await order(g);
    expect(next.status).toBe(201);
    await setStatus(next.body.round.items[0], 'ready');
    expect((await nights())[0]).toMatchObject({ id: now, items_completed: 1, tabs: 1, closed_at: null });
  });

  it('deletes all of it or nothing', async () => {
    const past = await busyNight('Ana');
    raw().exec("CREATE TRIGGER stuck BEFORE DELETE ON bar_sessions BEGIN SELECT RAISE(ABORT, 'no'); END");
    const before = everything();
    expect((await remove([past.id])).status).toBe(500);
    expect(everything()).toEqual(before);
  });

  it('is for the owner only and wants a list of nights', async () => {
    const past = await busyNight('Ana');
    const before = sizes();
    expect((await json('POST', '/stats/nights/delete', { ids: [past.id] })).status).toBe(401);
    for (const token of [night.staff, past.g.token]) expect((await remove([past.id], token)).status).toBe(403);
    for (const ids of [undefined, null, past.id, [], [1], [null], [[past.id]], ['x'.repeat(41)], Array(NIGHTS_LISTED + 1).fill('x')]) {
      expect(await remove(ids), JSON.stringify(ids)?.slice(0, 40)).toMatchObject({ status: 400, body: { code: 'bad_request' } });
    }
    expect(sizes()).toEqual(before);
  });
});

describe('rows read', () => {
  let asked: string[];
  beforeEach(() => {
    asked = [];
    const d1 = night.env.DB as unknown as { raw: DatabaseSync; prepare(sql: string): unknown };
    const prepare = d1.prepare;
    d1.prepare = sql => { asked.push(sql); return prepare(sql); };
  });

  it("only looks at that night's own rows, never through a whole table", async () => {
    const id = await tonight();
    await close();
    asked = [];
    await deleteNights(night.env, [id]);
    expect(asked).toHaveLength(8);
    for (const sql of asked) {
      const plan = (raw().prepare(`EXPLAIN QUERY PLAN ${sql}`).all('[]') as { detail: string }[]).map(r => r.detail);
      expect(plan.filter(d => /^SCAN (?!j\b)/.test(d)), sql).toEqual([]);
    }
  });
});
