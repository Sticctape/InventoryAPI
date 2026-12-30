import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { fromBa } from '../src/views';
import { SPEC_COCKTAIL, makeEnv, mockBa } from './helpers';
import type { Env } from '../src/env';

const O = 'https://streeter.cc';
let env: Env;
let ba: ReturnType<typeof mockBa>;

function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  return app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: O, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
}

async function login(pw: string) {
  const r = await call('POST', '/login', { password: pw });
  return (await r.json()) as { role: string; token: string };
}

beforeEach(() => {
  env = makeEnv();
  ba = mockBa();
  vi.stubGlobal('fetch', ba.fn);
});
afterEach(() => vi.unstubAllGlobals());

describe('auth', () => {
  it('returns the role for each password and rejects bad ones', async () => {
    expect((await login('own')).role).toBe('owner');
    expect((await login('frd')).role).toBe('friend');
    expect((await login('cus')).role).toBe('customer');
    expect((await call('POST', '/login', { password: 'nope' })).status).toBe(401);
  });

  it('rejects a token whose payload was edited', async () => {
    const { token } = await login('cus');
    const [h, , s] = token.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ sub: 'owner', exp: 9e9, v: '1' })).toString('base64url')}.${s}`;
    expect((await call('GET', '/me', undefined, forged)).status).toBe(200);
    expect(await (await call('GET', '/me', undefined, forged)).json()).toEqual({ role: null });
  });

  it('revokes a role when its token version changes', async () => {
    const { token } = await login('cus');
    env.CUSTOMER_TOKEN_VERSION = '2';
    expect(await (await call('GET', '/me', undefined, token)).json()).toEqual({ role: null });
  });

  it('lets nobody keep a copy of an answer unless the route says so', async () => {
    const cc = async (method: string, path: string, body?: unknown, token?: string, headers?: Record<string, string>) =>
      (await call(method, path, body, token, headers)).headers.get('Cache-Control');
    const { token } = await login('cus');
    expect(await cc('POST', '/login', { password: 'own' })).toBe('no-store'); // holds the token
    expect(await cc('GET', '/me', undefined, token)).toBe('no-store');
    expect(await cc('HEAD', '/me', undefined, token)).toBe('no-store');
    expect(await cc('POST', '/queue/ticket', undefined, token)).toBe('no-store');
    expect(await cc('GET', '/shelf')).toBe('no-store');
    expect(await cc('GET', '/shelf', undefined, token)).toBe('no-store');
    expect(await cc('GET', '/nope')).toBe('no-store');
    expect(await cc('GET', '/me', undefined, undefined, { Origin: 'https://evil.test' })).toBe('no-store');
    // Unchanged: what may be cached, and the preflight, which has its own max-age.
    expect(await cc('GET', '/menu')).toBe('public, max-age=15');
    expect(await cc('HEAD', '/menu')).toBe('public, max-age=15');
    expect(await cc('GET', '/cocktails')).toBe('public, max-age=300');
    expect(await cc('GET', '/cocktails', undefined, token)).toBe('private, max-age=300');
    const preflight = await call('OPTIONS', '/me', undefined, undefined, { 'Access-Control-Request-Method': 'GET' });
    expect([preflight.status, preflight.headers.get('Cache-Control'), preflight.headers.get('Access-Control-Max-Age')]).toEqual([204, null, '600']);
  });

  it('blocks disallowed origins', async () => {
    expect((await call('GET', '/me', undefined, undefined, { Origin: 'https://evil.test' })).status).toBe(403);
  });
});

describe('Bar Assistant reads', () => {
  it('strips specs for the public and guests', async () => {
    const guest = await login('cus');
    for (const token of [undefined, guest.token]) {
      const body = await (await call('GET', '/cocktails/final-ward-1', undefined, token)).json() as Record<string, unknown>;
      expect(body.name).toBe('Final Ward');
      expect(body.instructions).toBeUndefined();
      expect(body.glass).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('22.5');
      expect(JSON.stringify(body)).not.toContain('dilution');
      expect(body.ingredients).toEqual([{ name: 'Rye', optional: false }, { name: 'Green Chartreuse', optional: false }]);
    }
    const r = await call('GET', '/cocktails/final-ward-1');
    expect(r.headers.get('Cache-Control')).toContain('public');
  });

  it('gives friends full specs, never cached publicly', async () => {
    const { token } = await login('frd');
    const r = await call('GET', '/cocktails/final-ward-1', undefined, token);
    const body = await r.json() as Record<string, any>;
    expect(body.instructions).toBe('Shake hard.');
    expect(body.ingredients[0].amount).toBe(22.5);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('gives the method dilution to spec roles only, on every route that returns cocktails', async () => {
    const find = async (path: string, token?: string) => JSON.stringify(await (await call('GET', path, undefined, token)).json());
    const paths = ['/cocktails/final-ward-1', '/cocktails', '/menu'];
    const guest = await login('cus');
    for (const path of paths) {
      expect(await find(path)).not.toContain('dilution');
      expect(await find(path, guest.token)).not.toContain('dilution');
      for (const pw of ['frd', 'stf', 'own']) {
        expect(await find(path, (await login(pw)).token)).toContain('"dilution_percentage":25');
      }
    }
  });

  it('builds the menu and the cocktail list', async () => {
    const menu = await (await call('GET', '/menu')).json() as any;
    expect(menu.categories[0].items[0].cocktail.name).toBe('Final Ward');
    expect(menu.categories[0].items[0].cocktail.instructions).toBeUndefined();
    expect(menu.categories).toHaveLength(1);
    expect(menu.categories[0].items.map((i: any) => i.name)).toEqual(['Final Ward']);
    const { token } = await login('cus');
    const list = await (await call('GET', '/cocktails?q=ward&sort=name&tag=1;drop&evil=1', undefined, token)).json() as any;
    expect(list.data).toHaveLength(1);
    expect(list.data[0].tags).toEqual(['sour', 'herbal']);
    const asked = ba.calls.filter(u => u.includes('filter%5Bname%5D=ward'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toContain('evil');
    expect(asked[0]).not.toContain('tag_id');
  });

  it('serves the last good menu when the homelab is down', async () => {
    await call('GET', '/menu');
    ba.state.down = true;
    const r = await call('GET', '/menu');
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).categories[0].name).toBe('Tonight');
  });

  it('never serves cocktails from another bar', async () => {
    expect((await call('GET', '/cocktails/secret-2')).status).toBe(404);
  });

  it('exposes only display fields of the bar', async () => {
    const bar = await (await call('GET', '/bar')).json() as any;
    expect(bar.name).toBe('Streeters');
    expect(JSON.stringify(bar)).not.toContain('SECRET');
  });

  it('returns 502 with no detail when BA is down and nothing is cached', async () => {
    ba.state.down = true;
    const r = await call('GET', '/menu');
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: 'Bar data temporarily unavailable' });
  });
});

describe('bar', () => {
  it('only staff can open it', async () => {
    const owner = (await login('own')).token;
    const guest = (await login('cus')).token;
    expect((await call('POST', '/bar/open', undefined, guest)).status).toBe(403);
    expect((await call('POST', '/bar/open')).status).toBe(401);
    expect((await call('POST', '/bar/open', undefined, owner)).status).toBe(200);
    expect(((await (await call('GET', '/bar')).json()) as any).open).toBe(true);
  });

  it('no longer has the old /orders endpoints', async () => {
    const owner = (await login('own')).token;
    expect((await call('POST', '/orders', { name: 'A', cocktail: 'final-ward-1' }, owner)).status).toBe(404);
    expect((await call('GET', '/orders/mine', undefined, owner)).status).toBe(404);
  });
});

it("reads Bar Assistant's HTML-escaped texts as plain text, once", () => {
  const c = fromBa({ ...SPEC_COCKTAIL, description: 'Cody&#039;s &quot;house&quot; pour', garnish: 'Orange &amp; clove', instructions: 'Stir &lt; 30 s. &amp;lt;b&amp;gt;' });
  expect([c.description, c.garnish, c.instructions]).toEqual([`Cody's "house" pour`, 'Orange & clove', 'Stir < 30 s. &lt;b&gt;']);
  expect(fromBa({ ...SPEC_COCKTAIL, description: "Cody's & co", garnish: null })).toMatchObject({ description: "Cody's & co", garnish: null });
});

describe('fromBa dilution', () => {
  it('passes a sane percentage and nulls anything else', () => {
    const at = (method: unknown) => fromBa({ ...SPEC_COCKTAIL, method }).dilution_percentage;
    expect(at({ name: 'Build', dilution_percentage: 0 })).toBe(0);
    expect(at({ name: 'Shake', dilution_percentage: 25 })).toBe(25);
    for (const bad of [null, 'Shake', { name: 'Shake' }, { dilution_percentage: '25' }, { dilution_percentage: -5 }, { dilution_percentage: 400 }]) {
      expect(at(bad)).toBeNull();
    }
  });
});
