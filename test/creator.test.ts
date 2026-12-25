import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { cleanEdits, publicCreation } from '../src/creator';
import { makeEnv, mockBa } from './helpers';
import type { Env } from '../src/env';

/* eslint-disable @typescript-eslint/no-explicit-any */
const O = 'https://streeter.cc';
const CR = 'https://creator.test';
const CID = '11111111-2222-4333-8444-555555555555';

let env: Env;
let pending: Promise<unknown>[];
let creatorCalls: { url: string; method: string; headers: Headers; body: any }[];
let creatorMode: 'ok' | 'down' | 'limit' | 'access-redirect';
let shelfCalls: number;

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;

function call(method: string, path: string, body?: unknown, o: { token?: string; tab?: string } = {}) {
  const headers: Record<string, string> = { Origin: O, 'Content-Type': 'application/json' };
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  if (o.tab) headers['X-Tab-Key'] = o.tab;
  return app.request(`/api/v2${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env, ctx());
}
async function json(method: string, path: string, body?: unknown, o: { token?: string; tab?: string } = {}) {
  const r = await call(method, path, body, o);
  return { status: r.status, body: await r.json().catch(() => null) as any, headers: r.headers };
}
const login = async (pw: string) => (await json('POST', '/login', { password: pw })).body.token as string;

const RESULT = {
  name: 'Midnight Lime Spritz', description: 'Bright and dry.', glass: 'Flute', method: 'Stir, strain, top with brut.',
  garnish: 'Lime peel', why_it_works: 'Leans on a wine spritz idea.', changes: ['swap strawberry for lime'],
  ingredients: [{ amount: '1', unit: 'oz', item: 'London dry gin' }, { amount: '3', unit: 'oz', item: 'brut sparkling wine' }],
  house_prep: [], riffed_from: { name: 'Strawberry Negroni Spritz', citation: 'Death & Co: Welcome Home, p. 167', book: 'dcwh', page: '167' },
  notes_cited: [{ citation: 'Cocktail Codex, p. 40', note: 'BOOK SUMMARY TEXT' }], abv: 12.8,
  cost_usd: 0, model: 'Qwen4', warnings: [],
};
const FIND_ITEM = { id: CID, kind: 'find', status: 'done', review_status: 'pending', brief: 'boozy but fruity', mode: 'dream',
  created_at: '2026-12-21T02:00:00Z', progress: [{ at: 1, step: 'Done' }], error: null,
  result: { kind: 'find', note: null, cost_usd: 0, picks: [{ recipe_id: 7, name: 'Jungle Bird', book: 'Smuggler\'s Cove', page: 'ch: Jungle Bird',
    citation: 'Smuggler\'s Cove, section "Jungle Bird"', family: 'tiki', ingredients: [{ amount: '1.5', unit: 'oz', item: 'blackstrap rum' }],
    method: 'Shake and strain.', glass: 'Rocks', garnish: 'Pineapple', why: 'Rich and fruity.' }] } };
let findMode = false;
const ITEM = { id: CID, status: 'done', review_status: 'approved', brief: 'guest text', mode: 'shelf', requester_name: 'Mike',
  created_at: '2026-12-20T22:00:00Z', progress: [{ at: 1, step: 'Done' }], error: null, result: RESULT };

beforeEach(async () => {
  env = makeEnv({ CREATOR_URL: CR, CREATOR_TOKEN: 'ct', CREATOR_ACCESS_CLIENT_ID: 'cid', CREATOR_ACCESS_CLIENT_SECRET: 'csec' });
  const ba = mockBa();
  pending = []; creatorCalls = []; creatorMode = 'ok'; shelfCalls = 0; findMode = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(CR)) {
      const headers = new Headers(init?.headers);
      creatorCalls.push({ url, method: init?.method ?? 'GET', headers, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (creatorMode === 'down') throw new Error('offline');
      if (creatorMode === 'access-redirect') return new Response(null, { status: 302, headers: { Location: 'https://x.cloudflareaccess.com' } });
      const path = url.slice(CR.length);
      if (path === '/v1/creations' && init?.method === 'POST') {
        if (creatorMode === 'limit') return Response.json({ detail: 'daily limit of 3 creations reached' }, { status: 429 });
        return Response.json({ id: CID, status: 'queued', queue_position: 1 }, { status: 202 });
      }
      if (path.startsWith(`/v1/creations/${CID}`) && !path.endsWith('/review')) return Response.json(findMode ? FIND_ITEM : ITEM);
      if (path.startsWith('/v1/creations?')) return Response.json({ items: [ITEM] });
      if (path.startsWith('/v1/gallery')) return Response.json({ items: [ITEM] });
      if (path.endsWith('/review')) return Response.json({ ...ITEM, review_status: 'approved' });
      if (path === '/v1/spend') return Response.json({ today_usd: 0 });
      return Response.json({ detail: 'not found' }, { status: 404 });
    }
    if (url.includes('/api/ingredients?')) {
      shelfCalls++;
      return Response.json({ data: [{ name: 'London Dry Gin' }, { name: 'Lime' }], meta: { last_page: 1 } });
    }
    return ba.fn(input, init);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function guestTab() {
  const owner = await login('own');
  await call('POST', '/bar/open', undefined, { token: owner });
  const guest = await login('cus');
  const t = await json('POST', '/tabs', { name: 'Mike' }, { token: guest });
  expect(t.status).toBe(201);
  return { guest, key: t.body.tab_key as string, owner };
}

describe('creator', () => {
  it('is off (503) when not configured', async () => {
    env.CREATOR_URL = undefined;
    expect((await json('GET', '/creator/gallery')).status).toBe(503);
  });

  it('guests need a tab; a tab creates with shelf list and Access + creator headers', async () => {
    const { guest, key } = await guestTab();
    expect((await json('POST', '/creator/creations', { brief: 'something with lime for NYE' }, { token: guest })).status).toBe(401);
    const r = await json('POST', '/creator/creations', { brief: 'something with lime for NYE' }, { token: guest, tab: key });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ id: CID, mode: 'shelf' });
    const sent = creatorCalls.find(x => x.method === 'POST')!;
    expect(sent.headers.get('X-Creator-Token')).toBe('ct');
    expect(sent.headers.get('CF-Access-Client-Id')).toBe('cid');
    expect(sent.body.requester).toMatchObject({ role: 'guest', name: 'Mike' });
    expect(sent.body.requester.id).toMatch(/^tab:/);
    expect(sent.body.shelf).toEqual(['Lime', 'London Dry Gin']);
    expect(sent.body.provider).toBe('default');
  });

  it('validates the brief and blocks non-owners from picking a model', async () => {
    const { guest, key } = await guestTab();
    expect((await json('POST', '/creator/creations', { brief: 'hi' }, { token: guest, tab: key })).status).toBe(400);
    expect((await json('POST', '/creator/creations', { brief: 'x'.repeat(401) }, { token: guest, tab: key })).status).toBe(400);
    expect((await json('POST', '/creator/creations', { brief: 'a smoky rye drink', provider: 'anthropic' }, { token: guest, tab: key })).status).toBe(403);
  });

  it('owner may pick a model and dream mode skips the shelf', async () => {
    const owner = await login('own');
    const r = await json('POST', '/creator/creations', { brief: 'a smoky rye drink', provider: 'anthropic', mode: 'dream' }, { token: owner });
    expect(r.status).toBe(202);
    const sent = creatorCalls.find(x => x.method === 'POST')!;
    expect(sent.body).toMatchObject({ provider: 'anthropic', mode: 'dream', shelf: null });
    expect(sent.body.requester.role).toBe('owner');
    expect(shelfCalls).toBe(0);
  });

  it('only the requester (or owner) can read a creation, and the guest view drops the brief summary text and cost', async () => {
    const { guest, key, owner } = await guestTab();
    await json('POST', '/creator/creations', { brief: 'something with lime for NYE' }, { token: guest, tab: key });
    const mine = await json('GET', `/creator/creations/${CID}`, undefined, { token: guest, tab: key });
    expect(mine.status).toBe(200);
    expect(mine.body.drink.name).toBe('Midnight Lime Spritz');
    expect(mine.body.drink.ingredients[0].amount).toBe('1');
    expect(JSON.stringify(mine.body)).not.toContain('BOOK SUMMARY TEXT');
    expect(mine.body.drink.cost_usd).toBeUndefined();
    const other = await json('POST', '/tabs', { name: 'Josh' }, { token: guest });
    expect((await json('GET', `/creator/creations/${CID}`, undefined, { token: guest, tab: other.body.tab_key })).status).toBe(404);
    const full = await json('GET', `/creator/creations/${CID}`, undefined, { token: owner });
    expect(full.body.full.result.cost_usd).toBe(0);
    expect(full.body.progress).toEqual(['Done']);
    expect(full.body.drink.name).toBe('Midnight Lime Spritz');
    expect(creatorCalls.at(-1)!.url).toContain('full=true');
  });

  it('gallery: public gets names + ingredient names only; friends get specs; never the brief', async () => {
    const pub = await json('GET', '/creator/gallery');
    expect(pub.status).toBe(200);
    expect(pub.body.items[0].ingredients).toEqual(['London dry gin', 'brut sparkling wine']);
    expect(pub.body.items[0].method).toBeUndefined();
    expect(JSON.stringify(pub.body)).not.toContain('guest text');
    expect(JSON.stringify(pub.body)).not.toContain('Mike');
    expect(pub.headers.get('Cache-Control')).toContain('public');
    const friend = await login('frd');
    const spec = await json('GET', '/creator/gallery', undefined, { token: friend });
    expect(spec.body.items[0].method).toBe('Stir, strain, top with brut.');
    expect(spec.headers.get('Cache-Control')).toBe('no-store');
  });

  it('review board and spend are owner-only', async () => {
    const staff = await login('stf');
    const owner = await login('own');
    expect((await json('GET', '/creator/review', undefined, { token: staff })).status).toBe(403);
    expect((await json('GET', '/creator/review', undefined, { token: owner })).status).toBe(200);
    expect((await json('GET', '/creator/spend', undefined, { token: staff })).status).toBe(403);
    // Without a login, or with a revoked one, 401: the site then asks to sign in again.
    env.OWNER_TOKEN_VERSION = '2';
    for (const token of [undefined, owner]) {
      const asked = [json('GET', '/creator/review', undefined, { token }), json('GET', '/creator/spend', undefined, { token }), json('POST', `/creator/creations/${CID}/review`, { action: 'approve' }, { token })];
      expect((await Promise.all(asked)).map(r => [r.status, r.body.code])).toEqual(Array(3).fill([401, 'login_required']));
    }
    env.OWNER_TOKEN_VERSION = undefined;
    const r = await json('POST', `/creator/creations/${CID}/review`, { action: 'approve', edits: { name: ' Lime\u202e Spritz ', bogus: 1 } }, { token: owner });
    expect(r.status).toBe(200);
    const sent = creatorCalls.at(-1)!;
    expect(sent.body.edits).toEqual({ name: 'Lime Spritz' });
    expect((await json('POST', `/creator/creations/${CID}/review`, { action: 'delete' }, { token: owner })).status).toBe(400);
  });

  it('rate limits per requester after validation, so typos and one spammer do not lock out the party', async () => {
    const { guest, key } = await guestTab();
    const keys: string[] = [];
    const limiter = (allow: boolean) => ({ limit: async ({ key: k }: { key: string }) => { keys.push(k); return { success: allow }; } }) as unknown as RateLimit;
    env.CREATOR_LIMITER = limiter(true);
    env.CREATOR_IP_LIMITER = limiter(true);
    expect((await json('POST', '/creator/creations', { brief: 'gin' }, { token: guest, tab: key })).status).toBe(400);
    expect((await json('POST', '/creator/creations', { brief: 'a nice gin sour', provider: 'anthropic' }, { token: guest, tab: key })).status).toBe(403);
    expect(keys).toEqual([]);
    expect((await json('POST', '/creator/creations', { brief: 'a nice gin sour' }, { token: guest, tab: key })).status).toBe(202);
    expect(keys[0]).toMatch(/^creator:tab:/);
    expect(keys[1]).toMatch(/^creator-ip:/);
    env.CREATOR_LIMITER = limiter(false);
    const r = await json('POST', '/creator/creations', { brief: 'a nice gin sour' }, { token: guest, tab: key });
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('rate_limited');
  });

  it('maps creator failures to friendly errors', async () => {
    const { guest, key } = await guestTab();
    creatorMode = 'limit';
    const lim = await json('POST', '/creator/creations', { brief: 'something with lime for NYE' }, { token: guest, tab: key });
    expect(lim.status).toBe(429);
    expect(lim.body.code).toBe('daily_limit');
    creatorMode = 'down';
    expect((await json('GET', '/creator/gallery')).status).toBe(503);
    creatorMode = 'access-redirect';
    const bad = await json('GET', '/creator/gallery');
    expect(bad.status).toBe(502);
    expect(bad.body.error).toBe('The cocktail creator had a problem');
  });

  it('find: passes kind through and returns the book spec unchanged', async () => {
    const { guest, key } = await guestTab();
    const r = await json('POST', '/creator/creations', { brief: 'boozy but fruity', kind: 'find', mode: 'dream' }, { token: guest, tab: key });
    expect(r.status).toBe(202);
    expect(r.body.kind).toBe('find');
    expect(creatorCalls.find(x => x.method === 'POST')!.body.kind).toBe('find');
    findMode = true;
    const got = await json('GET', `/creator/creations/${CID}`, undefined, { token: guest, tab: key });
    expect(got.body.kind).toBe('find');
    expect(got.body.drink).toBeNull();
    expect(got.body.found[0]).toEqual({ name: 'Jungle Bird', citation: 'Smuggler\'s Cove, section "Jungle Bird"', book: "Smuggler's Cove",
      page: 'ch: Jungle Bird', ingredients: [{ amount: '1.5', unit: 'oz', item: 'blackstrap rum' }], method: 'Shake and strain.',
      glass: 'Rocks', garnish: 'Pineapple', why: 'Rich and fruity.' });
  });

  it('cleanEdits and publicCreation helpers', () => {
    expect(cleanEdits({ ingredients: [{ amount: '1', unit: 'oz', item: 'gin' }] })).toBeNull();
    expect(publicCreation(ITEM)).toEqual({ id: CID, name: RESULT.name, description: RESULT.description,
      ingredients: ['London dry gin', 'brut sparkling wine'], glass: 'Flute', riffed_from: { name: RESULT.riffed_from.name, citation: RESULT.riffed_from.citation } });
  });
});
