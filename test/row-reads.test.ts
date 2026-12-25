// D1 bills every row a query looks at, and on the Free plan it stops answering after 5 million a day. Phones ask
// for their rounds every 5 seconds and queue screens after every change, so these queries must stay on the right index.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { app } from '../src/app';
import { sha256Hex } from '../src/auth';
import { POS_CRON, runScheduled } from '../src/cron';
import { DONE_ROUNDS_IN_QUEUE, OPEN_SQL, queueRounds } from '../src/pos';
import { drinksTonight } from '../src/tabs';
import type { Env } from '../src/env';
import { makeEnv, mockBa } from './helpers';

const TAB_KEY = 'k'.repeat(43);
const STATUSES = ['received', 'needs_reply', 'making', 'ready', 'completed', 'declined', 'cancelled'];
let env: Env;
let db: DatabaseSync;
let asked: string[]; // the SQL that ran

beforeEach(async () => {
  env = makeEnv();
  vi.stubGlobal('fetch', mockBa().fn);
  const d1 = env.DB as unknown as { raw: DatabaseSync; prepare(sql: string): unknown };
  db = d1.raw;
  asked = [];
  const prepare = d1.prepare;
  d1.prepare = sql => { asked.push(sql); return prepare(sql); };
});
afterEach(() => vi.unstubAllGlobals());

const put = (table: string, row: Record<string, string | number | null>) =>
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row));

/** An open night with random rounds of six tabs, and a night before it. Always the same one for the same seed. */
async function fillBar(seed: number, rounds = 80) {
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  put('bar_sessions', { id: 'before', opened_at: minutesAgo(10_000), closed_at: minutesAgo(9_000), opened_by: 'staff' });
  put('bar_sessions', { id: 'tonight', opened_at: minutesAgo(300), opened_by: 'staff' });
  for (let t = 0; t < 6; t++) put('tabs', { id: `tab${t}`, name: `Guest ${t}`, code: `AAA${t + 2}`, created_at: minutesAgo(10_000), last_seen_at: minutesAgo(0) });
  put('tab_keys', { key_hash: await sha256Hex(TAB_KEY), tab_id: 'tab0', created_at: minutesAgo(10_000) });
  for (let r = 0; r < rounds; r++) {
    const night = r % 5 ? 'tonight' : 'before';
    const at = minutesAgo((night === 'tonight' ? 0 : 9_000) + 290 - Math.floor(r / 2)); // two rounds in every minute
    const round = { id: `R${random(1e9)}`, night_id: night, tab_id: `tab${random(6)}` };
    put('rounds', { ...round, priority: random(4) ? 0 : 1, created_by_role: 'customer', created_at: at });
    const finished = random(3) > 0;
    for (let i = 0; i <= random(3); i++) {
      put('items', {
        id: `${round.id}-${i}`, round_id: round.id, night_id: round.night_id, tab_id: round.tab_id, position: i, type: 'menu',
        cocktail_slug: 'final-ward-1', cocktail_name: 'Final Ward', status: STATUSES[finished ? 4 + random(3) : random(7)]!,
        created_at: at, updated_at: at, status_at: minutesAgo(random(8) * 5), // many at the same moment, like the 30 minute auto-complete
      });
    }
  }
}

const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail).join('\n');
/** What each query on the drinks and rounds looks through. */
const plans = () => asked.filter(sql => /\b(items|rounds)\b/.test(sql) && !/^\s*INSERT/.test(sql)).map(plan);
const whole = /SCAN (items|rounds|i|r)\b/;
const call = async (path: string, password: string, headers = {}) => {
  const origin = { Origin: 'https://streeter.cc', 'Content-Type': 'application/json' };
  const { token } = await (await app.request('/api/v2/login', { method: 'POST', headers: origin, body: JSON.stringify({ password }) }, env)).json() as { token: string };
  asked = [];
  const res = await app.request(`/api/v2${path}`, { headers: { ...origin, Authorization: `Bearer ${token}`, ...headers } }, env);
  expect(res.status).toBe(200);
  return res.json();
};

describe('rows read', () => {
  it("a phone asking for its rounds only looks through that guest's own drinks", async () => {
    await fillBar(7);
    await call('/rounds/mine', 'cus', { 'X-Tab-Key': TAB_KEY });
    expect(plans().length).toBeGreaterThan(4);
    for (const p of plans()) expect(p).not.toMatch(whole);
    expect(plans().join('\n')).not.toContain('idx_items_night_status');
    expect(plans().join('\n')).toContain('idx_items_tab_status');
  });

  it("the queue goes through the night's drinks once", async () => {
    await fillBar(7);
    await call('/queue?v=2', 'stf');
    for (const p of plans()) expect(p).not.toMatch(whole);
    expect(plans().filter(p => p.includes('idx_items_night_status'))).toHaveLength(1);
    expect(plans().join('\n')).not.toContain('TEMP B-TREE'); // sorted rows are billed too
  });

  it('the 5 minute stock check only looks at recent drinks, not at every drink ever served', async () => {
    await fillBar(7);
    asked = [];
    await runScheduled(POS_CRON, env);
    const check = asked.filter(sql => sql.includes('poured IS NOT COALESCE'));
    expect(check).toHaveLength(1);
    expect(plan(check[0]!)).toContain('idx_items_created');
    expect(plan(check[0]!)).not.toContain('idx_items_ready');
  });
});

describe('the same answers as asking round by round', () => {
  const HAS_OPEN = `EXISTS (SELECT 1 FROM items i WHERE i.round_id = r.id AND i.status IN ${OPEN_SQL})`;
  const ids = (sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args).map(r => r.id);

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('queue and drink counts, night %i', async seed => {
    await fillBar(seed, 40 * seed);
    const q = await queueRounds(env, 'tonight');
    expect(q.open.map(r => r.id)).toEqual(ids(
      `SELECT r.id FROM rounds r WHERE r.night_id = ? AND ${HAS_OPEN} ORDER BY r.priority DESC, r.created_at, r.id`, 'tonight'));
    expect(q.done.map(r => r.id)).toEqual(ids(
      `SELECT r.id FROM rounds r WHERE r.night_id = ? AND NOT ${HAS_OPEN}
       ORDER BY (SELECT MAX(status_at) FROM items i WHERE i.round_id = r.id) DESC, r.created_at, r.id LIMIT ?`, 'tonight', DONE_ROUNDS_IN_QUEUE));
    const tabs = [...Array(6).keys()].map(t => `tab${t}`);
    const count = (tab: string) => (db.prepare(
      "SELECT COUNT(*) AS n FROM items WHERE night_id = 'tonight' AND tab_id = ? AND status NOT IN ('declined','cancelled')").get(tab) as { n: number }).n;
    const all = await drinksTonight(env, tabs);
    for (const tab of tabs) {
      expect(all.get(tab) ?? 0).toBe(count(tab));
      expect((await drinksTonight(env, [tab])).get(tab)).toBe(count(tab));
    }
    for (const r of [...q.open, ...q.done]) {
      expect(r.tab.drinks_tonight).toBe(count(r.tab.id));
      expect(r.items.map(i => i.id)).toEqual(ids('SELECT id FROM items WHERE round_id = ? ORDER BY position', r.id));
    }
  });
});
