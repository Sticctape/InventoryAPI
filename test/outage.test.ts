// The homelab is allowed to fail: guests keep the menu, the open sign and ordering.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { BA_TIMING, forgetHanging } from '../src/ba';
import type { Env } from '../src/env';
import { makeEnv, mockBa } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

const O = 'https://streeter.cc';
let env: Env;
let ba: ReturnType<typeof mockBa>;
let hang = false;
const normal = { ...BA_TIMING };

const call = (method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) =>
  app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: O, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
const login = async (pw: string) => ((await (await call('POST', '/login', { password: pw })).json()) as any).token as string;

beforeEach(() => {
  env = makeEnv();
  ba = mockBa();
  hang = false;
  forgetHanging();
  vi.stubGlobal('fetch', (input: any, init?: RequestInit) => {
    if (!hang) return ba.fn(input, init);
    ba.calls.push(String(input));
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); Object.assign(BA_TIMING, normal); });

describe('Bar Assistant is down', () => {
  it('still says the bar is open and still takes a round', async () => {
    const [stf, cus] = [await login('stf'), await login('cus')];
    await call('POST', '/bar/open', undefined, stf);
    await call('GET', '/bar');
    await call('GET', '/menu');
    ba.state.down = true;

    const bar = await call('GET', '/bar');
    expect(bar.status).toBe(200);
    expect(await bar.json()).toMatchObject({ name: 'Streeters', open: true });
    expect((await call('GET', '/menu')).status).toBe(200);
    const { tab_key } = await (await call('POST', '/tabs', { name: 'Mike' }, cus)).json() as any;
    const round = await call('POST', '/rounds', { items: [{ type: 'menu', cocktail: 'final-ward-1' }] }, cus,
      { 'X-Tab-Key': tab_key, 'Idempotency-Key': crypto.randomUUID() });
    expect(round.status).toBe(201);
  });

  it('answers /bar even when there is no saved copy of the bar', async () => {
    ba.state.down = true;
    const r = await call('GET', '/bar');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: null, open: false });
  });
});

describe('Bar Assistant hangs', () => {
  it('gives up after the time limit and serves the saved copy', async () => {
    await call('GET', '/menu');
    hang = true;
    BA_TIMING.timeoutMs = 20;
    const r = await call('GET', '/menu');
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain('Final Ward');
  });

  it('uses saved copies straight away for a while after a time-out', async () => {
    await call('GET', '/menu');
    hang = true;
    BA_TIMING.timeoutMs = 20;
    await call('GET', '/menu');
    const menuCalls = () => ba.calls.filter(u => u.includes('/menu?')).length;
    const tried = menuCalls();
    expect((await call('GET', '/menu')).status).toBe(200);
    expect(menuCalls()).toBe(tried);
  });

  it('one slow search leaves the menu alone', async () => {
    const frd = await login('frd');
    await call('GET', '/menu');
    const menuCalls = () => ba.calls.filter(u => u.includes('/menu?')).length;
    BA_TIMING.noCopyMs = 20;
    hang = true;
    expect((await call('GET', '/cocktails?q=plane', undefined, frd)).status).toBe(502);
    hang = false;
    const tried = menuCalls();
    await call('GET', '/menu');
    expect(menuCalls()).toBe(tried + 1);
  });

  it('waits longer for an answer that has no saved copy', async () => {
    const frd = await login('frd');
    vi.stubGlobal('fetch', (input: any, init?: RequestInit) => new Promise((resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      setTimeout(() => resolve(ba.fn(input, init)), 60);
    }));
    BA_TIMING.timeoutMs = 20;
    expect((await call('GET', '/cocktails?q=ward', undefined, frd)).status).toBe(200);
  });

  it('does not hold up the save of a party that has its drinks already', async () => {
    const own = await login('own');
    const sections = [{ name: 'Toast', items: [{ slug: 'final-ward-1' }] }];
    const { party } = await (await call('POST', '/parties', { name: 'NYE', sections }, own)).json() as any;
    Object.assign(BA_TIMING, { timeoutMs: 20, noCopyMs: 2000 });
    hang = true;
    const t = Date.now();
    expect((await call('PATCH', `/parties/${party.id}`, { version: party.version, tagline: 'Midnight', sections }, own)).status).toBe(200);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it('a search that works does not send guests back to waiting for a menu that hangs', async () => {
    const frd = await login('frd');
    await call('GET', '/menu');
    BA_TIMING.timeoutMs = 20;
    hang = true;
    await call('GET', '/menu');
    hang = false;
    expect((await call('GET', '/cocktails?q=plane', undefined, frd)).status).toBe(200);
    const tried = ba.calls.length;
    expect((await call('GET', '/menu')).status).toBe(200);
    expect(ba.calls.slice(tried).filter(u => u.includes('/menu?'))).toEqual([]);
  });

  it('still shows the bottles page', async () => {
    const own = await login('own');
    const list = vi.fn(async (_url: string, init?: RequestInit) => (hang
      ? new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
      : Response.json({ data: [{ id: 1, name: 'Gin' }], meta: { last_page: 1 } })));
    vi.stubGlobal('fetch', list);
    expect((await call('GET', '/bottles', undefined, own)).status).toBe(200);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 10 * 60_000);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    BA_TIMING.timeoutMs = 20;
    hang = true;
    list.mockClear();
    const r = await call('GET', '/bottles', undefined, own);
    expect(r.status).toBe(200);
    expect(list).toHaveBeenCalled();
    expect(await r.json()).toMatchObject({ stock_checked: false });
  });
});

it('keeps a good answer when the copy for later is refused', async () => {
  const refuse = async () => { throw new Error('Too many subrequests.'); };
  vi.stubGlobal('caches', { default: { match: refuse, put: refuse } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const r = await call('GET', '/menu');
  expect(r.status).toBe(200);
  expect(JSON.stringify(await r.json())).toContain('Final Ward');
});
