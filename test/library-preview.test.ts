// The library for someone who isn't signed in: four drinks of the day, whatever is asked for.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { forgetHanging } from '../src/ba';
import { forgetAsked } from '../src/can-make';
import type { Env } from '../src/env';
import { drawPreview } from '../src/library-preview';
import { fromBa } from '../src/views';
import { SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const NOON = '2026-12-30T17:00:00Z';
const GIN = { id: 7, name: 'Gin', in_bar_shelf: true, strength: 40, materialized_path: null, ingredient_parts: [] };
const drink = (id: number, extra: object = {}) => ({
  ...SPEC_COCKTAIL, id, slug: `drink-${id}`, name: `Drink ${id}`, ingredients: [{ ingredient: { id: 7, name: 'Gin' }, amount: 22.5, units: 'ml', optional: false }], ...extra,
});
const LIBRARY = [
  ...Array.from({ length: 130 }, (_, i) => drink(100 + i)), // more than one page of Bar Assistant's
  ...Array.from({ length: 10 }, (_, i) => drink(300 + i, { images: [] })),
  ...Array.from({ length: 10 }, (_, i) => drink(400 + i, { in_bar_shelf: false })),
];

let env: Env;
let bar: any[];
let down: boolean;

async function get(path: string, token?: string) {
  const r = await app.request(`/api/v2${path}`, { headers: { Origin: 'https://streeter.cc', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, env);
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, body: JSON.parse(text) as any };
}
async function login(password: string) {
  const r = await app.request('/api/v2/login', { method: 'POST', headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) }, env);
  return ((await r.json()) as { token: string }).token;
}
const slugs = (r: { body: any }) => r.body.data.map((c: any) => c.slug) as string[];

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOON), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  forgetHanging();
  forgetAsked();
  env = makeEnv();
  bar = LIBRARY;
  down = false;
  vi.stubGlobal('fetch', async (input: string) => {
    if (down) throw new TypeError('offline');
    const url = new URL(input);
    const one = /^\/api\/cocktails\/([\w-]+)$/.exec(url.pathname)?.[1];
    if (one) { // by slug or number, like the real one: "0100" is number 100 there
      const hit = bar.find(d => d.slug === one || d.id === Number(one));
      return hit ? Response.json({ data: hit }) : new Response('{}', { status: 404 });
    }
    const ids = url.searchParams.get('filter[id]')?.split('|');
    const page = Number(url.searchParams.get('page') ?? 1), size = Number(url.searchParams.get('per_page') ?? 24);
    const all = url.pathname === '/api/ingredients' ? [GIN] : url.pathname === '/api/cocktails' ? bar.filter(d => !ids || ids.includes(String(d.id))) : null;
    if (!all) return new Response('{}', { status: 404 });
    return Response.json({ data: all.slice((page - 1) * size, page * size), meta: { current_page: page, last_page: Math.ceil(all.length / size), total: all.length } });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('GET /cocktails without a login', () => {
  it('is four drinks we can make, with a photo, and how many there are', async () => {
    const r = await get('/cocktails');
    expect(r.status).toBe(200);
    expect(r.body.meta).toEqual({ page: 1, last_page: 1, total: 150, preview: true });
    expect(r.body.data).toHaveLength(4);
    expect(r.body.data.every((c: any) => c.in_stock && c.thumb)).toBe(true);
    expect(r.text).not.toMatch(/amount|units|instructions|garnish|glass|method|abv/);
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=300');
  });

  it('stays the same four, whatever is asked for', async () => {
    const four = slugs(await get('/cocktails'));
    for (const q of ['?page=2', '?q=drink-105', '?ingredient=gin', '?in_stock=true', '?sort=-name', '?glass=1&method=1', '?per_page=100']) {
      const r = await get(`/cocktails${q}`);
      expect(slugs(r), q).toEqual(four);
      expect(r.body.meta.total, q).toBe(150);
    }
  });

  it('is a new four the next day, and the bar\'s own clock decides when that is', async () => {
    const four = slugs(await get('/cocktails'));
    vi.setSystemTime(new Date('2026-12-31T04:59:00Z')); // 11:59 PM in Grand Rapids
    expect(slugs(await get('/cocktails'))).toEqual(four);
    vi.setSystemTime(new Date('2026-12-31T05:01:00Z'));
    expect(slugs(await get('/cocktails'))).not.toEqual(four);
  });

  it('tells a login that has ended, so its search doesn\'t get four random drinks for an answer', async () => {
    const token = await login('stf');
    expect(slugs(await get('/cocktails', token))).toHaveLength(24);
    env.STAFF_TOKEN_VERSION = '2';
    for (const dead of [token, 'nonsense']) {
      const r = await get('/cocktails?q=drink-105', dead);
      expect([r.status, r.body.code, r.body.data]).toEqual([401, 'login_required', undefined]);
    }
  });

  it('comes from the saved copy while Bar Assistant is down', async () => {
    const four = slugs(await get('/cocktails'));
    down = true;
    expect(slugs(await get('/cocktails'))).toEqual(four);
    env = makeEnv();
    expect((await get('/cocktails')).status).toBe(502);
  });

  it('works with a small library and an empty one', async () => {
    bar = [drink(1), drink(2, { images: [], in_bar_shelf: false })];
    expect((await get('/cocktails')).body).toMatchObject({ data: [{ slug: 'drink-1' }, { slug: 'drink-2' }], meta: { total: 2, preview: true } });
    bar = [];
    expect((await get('/cocktails')).body).toMatchObject({ data: [], meta: { total: 0, preview: true } });
  });

  it('is the whole library for everyone who signs in', async () => {
    for (const pw of ['cus', 'frd', 'stf', 'own']) {
      const r = await get('/cocktails?page=2', await login(pw));
      expect(slugs(r), pw).toHaveLength(24);
      expect(r.body.meta, pw).toEqual({ page: 2, last_page: 7, total: 150 });
    }
  });
});

describe('GET /cocktails/:slug without a login', () => {
  it('opens a shared link to any drink, but not by its number, so nobody can count through the library', async () => {
    const shared = await get('/cocktails/drink-105');
    expect([shared.status, shared.body.name]).toEqual([200, 'Drink 105']);
    const missing = await get('/cocktails/drink-999');
    for (const number of ['105', '0105', '00000000000105', '105.0', '1e2']) {
      const r = await get(`/cocktails/${number}`);
      expect([r.status, r.text], number).toEqual([404, missing.text]);
    }
    expect((await get('/cocktails/105', await login('cus'))).body.name, 'as before with a login').toBe('Drink 105');
  });

  it('says there is no such drink for the one that is named after a person, until somebody signs in', async () => {
    bar = [...LIBRARY, drink(501, { slug: 'somebodys-ideal-daiquiri-1', name: 'Somebody\'s Ideal Daiquiri' })];
    const missing = await get('/cocktails/drink-999');
    for (const address of ['somebodys-ideal-daiquiri-1', 'Somebodys-Ideal-Daiquiri-1', '501']) {
      const r = await get(`/cocktails/${address}`);
      expect([r.status, r.text, r.headers.get('Cache-Control')], address).toEqual([404, missing.text, missing.headers.get('Cache-Control')]);
    }
    expect((await get('/cocktails/somebodys-ideal-daiquiri-1', 'nonsense')).status, 'a login that is none').toBe(404);
    for (const pw of ['cus', 'frd', 'stf', 'own']) {
      const token = await login(pw);
      expect((await get('/cocktails/somebodys-ideal-daiquiri-1', token)).body.name, pw).toBe('Somebody\'s Ideal Daiquiri');
      expect((await get('/cocktails?per_page=100&page=7', token)).body.data.some((c: any) => c.name.startsWith('Somebody')), pw).toBe(true);
    }
  });
});

describe('the draw', () => {
  const all = LIBRARY.map(fromBa);
  const draw = async (day: string) => (await drawPreview(all, day)).map(c => c.slug);

  it('gives every drink its turn', async () => {
    const seen = new Map<string, number>();
    for (let i = 0; i < 365; i++) {
      const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      for (const slug of await draw(day)) seen.set(slug, (seen.get(slug) ?? 0) + 1);
    }
    expect(seen.size).toBe(130); // those with a photo that we can make
    expect(Math.max(...seen.values())).toBeLessThan(30); // 11 each on average
  });

  it('always has the bar\'s pick, and never the drink that is named after a person', async () => {
    const pick = fromBa(drink(500, { slug: 'the-squirming-coil-1', in_bar_shelf: false, images: [] }));
    const named = fromBa(drink(501, { slug: 'somebodys-ideal-daiquiri-1' }));
    for (let i = 0; i < 365; i++) {
      const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      const four = (await drawPreview([...all, pick, named], day)).map(c => c.slug);
      expect([four[0], four.length, new Set(four).size, four.includes(named.slug)], day).toEqual([pick.slug, 4, 4, false]);
      expect(four.slice(1), 'the others stay the day\'s draw').toEqual((await draw(day)).slice(0, 3));
    }
    expect(await drawPreview([named], '2026-12-31'), 'not even when there is nothing else').toEqual([]);
  });

  it('changes one at most when a drink comes or goes', async () => {
    const before = await draw('2026-12-30');
    const after = (await drawPreview(all.filter(c => c.slug !== before[0]), '2026-12-30')).map(c => c.slug);
    expect(after.slice(0, 3)).toEqual(before.slice(1));
  });
});
