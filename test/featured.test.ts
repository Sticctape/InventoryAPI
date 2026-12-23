import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { addDays, barToday } from '../src/featured';
import { OTHER_BAR_COCKTAIL, SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const drink = (id: number, slug: string, name: string, extra = {}) => ({ ...SPEC_COCKTAIL, id, slug, name, images: [], ...extra });

let env: Env;
let bar: any[];
let down: boolean;
let owner: string;

async function api(method: string, path: string, body?: unknown, token?: string) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text) as any, text };
}
const login = async (password: string) => (await api('POST', '/login', { password })).body.token as string;
const add = (slug: string, starts_on: string, blurb?: string) => api('POST', '/featured', { slug, starts_on, blurb }, owner);
const now = async (token?: string) => (await api('GET', '/featured', undefined, token)).body.featured;
const at = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2027-01-04T17:00:00Z'); // noon on a Monday in Grand Rapids
  down = false;
  bar = [SPEC_COCKTAIL, drink(44, 'gimlet', 'Gimlet'), drink(45, 'corpse-reviver', 'Corpse Reviver', { in_bar_shelf: false })];
  env = makeEnv();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (down) return new Response('bad gateway', { status: 502 });
    const url = new URL(String(input));
    if (url.pathname === '/api/cocktails') {
      const ids = url.searchParams.get('filter[id]')!.split('|');
      return Response.json({ data: bar.filter(c => ids.includes(String(c.id))) });
    }
    // Like Bar Assistant, the detail route also sees the owner's other bar.
    const one = [...bar, OTHER_BAR_COCKTAIL].find(c => url.pathname === `/api/cocktails/${c.slug}`);
    return one ? Response.json({ data: one }) : new Response('{}', { status: 404 });
  });
  owner = await login('own');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('dates', () => {
  it('follows the bar\'s clock, not UTC', () => {
    expect(barToday(new Date('2027-01-05T04:59:00Z'))).toBe('2027-01-04');
    expect(barToday(new Date('2027-01-05T05:00:00Z'))).toBe('2027-01-05');
    expect(barToday(new Date('2027-07-05T04:00:00Z'))).toBe('2027-07-05');
    expect(addDays('2027-02-26', 3)).toBe('2027-03-01');
  });
});

describe('the featured spot', () => {
  it('is empty by default, runs for seven days, then empties again', async () => {
    expect(await now()).toBeNull();
    expect((await add('gimlet', '2027-01-05', 'Cold and sharp.')).status).toBe(201);
    expect(await now()).toBeNull();
    at('2027-01-05T05:00:00Z');
    expect(await now()).toMatchObject({ blurb: 'Cold and sharp.', cocktail: { name: 'Gimlet' } });
    at('2027-01-12T04:59:00Z');
    expect((await now()).cocktail.name).toBe('Gimlet');
    at('2027-01-12T05:00:00Z');
    expect(await now()).toBeNull();
  });

  it('hands over early when the next drink starts within the week', async () => {
    await add('gimlet', '2027-01-04');
    const r = await add(SPEC_COCKTAIL.slug, '2027-01-08');
    expect(r.body.entries.map((e: any) => [e.name, e.status, e.ends_on])).toEqual([
      ['Gimlet', 'live', '2027-01-07'], ['Final Ward', 'upcoming', '2027-01-14'],
    ]);
    expect(r.body.next_open).toBe('2027-01-15');
    at('2027-01-08T17:00:00Z');
    expect((await now()).cocktail.name).toBe('Final Ward');
  });

  it('keeps amounts and method from the public and guests, and shows friends the spec', async () => {
    await add('gimlet', '2027-01-04');
    for (const token of [undefined, await login('cus')]) {
      const { text } = await api('GET', '/featured', undefined, token);
      expect(text).toContain('Gimlet');
      expect(text).not.toMatch(/"(amount|amount_max|units|instructions|garnish|method|glass|abv|starts_on|id)"|ba\.test/);
    }
    expect((await now(await login('frd'))).cocktail.ingredients[0].amount).toBe(22.5);
  });

  it('still shows the saved drink, without specs, when Bar Assistant is down', async () => {
    await add('gimlet', '2027-01-04');
    down = true;
    const { status, body, text } = await api('GET', '/featured');
    expect(status).toBe(200);
    expect(body.featured.cocktail.name).toBe('Gimlet');
    expect(text).not.toContain('"amount"');
  });

  it('empties when the drink is deleted from the bar, and tells the owner', async () => {
    await add('gimlet', '2027-01-04');
    bar = bar.filter(c => c.slug !== 'gimlet');
    expect(await now()).toBeNull();
    expect((await api('GET', '/featured/schedule', undefined, owner)).body.entries[0]).toMatchObject({ name: 'Gimlet', missing: true, in_stock: null });
  });
});

describe('the schedule', () => {
  it('is owner only', async () => {
    await add('gimlet', '2027-01-04');
    for (const [password, status] of [[null, 401], ['cus', 403], ['frd', 403], ['stf', 403]] as const) {
      const token = password ? await login(password) : undefined;
      expect((await api('GET', '/featured/schedule', undefined, token)).status).toBe(status);
      expect((await api('POST', '/featured', { slug: 'gimlet', starts_on: '2027-02-01' }, token)).status).toBe(status);
      expect((await api('DELETE', '/featured/whatever', undefined, token)).status).toBe(status);
    }
  });

  it('starts today, and suggests the first day after everything queued', async () => {
    const empty = await api('GET', '/featured/schedule', undefined, owner);
    expect(empty.body).toMatchObject({ today: '2027-01-04', next_open: '2027-01-04', entries: [] });
    expect((await add('gimlet', '2027-01-04')).body.next_open).toBe('2027-01-11');
  });

  it('warns about a drink that is out of stock', async () => {
    expect((await add('corpse-reviver', '2027-01-04')).body.entries[0]).toMatchObject({ in_stock: false, missing: false });
  });

  it('refuses a taken date, a week that is over, bad input and drinks outside the bar', async () => {
    await add('gimlet', '2027-01-04');
    expect((await add('final-ward-1', '2027-01-04')).body.code).toBe('date_taken');
    expect((await add('gimlet', '2026-12-28')).body.code).toBe('past');
    expect((await add('gimlet', '2026-12-29')).status).toBe(201);
    expect((await add('gimlet', '2027-02-30')).body.code).toBe('bad_request');
    expect((await api('POST', '/featured', { slug: 'gimlet' }, owner)).body.code).toBe('bad_request');
    expect((await add('no-such-drink', '2027-02-01')).body.code).toBe('unknown_drink');
    expect((await add('secret-2', '2027-02-01')).body.code).toBe('unknown_drink');
  });

  it('changes only the fields sent, and cleans the text', async () => {
    const id = (await add('gimlet', '2027-01-04', 'Old')).body.entries[0].id;
    const r = await api('PATCH', `/featured/${id}`, { blurb: '  <b>New</b>\u202E  text ' }, owner);
    expect(r.body.entries[0]).toMatchObject({ slug: 'gimlet', starts_on: '2027-01-04', blurb: '<b>New</b> text' });
    down = true;
    expect((await api('PATCH', `/featured/${id}`, { starts_on: '2027-01-05' }, owner)).status).toBe(200);
    expect((await api('PATCH', `/featured/${id}`, { slug: 'final-ward-1' }, owner)).body.code).toBe('library_unavailable');
    down = false;
    expect((await api('PATCH', `/featured/${id}`, { slug: 'final-ward-1' }, owner)).body.entries[0].name).toBe('Final Ward');
  });

  it('removes a drink', async () => {
    const id = (await add('gimlet', '2027-01-04')).body.entries[0].id;
    expect((await api('DELETE', `/featured/${id}`, undefined, owner)).body.entries).toEqual([]);
    expect(await now()).toBeNull();
    expect((await api('DELETE', `/featured/${id}`, undefined, owner)).status).toBe(404);
  });

  it('keeps the last eight that ran', async () => {
    for (let week = 0; week < 11; week++) {
      at(`${addDays('2027-01-04', week * 7)}T17:00:00Z`);
      owner = await login('own'); // logins expire long before eleven weeks
      await add('gimlet', addDays('2027-01-04', week * 7));
    }
    const { entries } = (await api('GET', '/featured/schedule', undefined, owner)).body;
    expect(entries.map((e: any) => e.status)).toEqual([...Array(8).fill('past'), 'live']);
  });
});
