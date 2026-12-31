// The library's "Random" sort: every drink once, in an order that holds while somebody pages through it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { forgetHanging } from '../src/ba';
import { forgetAsked } from '../src/can-make';
import type { Env } from '../src/env';
import { shuffle } from '../src/shuffle';
import { SPEC_COCKTAIL, makeEnv } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const GIN = { id: 7, name: 'Gin', in_bar_shelf: true, strength: 40, materialized_path: null, ingredient_parts: [] };
const drink = (id: number, extra: object = {}) => ({
  ...SPEC_COCKTAIL, id, slug: `drink-${id}`, name: `Drink ${id}`, ingredients: [{ ingredient: { id: 7, name: 'Gin' }, amount: 22.5, units: 'ml', optional: false }], ...extra,
});
const LIBRARY = [
  ...Array.from({ length: 90 }, (_, i) => drink(100 + i)),
  ...Array.from({ length: 40 }, (_, i) => drink(300 + i, { name: `Sour ${i}`, in_bar_shelf: false })), // on both of Bar Assistant's pages
];

let env: Env;
let bar: any[];
let down: boolean;
let asked: URL[];

async function get(path: string, token?: string) {
  const r = await app.request(`/api/v2${path}`, { headers: { Origin: 'https://streeter.cc', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, env);
  return { status: r.status, headers: r.headers, body: await r.json() as any };
}
async function login(password: string) {
  const r = await app.request('/api/v2/login', { method: 'POST', headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) }, env);
  return ((await r.json()) as { token: string }).token;
}
const slugs = (r: { body: any }) => r.body.data.map((c: any) => c.slug) as string[];
/** Every page, the way the site asks for them. */
async function deal(token: string, seed: string, filters = '') {
  const out: string[] = [];
  for (let page = 1, last = 1; page <= last; page++) {
    const r = await get(`/cocktails?sort=random&seed=${seed}${filters}&page=${page}`, token);
    expect([r.status, r.body.meta.page]).toEqual([200, page]);
    last = r.body.meta.last_page;
    out.push(...slugs(r));
  }
  return out;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  forgetHanging();
  forgetAsked();
  env = makeEnv();
  bar = LIBRARY;
  down = false;
  asked = [];
  vi.stubGlobal('fetch', async (input: string) => {
    if (down) throw new TypeError('offline');
    const url = new URL(input);
    asked.push(url);
    const p = url.searchParams;
    const ids = p.get('filter[id]')?.split('|');
    const page = Number(p.get('page') ?? 1), size = Number(p.get('per_page') ?? 24);
    const all = url.pathname === '/api/ingredients' ? [GIN]
      : bar.filter(d => (!ids || ids.includes(String(d.id))) && d.name.toLowerCase().includes((p.get('filter[name]') ?? '').toLowerCase()));
    return Response.json({ data: all.slice((page - 1) * size, page * size), meta: { current_page: page, last_page: Math.ceil(all.length / size) || 1, total: all.length } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('GET /cocktails?sort=random', () => {
  it('has every drink once over all pages, for every login', async () => {
    for (const pw of ['cus', 'frd', 'stf', 'own']) {
      const token = await login(pw);
      const r = await get('/cocktails?sort=random&seed=abc', token);
      expect(r.body.meta, pw).toEqual({ page: 1, last_page: 6, total: 130 });
      expect(r.body.data, pw).toHaveLength(24);
      const all = await deal(token, 'abc');
      expect(all, pw).toHaveLength(130);
      expect([...all].sort(), pw).toEqual(LIBRARY.map(d => d.slug).sort());
      expect(all, pw).not.toEqual(LIBRARY.map(d => d.slug));
    }
  });

  it('is the same order for the same seed and another for the next', async () => {
    const token = await login('frd');
    const one = await deal(token, 'one');
    expect(await deal(token, 'one')).toEqual(one);
    expect(await deal(token, 'two')).not.toEqual(one);
  });

  it('is a new order every time without a seed, and nobody keeps that answer', async () => {
    const token = await login('cus');
    const [a, b] = [await get('/cocktails?sort=random', token), await get('/cocktails?sort=random', token)];
    expect(slugs(a)).not.toEqual(slugs(b));
    expect(a.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await get('/cocktails?sort=random&seed=abc', token)).headers.get('Cache-Control')).toBe('private, max-age=300');
    expect((await get('/cocktails?sort=random&seed=abc', await login('frd'))).headers.get('Cache-Control'), 'with recipes').toBe('private, no-store');
  });

  it('shuffles only what the search and the filters leave', async () => {
    const token = await login('cus');
    const all = await deal(token, 'abc');
    const sours = await deal(token, 'abc', '&q=sour');
    expect(sours).toHaveLength(40);
    expect(sours, 'in the order they have in the whole library').toEqual(all.filter(s => s.startsWith('drink-3')));
    const makeable = await deal(token, 'abc', '&in_stock=true');
    expect(makeable).toEqual(all.filter(s => !s.startsWith('drink-3')));
    expect((await get('/cocktails?sort=random&seed=abc&q=nothing', token)).body).toEqual({ data: [], meta: { page: 1, last_page: 1, total: 0 } });
  });

  it('leaves the rest where it is when a drink comes or goes in between', async () => {
    const token = await login('frd');
    const before = await deal(token, 'abc');
    bar = [drink(500), ...LIBRARY.filter(d => d.slug !== before[3])];
    const after = await deal(token, 'abc');
    expect(after).toContain('drink-500');
    expect(after.filter(s => s !== 'drink-500')).toEqual(before.filter(s => s !== before[3]));
  });

  it('gives the last page for a page there isn\'t', async () => {
    const token = await login('cus');
    const last = await get('/cocktails?sort=random&seed=abc&page=6', token);
    expect((await get('/cocktails?sort=random&seed=abc&page=99', token)).body).toEqual(last.body);
    expect((await get('/cocktails?sort=random&seed=abc&page=-1', token)).body.meta.page).toBe(1);
  });

  it('keeps going from the saved copy while Bar Assistant is down', async () => {
    const token = await login('cus');
    const order = await deal(token, 'abc');
    expect(await deal(token, 'abc', '&q=sour')).toHaveLength(40);
    down = true;
    expect(await deal(token, 'abc')).toEqual(order);
    expect((await get('/cocktails?sort=random&seed=abc&q=sour', token)).status, 'a search has no copy').toBe(502);
  });

  it('shows no recipe to a guest', async () => {
    const guest = await get('/cocktails?sort=random&seed=abc', await login('cus'));
    expect(JSON.stringify(guest.body)).not.toMatch(/amount|units|instructions|garnish|glass|method|abv/);
    const friend = await get('/cocktails?sort=random&seed=abc', await login('frd'));
    expect(friend.body.data[0].ingredients[0]).toMatchObject({ amount: 22.5 });
  });

  it('is still the four of the day without a login', async () => {
    const four = slugs(await get('/cocktails'));
    for (const seed of ['abc', 'def']) expect(slugs(await get(`/cocktails?sort=random&seed=${seed}`))).toEqual(four);
  });

  it('doesn\'t touch the other sorts, a seed or not', async () => {
    const token = await login('frd');
    await get('/cocktails?sort=-abv&page=2&seed=abc', token);
    const url = asked.find(u => u.pathname === '/api/cocktails' && u.searchParams.get('per_page') === '24')!;
    expect([url.searchParams.get('sort'), url.searchParams.get('page'), url.searchParams.has('seed')]).toEqual(['-abv', '2', false]);
  });
});

it('is an even shuffle: every drink is as likely in every place', async () => {
  const N = 12, ROUNDS = 6000;
  const drinks = Array.from({ length: N }, (_, id) => ({ id }));
  const seen = Array.from({ length: N }, () => new Array<number>(N).fill(0));
  for (let seed = 0; seed < ROUNDS; seed++) (await shuffle(drinks, String(seed))).forEach((d, place) => { seen[d.id]![place]!++; });
  const expected = ROUNDS / N;
  const chi2 = seen.flat().reduce((sum, n) => sum + (n - expected) ** 2 / expected, 0);
  // 121 degrees of freedom: a fair shuffle stays under 175 in 999 of 1000 cases. The seeds are fixed, so this can't fail by chance.
  expect(chi2).toBeLessThan(175);
});
