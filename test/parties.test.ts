import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { runPosCron } from '../src/cron';
import { barNight } from '../src/dates';
import { MAX_DRINKS, endPastParty, parsePartyInput, slugify } from '../src/parties';
import type { Env } from '../src/env';
import { MENU, OTHER_BAR_COCKTAIL, SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const REGULAR = SPEC_COCKTAIL.slug; // the only drink on Bar Assistant's own menu
const drink = (id: number, slug: string, name: string, extra = {}) => ({ ...SPEC_COCKTAIL, id, slug, name, images: [], ...extra });

let env: Env;
let bar: any[];         // cocktails in bar 1
let down: boolean;
let hub: any[];
let pending: Promise<unknown>[];
let owner: string;

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;

async function api(method: string, path: string, body?: unknown, o: { token?: string; headers?: Record<string, string> } = {}) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...o.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
  const text = await r.text();
  await Promise.all(pending.splice(0));
  return { status: r.status, body: JSON.parse(text) as any, text, headers: r.headers };
}
const login = async (password: string) => (await api('POST', '/login', { password })).body.token as string;
const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;

const NYE = {
  name: "New Year's Eve 2026",
  slug: 'nye-2026',
  tagline: 'Count it down with us',
  theme: 'nye',
  starts_on: '2026-12-31',
  sections: [
    { name: 'Before midnight', items: [{ slug: 'gimlet', blurb: 'Sharp and cold' }] },
    { name: 'After midnight', items: [{ slug: 'corpse-reviver', blurb: null }] },
  ],
};
async function makeParty(extra: Record<string, unknown> = {}) {
  const r = await api('POST', '/parties', { ...NYE, ...extra }, { token: owner });
  expect(r.status, r.text).toBe(201);
  return r.body.party;
}
const setLive = (id: string, live: boolean) => api('POST', `/parties/${id}/live`, { live }, { token: owner });
const names = (m: any) => m.categories.flatMap((c: any) => c.items.map((i: any) => i.name));

async function guestTab() {
  const token = await login('cus');
  const { body } = await api('POST', '/tabs', { name: 'Mike' }, { token });
  let n = 0;
  return (cocktail: string) => api('POST', '/rounds', { items: [{ type: 'menu', cocktail }] },
    { token, headers: { 'X-Tab-Key': body.tab_key, 'Idempotency-Key': `party-test-${++n}` } });
}

beforeEach(async () => {
  pending = []; hub = []; down = false;
  bar = [SPEC_COCKTAIL, drink(44, 'gimlet', 'Gimlet'), drink(45, 'corpse-reviver', 'Corpse Reviver', { in_bar_shelf: false })];
  env = makeEnv({
    QUEUE_HUB: { idFromName: (n: string) => n, get: () => ({ fetch: async (_: string, init?: RequestInit) => {
      hub.push(JSON.parse(String(init?.body)));
      return Response.json({ sent: 1 });
    } }) } as unknown as DurableObjectNamespace,
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (down) return new Response('bad gateway', { status: 502 });
    const url = new URL(String(input));
    if (url.pathname === '/api/menu') return Response.json(MENU);
    if (url.pathname === '/api/bars/1') return Response.json({ data: { name: 'Streeters' } });
    if (url.pathname === '/api/cocktails') {
      const ids = url.searchParams.get('filter[id]')?.split('|');
      const per = Number(url.searchParams.get('per_page'));
      const page = Number(url.searchParams.get('page') ?? 1);
      const all = ids ? bar.filter(c => ids.includes(String(c.id))) : bar;
      return Response.json({ data: all.slice((page - 1) * per, page * per), meta: { current_page: page, last_page: Math.max(1, Math.ceil(all.length / per)), total: all.length } });
    }
    return new Response('{}', { status: 404 });
  });
  owner = await login('own');
});

describe('a live party is tonight\'s menu', () => {
  it('replaces the menu, takes orders for its own drinks only, and gives the regular menu back', async () => {
    const p = await makeParty();
    await api('POST', '/bar/open', undefined, { token: owner });
    const order = await guestTab();

    // Built, but not switched on: nothing changes for guests.
    expect(names((await api('GET', '/menu')).body)).toEqual(['Final Ward']);
    expect((await order('gimlet')).body.code).toBe('unavailable');

    expect((await setLive(p.id, true)).status).toBe(200);
    const menu = (await api('GET', '/menu')).body;
    expect(names(menu)).toEqual(['Gimlet', 'Corpse Reviver']);
    expect(menu.party).toMatchObject({ slug: 'nye-2026', theme: 'nye', live: true });
    expect(menu.categories[0].items[0]).toMatchObject({ description: 'Sharp and cold', price: null, eighty_six: false });

    const placed = await order('gimlet');
    expect(placed.status).toBe(201);
    expect(placed.body.round.items[0].cocktail_name).toBe('Gimlet');
    const refused = await order(REGULAR);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('unavailable');

    expect((await setLive(p.id, false)).status).toBe(200);
    const after = (await api('GET', '/menu')).body;
    expect(names(after)).toEqual(['Final Ward']);
    expect(after.party).toBeNull();
    expect((await order(REGULAR)).status).toBe(201);
    expect((await order('gimlet')).body.code).toBe('unavailable');
  });

  it('follows the 86 list on both menu routes', async () => {
    const p = await makeParty();
    await setLive(p.id, true);
    await api('POST', '/bar/open', undefined, { token: owner });
    await api('POST', '/menu/86', { slug: 'gimlet', out: true }, { token: owner });
    for (const path of ['/menu', '/parties/nye-2026/menu']) {
      expect((await api('GET', path)).body.categories[0].items[0].eighty_six).toBe(true);
    }
    expect((await (await guestTab())('gimlet')).body.code).toBe('unavailable');
  });

  it('tells open pages: GET /bar carries the party and the queue gets bar.updated', async () => {
    const p = await makeParty();
    expect((await api('GET', '/bar')).body.party).toBeNull();
    await setLive(p.id, true);
    expect((await api('GET', '/bar')).body.party).toMatchObject({ slug: 'nye-2026', version: 1 });
    expect(hub.at(-1)).toMatchObject({ type: 'bar.updated', bar: { party: { slug: 'nye-2026' } } });
    await api('PATCH', `/parties/${p.id}`, { version: 1, tagline: 'New line' }, { token: owner });
    expect(hub.at(-1).bar.party.version).toBe(2);
  });

  it('allows one live party at a time, also when written straight to the database', async () => {
    const a = await makeParty();
    const b = await makeParty({ name: 'Luau', slug: 'luau', theme: 'tiki' });
    await setLive(a.id, true);
    const r = await setLive(b.id, true);
    expect(r.body.parties.filter((p: any) => p.live).map((p: any) => p.slug)).toEqual(['luau']);
    expect(() => raw().prepare('UPDATE parties SET live = 1').run()).toThrow(/UNIQUE/);
  });

  it('never lets an empty menu go live', async () => {
    const empty = await makeParty({ slug: 'empty', sections: [{ name: 'Soon', items: [] }] });
    expect((await setLive(empty.id, true)).body.code).toBe('empty');
    const p = await makeParty();
    await setLive(p.id, true);
    // A refused switch leaves the party that is on alone.
    expect((await setLive(empty.id, true)).status).toBe(409);
    expect((await api('GET', '/menu')).body.party.slug).toBe('nye-2026');
    const r = await api('PATCH', `/parties/${p.id}`, { version: 1, sections: [] }, { token: owner });
    expect([r.status, r.body.code]).toEqual([409, 'empty']);
  });

  it('keeps working while the homelab is down, even with nothing in KV', async () => {
    const p = await makeParty();
    await setLive(p.id, true);
    await api('POST', '/bar/open', undefined, { token: owner });
    const order = await guestTab();
    down = true;
    (env.CACHE as unknown as { map: Map<string, string> }).map.clear();
    const menu = await api('GET', '/menu');
    expect(names(menu.body)).toEqual(['Gimlet', 'Corpse Reviver']);
    expect(menu.text).not.toMatch(/"(amount|units|instructions|garnish)"/);
    expect((await order('gimlet')).status).toBe(201);
    expect((await api('GET', `/parties/${p.id}`, undefined, { token: owner })).body.party).toMatchObject({
      stock_checked: false, sections: [{ items: [{ in_stock: null, missing: false }] }, {}],
    });
  });

  it('drops a drink that left the bar for guests and flags it for the owner', async () => {
    const p = await makeParty();
    await setLive(p.id, true);
    bar = bar.filter(c => c.slug !== 'gimlet');
    expect(names((await api('GET', '/menu')).body)).toEqual(['Corpse Reviver']);
    const [before, after] = (await api('GET', `/parties/${p.id}`, undefined, { token: owner })).body.party.sections;
    expect(before.items[0]).toMatchObject({ slug: 'gimlet', missing: true, in_stock: null });
    expect(after.items[0]).toMatchObject({ slug: 'corpse-reviver', missing: false, in_stock: false });
  });
});

describe('a seasonal menu', () => {
  const WINTER = { name: 'Winter', slug: 'winter', kind: 'season', theme: 'winter', tagline: 'Warm and slow', starts_on: null, sections: [{ name: 'By the fire', items: [{ slug: 'corpse-reviver' }] }] };
  const FALL = { ...WINTER, name: 'Fall', slug: 'fall', theme: 'fall', sections: [{ name: 'Orchard', items: [{ slug: 'gimlet' }] }] };
  const list = async () => (await api('GET', '/parties', undefined, { token: owner })).body.parties.map((p: any) => [p.slug, p.on, p.live]);
  const tonight = async () => (await api('GET', '/menu')).body.party?.slug ?? null;

  it('stays on under a party, and is back the moment the party goes off', async () => {
    const winter = await makeParty(WINTER);
    expect(winter).toMatchObject({ kind: 'season', on: false, live: false, starts_on: null });
    const nye = await makeParty();
    expect(nye.kind).toBe('party');

    const switched = await setLive(winter.id, true);
    expect(switched.body.parties[0]).toMatchObject({ slug: 'winter', kind: 'season', on: true, live: true, ends_itself: false });
    expect((await api('GET', '/menu')).body.party).toMatchObject({ slug: 'winter', kind: 'season', live: true });

    await setLive(nye.id, true);
    expect(await list()).toEqual([['nye-2026', true, true], ['winter', true, false]]);
    expect((await api('GET', '/bar')).body.party).toMatchObject({ slug: 'nye-2026', kind: 'party' });
    expect(names((await api('GET', '/menu')).body)).toEqual(['Gimlet', 'Corpse Reviver']);

    await setLive(nye.id, false);
    expect((await api('GET', '/bar')).body.party).toMatchObject({ slug: 'winter', live: true });
    expect(names((await api('GET', '/menu')).body)).toEqual(['Corpse Reviver']);

    await setLive(winter.id, false);
    expect(await tonight()).toBeNull();
    expect(names((await api('GET', '/menu')).body)).toEqual(['Final Ward']);
  });

  it('takes over from another season, and leaves the party that is on alone', async () => {
    const [winter, fall, nye] = [await makeParty(WINTER), await makeParty(FALL), await makeParty()];
    await setLive(fall.id, true);
    await setLive(winter.id, true);
    expect(await list()).toEqual([['winter', true, true], ['nye-2026', false, false], ['fall', false, false]]);

    await setLive(nye.id, true);
    await setLive(fall.id, true); // changed during the party
    expect(await tonight()).toBe('nye-2026');
    await setLive(nye.id, false);
    expect(await tonight()).toBe('fall');
  });

  it('can be read but not ordered from while a party is on', async () => {
    const [winter, nye] = [await makeParty(WINTER), await makeParty({ sections: [{ name: 'All night', items: [{ slug: 'gimlet' }] }] })];
    await setLive(winter.id, true);
    await api('POST', '/bar/open', undefined, { token: owner });
    await api('POST', '/menu/86', { slug: 'corpse-reviver', out: true }, { token: owner });
    const read = async () => (await api('GET', '/parties/winter/menu')).body;
    expect(await read()).toMatchObject({ party: { live: true }, categories: [{ items: [{ eighty_six: true }] }] });

    await setLive(nye.id, true);
    expect(await read()).toMatchObject({ party: { live: false }, categories: [{ items: [{ eighty_six: false }] }] });
    expect((await api('GET', `/parties/${winter.id}`, undefined, { token: owner })).body.party).toMatchObject({ on: true, live: false });
    await api('POST', '/menu/86', { slug: 'corpse-reviver', out: false }, { token: owner });
    const order = await guestTab();
    expect((await order('corpse-reviver')).body.code).toBe('unavailable');
    await setLive(nye.id, false);
    expect((await order('corpse-reviver')).status).toBe(201);
  });

  it('can be made out of a party and the other way round, but not while it is on', async () => {
    const p = await makeParty(WINTER);
    const patch = (version: number, kind: string) => api('PATCH', `/parties/${p.id}`, { version, kind }, { token: owner });
    expect((await patch(1, 'party')).body.party.kind).toBe('party');
    await setLive(p.id, true);
    const refused = await patch(2, 'season');
    expect([refused.status, refused.body.code]).toEqual([409, 'kind_live']);
    expect((await patch(2, 'party')).body.party).toMatchObject({ kind: 'party', on: true, version: 3 }); // the form always sends it
    await setLive(p.id, false);
    expect((await patch(3, 'season')).body.party.kind).toBe('season');
  });

  it('is off before it can be deleted, also while it waits for a party to end', async () => {
    const [winter, nye] = [await makeParty(WINTER), await makeParty()];
    await setLive(winter.id, true);
    await setLive(nye.id, true);
    expect((await api('DELETE', `/parties/${winter.id}`, undefined, { token: owner })).body.code).toBe('live');
  });

  it('a Worker from before this still finds the party, not the season', async () => {
    await setLive((await makeParty(WINTER)).id, true);
    await setLive((await makeParty()).id, true);
    // The two reads it makes, how it switches one on, and how it stores a new menu.
    expect(raw().prepare('SELECT * FROM parties WHERE live = 1').get()).toMatchObject({ slug: 'nye-2026' });
    expect(raw().prepare('SELECT id, slug FROM parties WHERE live = 1').get()).toMatchObject({ slug: 'nye-2026' });
    raw().prepare("INSERT INTO parties (id, slug, name, created_at, updated_at) VALUES ('1', 'old', 'Old', '', '')").run();
    expect(raw().prepare("SELECT kind FROM parties WHERE id = '1'").get()).toEqual({ kind: 'party' });
  });

  it('comes second whatever the order in the table and the plan SQLite picks', async () => {
    await setLive((await makeParty(WINTER)).id, true);
    await setLive((await makeParty()).id, true);
    raw().exec('ANALYZE'); // now it reads the small table from the top, where Winter is first
    expect(raw().prepare('SELECT slug FROM parties WHERE live = 1').get()).toEqual({ slug: 'winter' });
    expect(await tonight()).toBe('nye-2026');
    expect((await api('GET', '/bar')).body.party.slug).toBe('nye-2026');
    expect(await list()).toEqual([['nye-2026', true, true], ['winter', true, false]]);
  });
});

describe('a party ends by itself', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const now = async (iso: string) => { vi.setSystemTime(new Date(iso)); owner = await login('own'); };
  const onNow = async () => (await api('GET', '/bar')).body.party?.slug ?? null;
  const season = { name: 'Winter', slug: 'winter', kind: 'season', theme: 'winter', starts_on: null, sections: [{ name: 'A', items: [{ slug: 'gimlet' }] }] };

  it('the evening lasts until 6 am at the bar', () => {
    expect(barNight(new Date('2027-01-01T10:59:00Z'))).toBe('2026-12-31'); // 5:59 am
    expect(barNight(new Date('2027-01-01T11:00:00Z'))).toBe('2027-01-01');
    expect(barNight(new Date('2026-07-04T09:59:00Z'))).toBe('2026-07-03');
    expect(barNight(new Date('2026-07-04T10:00:00Z'))).toBe('2026-07-04'); // 6 am in summer
    // The nights the clocks change, an hour more and an hour less.
    expect(barNight(new Date('2027-11-07T10:59:00Z'))).toBe('2027-11-06');
    expect(barNight(new Date('2027-11-07T11:00:00Z'))).toBe('2027-11-07');
    expect(barNight(new Date('2027-03-14T09:59:00Z'))).toBe('2027-03-13');
    expect(barNight(new Date('2027-03-14T10:00:00Z'))).toBe('2027-03-14');
    expect(barNight(new Date('2027-03-01T05:30:00Z'))).toBe('2027-02-28'); // 12:30 am on the first of a month
  });

  it('at 6 am after its last day, and the seasonal menu is back for guests and on the queue', async () => {
    await now('2026-12-29T20:00:00Z');
    await setLive((await makeParty(season)).id, true);
    const nye = await makeParty();
    const on = await setLive(nye.id, true); // a practice run two days early
    expect(on.body.parties[0]).toMatchObject({ slug: 'nye-2026', ends_itself: true });
    expect((await runPosCron(env)).party_ended).toBe(false);

    await now('2027-01-01T10:59:00Z');
    expect((await runPosCron(env)).party_ended).toBe(false);
    expect(await onNow()).toBe('nye-2026');
    await now('2027-01-01T11:01:00Z');
    hub = [];
    expect((await runPosCron(env)).party_ended).toBe(true);
    expect(hub).toMatchObject([{ type: 'bar.updated', bar: { open: false, party: { slug: 'winter', live: true } } }]);
    expect(await onNow()).toBe('winter');
    expect((await runPosCron(env)).party_ended).toBe(false);
  });

  it('without a seasonal menu Bar Assistant\'s own is back, and the last day counts', async () => {
    await now('2026-12-31T20:00:00Z');
    await setLive((await makeParty({ ends_on: '2027-01-01' })).id, true);
    await now('2027-01-01T18:00:00Z');
    expect((await runPosCron(env)).party_ended).toBe(false);
    await now('2027-01-02T12:00:00Z');
    expect((await runPosCron(env)).party_ended).toBe(true);
    expect(await onNow()).toBeNull();
  });

  it('never while the bar is open', async () => {
    await now('2027-01-01T04:00:00Z');
    await setLive((await makeParty()).id, true);
    await api('POST', '/bar/open', undefined, { token: owner });
    await now('2027-01-01T11:30:00Z');
    raw().prepare('UPDATE bar_sessions SET last_activity_at = ?').run('2027-01-01T11:20:00.000Z'); // still going at 6:20 am
    expect(await runPosCron(env)).toMatchObject({ auto_closed: false, party_ended: false });
    expect(await onNow()).toBe('nye-2026');
    await now('2027-01-01T16:00:00Z'); // forgotten: the bar closes by itself, and the party goes with it
    expect(await runPosCron(env)).toMatchObject({ auto_closed: true, party_ended: true });
    expect(hub.at(-1)).toMatchObject({ type: 'bar.updated', bar: { open: false, party: null } });
  });

  it('also when it was on before migration 0017', () => {
    const dir = new URL('../migrations/', import.meta.url);
    const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
    const db = new DatabaseSync(':memory:');
    for (const f of files.filter(f => f < '0017')) db.exec(readFileSync(new URL(f, dir), 'utf8'));
    const add = db.prepare('INSERT INTO parties (id, slug, name, theme, starts_on, live, drinks, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 4, ?, ?)');
    add.run('a', 'nye', "New Year's Eve", 'nye', '2026-12-31', 1, '', '');
    add.run('b', 'tiki', 'Tiki', 'tiki', null, 0, '', '');
    db.exec(readFileSync(new URL(files.find(f => f.startsWith('0017'))!, dir), 'utf8'));
    const rows = db.prepare('SELECT slug, kind, live, live_since FROM parties ORDER BY id').all() as any[];
    expect(rows).toMatchObject([{ slug: 'nye', kind: 'party', live: 1 }, { slug: 'tiki', kind: 'party', live: 0, live_since: null }]);
    expect(rows[0].live_since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); // like toISOString
  });

  it('also when an older Worker switched it on, once the cron has seen it', async () => {
    await now('2027-01-01T01:00:00Z');
    const p = await makeParty();
    raw().prepare('UPDATE parties SET live = 1 WHERE id = ?').run(p.id); // how it does that
    await api('POST', '/bar/open', undefined, { token: owner });
    await runPosCron(env); // in the middle of the night
    expect((await api('GET', '/parties', undefined, { token: owner })).body.parties[0]).toMatchObject({ on: true, ends_itself: true });
    await api('POST', '/bar/close', undefined, { token: owner });
    await now('2027-01-01T11:05:00Z');
    expect((await runPosCron(env)).party_ended).toBe(true);
  });

  it('but a season never does, not even one that was given a date', async () => {
    await now('2026-12-31T20:00:00Z');
    const on = await setLive((await makeParty({ ...season, starts_on: '2026-12-31' })).id, true);
    expect(on.body.parties[0]).toMatchObject({ on: true, ends_itself: false });
    await now('2027-01-05T20:00:00Z');
    expect((await runPosCron(env)).party_ended).toBe(false);
    expect(await onNow()).toBe('winter');
  });

  it('not when the owner saves it at that very moment', async () => {
    await now('2026-12-31T20:00:00Z');
    const p = await makeParty();
    await setLive(p.id, true);
    await now('2027-01-01T12:00:00Z');
    const db = env.DB;
    let saved = false;
    // The owner gives it another day right after the cron has read it.
    const racing = { ...env, DB: { prepare: (sql: string) => {
      if (/SET live = 0/.test(sql) && !saved) {
        saved = true;
        raw().prepare("UPDATE parties SET ends_on = '2027-01-02', version = version + 1 WHERE id = ?").run(p.id);
      }
      return db.prepare(sql);
    } } } as unknown as Env;
    expect(await endPastParty(racing)).toBe(false);
    expect(saved).toBe(true);
    expect(await onNow()).toBe('nye-2026');
  });

  it('not when it has no date, or was switched on after its date', async () => {
    await now('2027-02-01T20:00:00Z');
    for (const extra of [{ slug: 'any-day', starts_on: null }, { slug: 'encore' }]) {
      const on = await setLive((await makeParty(extra)).id, true);
      expect(on.body.parties[0]).toMatchObject({ slug: extra.slug, ends_itself: false });
      vi.setSystemTime(new Date('2027-02-10T20:00:00Z'));
      expect((await runPosCron(env)).party_ended).toBe(false);
      await now('2027-02-01T20:00:00Z');
    }
  });
});

describe('who sees what', () => {
  it('hides an unlisted party from everyone but bar staff', async () => {
    const p = await makeParty();
    const path = '/parties/nye-2026/menu';
    for (const pw of ['cus', 'frd']) expect((await api('GET', path, undefined, { token: await login(pw) })).status).toBe(404);
    const hidden = await api('GET', path);
    expect([hidden.status, hidden.body]).toEqual([404, (await api('GET', '/parties/no-such-party/menu')).body]);
    expect((await api('GET', path, undefined, { token: await login('stf') })).status).toBe(200);

    await api('PATCH', `/parties/${p.id}`, { version: 1, listed: true }, { token: owner });
    const listed = await api('GET', path);
    expect(listed.status).toBe(200);
    expect(listed.body.party.live).toBe(false);
    expect(listed.headers.get('cache-control')).toBe('no-store');
  });

  it('sends no amounts, methods, prices or Bar Assistant addresses to the public and guests', async () => {
    const p = await makeParty();
    await setLive(p.id, true);
    const guest = await login('cus');
    for (const path of ['/menu', '/parties/nye-2026/menu', '/bar']) {
      for (const token of [undefined, guest]) {
        const r = await api('GET', path, undefined, { token });
        expect(r.status).toBe(200);
        expect(r.text).not.toMatch(/"(amount|amount_max|units|instructions|garnish|glass|method|abv|note)"/);
        expect(r.text).not.toMatch(/"price":(?!null)/);
        expect(r.text).not.toContain('ba.test');
        expect(r.text).not.toContain('Shake hard');
      }
    }
    const friend = await api('GET', '/parties/nye-2026/menu', undefined, { token: await login('frd') });
    expect(friend.body.categories[0].items[0].cocktail.ingredients[0].amount).toBe(22.5);
  });

  it('keeps the owner routes to the owner', async () => {
    const p = await makeParty();
    const calls: [string, string, unknown?][] = [
      ['GET', '/parties'], ['POST', '/parties', NYE], ['GET', `/parties/${p.id}`], ['PATCH', `/parties/${p.id}`, { version: 1 }],
      ['POST', `/parties/${p.id}/live`, { live: true }], ['DELETE', `/parties/${p.id}`],
    ];
    for (const [method, path, body] of calls) {
      expect((await api(method, path, body)).status).toBe(401);
      for (const pw of ['cus', 'frd', 'stf']) expect((await api(method, path, body, { token: await login(pw) })).status).toBe(403);
    }
    expect((await api('GET', '/parties', undefined, { token: owner })).body.parties).toHaveLength(1);
  });
});

describe('building a party', () => {
  it('only takes drinks from this bar, and saves nothing otherwise', async () => {
    const sections = [{ name: 'A', items: [{ slug: 'gimlet' }, { slug: OTHER_BAR_COCKTAIL.slug }] }];
    const r = await api('POST', '/parties', { ...NYE, sections }, { token: owner });
    expect([r.status, r.body.code, r.body.slugs]).toEqual([400, 'unknown_drinks', ['secret-2']]);
    expect((await api('GET', '/parties', undefined, { token: owner })).body.parties).toEqual([]);
  });

  it('finds drinks beyond the first page of a large library', async () => {
    bar = [...Array.from({ length: 150 }, (_, i) => drink(1000 + i, `filler-${i}`, `Filler ${i}`)), ...bar];
    const p = await makeParty();
    expect(p.sections[0].items[0].name).toBe('Gimlet');
  });

  it('reorders and edits text while the homelab is down, but cannot add drinks', async () => {
    const p = await makeParty();
    down = true;
    const swapped = [{ name: 'All night', items: [{ slug: 'corpse-reviver', blurb: 'One each' }, { slug: 'gimlet' }] }];
    const r = await api('PATCH', `/parties/${p.id}`, { version: 1, sections: swapped }, { token: owner });
    expect(r.status).toBe(200);
    expect(r.body.party.sections[0].items.map((i: any) => [i.name, i.blurb])).toEqual([['Corpse Reviver', 'One each'], ['Gimlet', null]]);
    const add = await api('PATCH', `/parties/${p.id}`, { version: 2, sections: [{ name: 'A', items: [{ slug: REGULAR }] }] }, { token: owner });
    expect([add.status, add.body.code]).toEqual([503, 'library_unavailable']);
  });

  it('refuses a save on top of someone else\'s', async () => {
    const p = await makeParty();
    const patch = (version: number, name: string) => api('PATCH', `/parties/${p.id}`, { version, name }, { token: owner });
    expect((await patch(1, 'First')).body.party.version).toBe(2);
    expect((await patch(1, 'Second')).body.code).toBe('stale');
    expect((await api('GET', '/parties', undefined, { token: owner })).body.parties[0].name).toBe('First');
  });

  it('makes a link from the name, and refuses one that is taken', async () => {
    const { slug: _, ...noSlug } = NYE;
    expect((await api('POST', '/parties', noSlug, { token: owner })).body.party.slug).toBe('new-years-eve-2026');
    expect((await api('POST', '/parties', noSlug, { token: owner })).body.party.slug).toBe('new-years-eve-2026-2');
    await makeParty();
    expect((await api('POST', '/parties', NYE, { token: owner })).body.code).toBe('slug_taken');
    expect(slugify('Fête à la Crème!!')).toBe('fete-a-la-creme');
    expect((await api('POST', '/parties', { name: '***' }, { token: owner })).body.party.slug).toBe('menu');
  });

  it('must be switched off before it can be deleted', async () => {
    const p = await makeParty();
    await setLive(p.id, true);
    expect((await api('DELETE', `/parties/${p.id}`, undefined, { token: owner })).body.code).toBe('live');
    await setLive(p.id, false);
    expect((await api('DELETE', `/parties/${p.id}`, undefined, { token: owner })).status).toBe(200);
    expect((await api('GET', `/parties/${p.id}`, undefined, { token: owner })).status).toBe(404);
  });

  it('rejects bad input', async () => {
    const bad = (extra: Record<string, unknown>) => typeof parsePartyInput({ ...NYE, ...extra });
    expect(bad({})).toBe('object');
    for (const extra of [
      { name: ' \u200b ' }, { slug: 'Has Spaces' }, { slug: '-x' }, { slug: 'a'.repeat(41) }, { theme: 'neon' }, { kind: 'weekday' }, { starts_on: '2026-02-30' },
      { starts_on: '12/31/2026' }, { listed: 'yes' }, { sections: {} }, { sections: [{ name: '', items: [] }] }, { sections: [{ name: 'A' }] },
      { sections: [{ name: 'A', items: [{ slug: 'gimlet' }] }, { name: 'B', items: [{ slug: 'gimlet' }] }] },
      { sections: [{ name: 'A', items: Array.from({ length: MAX_DRINKS + 1 }, (_, i) => ({ slug: `d-${i}` })) }] },
    ]) expect(bad(extra), JSON.stringify(extra).slice(0, 80)).toBe('string');
    const dates = await api('POST', '/parties', { ...NYE, ends_on: '2026-12-30' }, { token: owner });
    expect(dates.body.code).toBe('bad_dates');
    expect(parsePartyInput({ tagline: 'a\u202Eb\n<b>c</b>' })).toEqual({ tagline: 'a b <b>c</b>' });
  });
});
