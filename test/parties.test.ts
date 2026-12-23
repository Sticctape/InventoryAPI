import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { MAX_DRINKS, parsePartyInput, slugify } from '../src/parties';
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
    expect((await api('POST', '/parties', { name: '***' }, { token: owner })).body.party.slug).toBe('party');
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
      { name: ' \u200b ' }, { slug: 'Has Spaces' }, { slug: '-x' }, { slug: 'a'.repeat(41) }, { theme: 'neon' }, { starts_on: '2026-02-30' },
      { starts_on: '12/31/2026' }, { listed: 'yes' }, { sections: {} }, { sections: [{ name: '', items: [] }] }, { sections: [{ name: 'A' }] },
      { sections: [{ name: 'A', items: [{ slug: 'gimlet' }] }, { name: 'B', items: [{ slug: 'gimlet' }] }] },
      { sections: [{ name: 'A', items: Array.from({ length: MAX_DRINKS + 1 }, (_, i) => ({ slug: `d-${i}` })) }] },
    ]) expect(bad(extra), JSON.stringify(extra).slice(0, 80)).toBe('string');
    const dates = await api('POST', '/parties', { ...NYE, ends_on: '2026-12-30' }, { token: owner });
    expect(dates.body.code).toBe('bad_dates');
    expect(parsePartyInput({ tagline: 'a\u202Eb\n<b>c</b>' })).toEqual({ tagline: 'a b <b>c</b>' });
  });
});
