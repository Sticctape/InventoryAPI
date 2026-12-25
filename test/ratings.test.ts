import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RATINGS_CRON, runScheduled } from '../src/cron';
import type { Env } from '../src/env';
import { guestRating, guestVotes, syncRatings } from '../src/ratings';
import { makeEnv } from './helpers';

let env: Env;
let bar: Map<string, { id: number; user: number | string | null }>; // the Guests member's ratings in the fake Bar Assistant
let writes: string[];
let failing: Set<number>;
let down: boolean;
let reads: number;

const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
let n = 0;
type Drink = { slug?: string | null; rating?: number; for?: string | null; made?: string | null; madeName?: string | null; status?: string; type?: string };
function drink(tab: string, d: Drink = {}) {
  const at = new Date(Date.UTC(2026, 11, 28, 1, 0, ++n)).toISOString();
  raw().prepare(`INSERT OR IGNORE INTO tabs (id, name, code, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`).run(tab, tab, tab, at, at);
  raw().prepare(`INSERT INTO items (id, round_id, night_id, tab_id, position, type, cocktail_slug, cocktail_name, made_slug, made_name, for_name, status, rating, created_at, updated_at, status_at, completed_at)
    VALUES (?, 'R', 'N', ?, 0, ?, ?, 'x', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`I${String(n).padStart(4, '0')}`, tab, d.type ?? 'menu', d.slug === undefined ? 'daiquiri-1' : d.slug,
    d.made ?? null, d.madeName ?? null, d.for ?? null, d.status ?? 'completed', d.rating ?? 1, at, at, at, at);
}
const votes = async () => (await guestVotes(env)).map(v => ({ ...v }));

beforeEach(() => {
  env = makeEnv({ BA_RATINGS_TOKEN: 'guests-token' });
  raw().exec('PRAGMA foreign_keys = OFF');
  bar = new Map([['daiquiri-1', { id: 42, user: null }], ['negroni-1', { id: 43, user: null }]]);
  writes = [];
  failing = new Set();
  down = false;
  reads = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (down) throw new TypeError('offline');
    const url = new URL(input);
    const h = new Headers(init?.headers);
    if (h.get('Authorization') !== 'Bearer guests-token' || h.get('Bar-Assistant-Bar-Id') !== '1') return new Response('{}', { status: 401 });
    if (url.pathname === '/api/cocktails') {
      reads++;
      expect(url.searchParams.get('include')).toBe('ratings');
      const page = Number(url.searchParams.get('page'));
      const all = [...bar].map(([slug, c]) => ({ id: c.id, slug, rating: { user: c.user, average: 5, total_votes: 9 } }));
      return Response.json({ data: all.slice((page - 1) * 100, page * 100), meta: { last_page: Math.max(1, Math.ceil(all.length / 100)) } });
    }
    const id = Number(/^\/api\/cocktails\/(\d+)\/ratings$/.exec(url.pathname)?.[1]);
    const c = [...bar.values()].find(x => x.id === id);
    if (!c) return new Response('{}', { status: 404 });
    if (failing.has(id)) return new Response('{}', { status: 500 });
    c.user = init?.method === 'DELETE' ? null : JSON.parse(String(init?.body)).rating as number;
    writes.push(`${init?.method} ${id} ${c.user}`);
    return new Response(null, { status: 204 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('guestRating', () => {
  it('needs three votes, then maps the share of thumbs up to 1 to 5 in half steps', () => {
    expect([[2, 0], [0, 2], [0, 0]].map(([up, down]) => guestRating({ up: up!, down: down! }))).toEqual([null, null, null]);
    expect([[3, 0], [2, 1], [1, 1 + 1], [0, 3], [2, 2], [7, 1]].map(([up, down]) => guestRating({ up: up!, down: down! }))).toEqual([5, 3.5, 2.5, 1, 3, 4.5]);
  });
  it('only ever gives values Bar Assistant accepts', () => {
    for (let up = 0; up <= 40; up++) for (let down = Math.max(0, 3 - up); down <= 40; down++) {
      const r = guestRating({ up, down })!;
      expect(r >= 1 && r <= 5 && Number.isInteger(r * 2)).toBe(true);
    }
  });
});

describe('guestVotes', () => {
  it('counts a guest once per drink, by the last one they rated', async () => {
    drink('A', { rating: 1 }); drink('A', { rating: -1 }); drink('A', { rating: 0 }); // the last one has no thumb: the one before counts
    drink('B', { rating: 1 }); drink('B', { rating: 1 });
    drink('B', { rating: -1, slug: 'negroni-1' });
    expect(await votes()).toEqual([{ slug: 'daiquiri-1', up: 1, down: 1 }, { slug: 'negroni-1', up: 0, down: 1 }]);
  });
  it('counts people sharing a tab separately, however their name was typed', async () => {
    drink('A'); drink('A', { for: 'Jo' }); drink('A', { for: ' jo ' }); drink('A', { for: 'Sam', rating: -1 });
    expect(await votes()).toEqual([{ slug: 'daiquiri-1', up: 2, down: 1 }]);
  });
  it('credits what was made, and skips drinks without a recipe', async () => {
    drink('A', { made: 'negroni-1', madeName: 'Negroni' });
    drink('B', { madeName: 'Something new' });
    drink('C', { type: 'custom', slug: null });
    drink('D', { type: 'custom', slug: null, made: 'negroni-1', madeName: 'Negroni' });
    expect(await votes()).toEqual([{ slug: 'negroni-1', up: 2, down: 0 }]);
  });
  it('leaves out banned tabs and drinks that are not finished', async () => {
    drink('A'); drink('B'); drink('C', { status: 'ready' });
    raw().exec(`UPDATE tabs SET banned = 1 WHERE id = 'B'`);
    expect(await votes()).toEqual([{ slug: 'daiquiri-1', up: 1, down: 0 }]);
  });
});

describe('syncRatings', () => {
  const three = (slug = 'daiquiri-1') => { for (const t of ['A', 'B', 'C']) drink(t, { slug }); };

  it('runs on its own schedule, which wrangler.toml has too', async () => {
    three();
    expect(await runScheduled(RATINGS_CRON, env)).toEqual({ ratings: { rated: 1, removed: 0, failed: 0, left: 0 } });
    expect(readFileSync(join(import.meta.dirname, '..', 'wrangler.toml'), 'utf8')).toContain(`"${RATINGS_CRON}"`);
  });
  it('does nothing without the token', async () => {
    three();
    env.BA_RATINGS_TOKEN = undefined;
    expect(await syncRatings(env)).toHaveProperty('skipped');
    expect(reads).toBe(0);
  });
  it('writes nothing while nobody has had a drink', async () => {
    expect(await syncRatings(env)).toEqual({ rated: 0, removed: 0, failed: 0, left: 0 });
    expect(writes).toEqual([]);
  });
  it('writes a rating once, then only when it changes', async () => {
    three();
    await syncRatings(env);
    await syncRatings(env);
    expect(writes).toEqual(['POST 42 5']);
    drink('D', { rating: -1 });
    await syncRatings(env);
    expect(writes).toEqual(['POST 42 5', 'POST 42 4']);
  });
  it('reads a rating Bar Assistant sends as text', async () => {
    three();
    bar.get('daiquiri-1')!.user = '5.0';
    await syncRatings(env);
    expect(writes).toEqual([]);
  });
  it('removes the rating when too few votes are left', async () => {
    three();
    await syncRatings(env);
    raw().exec(`UPDATE items SET rating = 0`);
    expect(await syncRatings(env)).toMatchObject({ removed: 1 });
    expect(bar.get('daiquiri-1')!.user).toBeNull();
  });
  it.each([
    ['banned', `UPDATE tabs SET banned = 1`],
    ['deleted', `DELETE FROM items; DELETE FROM tabs`],
    ['made as something else', `UPDATE items SET made_slug = 'gimlet-1', made_name = 'Gimlet'`],
  ])('removes the rating when every vote behind it is gone: %s', async (_how, sql) => {
    three();
    await syncRatings(env);
    raw().exec(sql);
    expect(await syncRatings(env)).toEqual({ rated: 0, removed: 1, failed: 0, left: 0 });
    expect(await syncRatings(env)).toEqual({ rated: 0, removed: 0, failed: 0, left: 0 });
    expect(writes).toEqual(['POST 42 5', 'DELETE 42 null']); // negroni-1, never rated, is not touched
  });
  it('removes nothing when the votes cannot be read', async () => {
    bar.get('daiquiri-1')!.user = 5;
    raw().exec('ALTER TABLE items RENAME TO lost');
    await expect(syncRatings(env)).rejects.toThrow();
    expect(writes).toEqual([]);
  });
  it('leaves drinks no longer in the bar alone', async () => {
    three('gone-1');
    expect(await syncRatings(env)).toEqual({ rated: 0, removed: 0, failed: 0, left: 0 });
    expect(writes).toEqual([]);
  });
  it('carries on after one drink fails, and catches up the next night', async () => {
    three(); three('negroni-1');
    failing.add(42);
    expect(await syncRatings(env)).toMatchObject({ rated: 1, failed: 1 });
    failing.clear();
    expect(await syncRatings(env)).toMatchObject({ rated: 1, failed: 0 });
    expect([...bar.values()].map(c => c.user)).toEqual([5, 5]);
  });
  it('changes nothing when Bar Assistant is down or refuses the token', async () => {
    three('negroni-1');
    bar.get('daiquiri-1')!.user = 5;
    down = true;
    await expect(syncRatings(env)).rejects.toThrow();
    down = false;
    env.BA_RATINGS_TOKEN = 'revoked';
    await expect(syncRatings(env)).rejects.toThrow('401');
    expect(writes).toEqual([]);
  });
  it('reads every page and leaves the rest of a long list for the next night', async () => {
    for (let i = 0; i < 135; i++) bar.set(`d-${i}`, { id: 1000 + i, user: null });
    for (let i = 100; i < 135; i++) three(`d-${i}`);
    expect(await syncRatings(env)).toMatchObject({ rated: 30, left: 5 });
    expect(await syncRatings(env)).toMatchObject({ rated: 5, left: 0 });
    expect(reads).toBe(4);
    raw().exec('UPDATE tabs SET banned = 1');
    expect(await syncRatings(env)).toMatchObject({ removed: 30, left: 5 });
  });
});
