import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { KIOSK_MAX_WAITING, KIOSK_TTL_MS, MAX_KIOSKS } from '../src/kiosk';
import { pruneOld } from '../src/pos';
import { makeEnv, mockBa } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const DRINK = { type: 'menu', cocktail: 'final-ward-1' };

let env: Env;
let ntfy: string[];
let pending: Promise<unknown>[];
let staff: string;
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;
const count = (table: string) => (raw().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n;

async function api(method: string, path: string, o: { body?: unknown; token?: string; kiosk?: string; idem?: string } = {}) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: {
      Origin: 'https://streeter.cc', 'Content-Type': 'application/json',
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.kiosk ? { 'X-Kiosk-Key': o.kiosk } : {}), ...(o.idem ? { 'Idempotency-Key': o.idem } : {}),
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  }, env, ctx());
  while (pending.length) await Promise.all(pending.splice(0));
  return { status: r.status, body: await r.json() as any };
}
const login = async (password: string) => (await api('POST', '/login', { body: { password } })).body.token as string;
const setUp = async () => { const r = await api('POST', '/kiosks', { token: staff }); return { id: r.body.kiosk.id as string, key: r.body.kiosk_key as string }; };
const order = (kiosk: string, name: unknown, items: unknown[] = [DRINK], idem: string = crypto.randomUUID()) => api('POST', '/kiosk/rounds', { kiosk, idem, body: { name, items } });
const queue = async () => (await api('GET', '/queue?v=2', { token: staff })).body.open as any[];

beforeEach(async () => {
  pending = [];
  ntfy = [];
  env = makeEnv({ NTFY_URL: 'https://ntfy.test/bar' } as Partial<Env>);
  const ba = mockBa();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith('https://ntfy.test')) { ntfy.push(String(init?.body)); return new Response('{}'); }
    return ba.fn(input, init);
  });
  staff = await login('stf');
  await api('POST', '/bar/open', { token: staff });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('setting one up', () => {
  it('takes a staff login', async () => {
    expect((await api('POST', '/kiosks')).status).toBe(401);
    for (const pw of ['cus', 'frd']) {
      const token = await login(pw);
      for (const [m, p] of [['POST', '/kiosks'], ['GET', '/kiosks'], ['DELETE', '/kiosks/x']] as const) expect((await api(m, p, { token })).status).toBe(403);
    }
    expect((await api('POST', '/kiosks', { token: await login('own') })).status).toBe(201);
  });

  it('at most five are on at a time', async () => {
    for (let n = 0; n < MAX_KIOSKS; n++) await setUp();
    const sixth = await api('POST', '/kiosks', { token: staff });
    expect(sixth.status).toBe(409);
    expect(sixth.body.code).toBe('too_many_kiosks');
    const { kiosks } = (await api('GET', '/kiosks', { token: staff })).body;
    await api('DELETE', `/kiosks/${kiosks[0].id}`, { token: staff });
    expect((await api('POST', '/kiosks', { token: staff })).status).toBe(201);
  });

  it('keeps only a hash of the key, and the list never shows it', async () => {
    const { id, key } = await setUp();
    expect(JSON.stringify(raw().prepare('SELECT * FROM kiosks').all())).not.toContain(key);
    const list = (await api('GET', '/kiosks', { token: staff })).body.kiosks;
    expect(list).toEqual([{ id, created_at: expect.any(String), expires_at: expect.any(String) }]);
  });
});

describe('ordering', () => {
  it('two guests in a row get their own tabs, marked as kiosk', async () => {
    const { key } = await setUp();
    const a = await order(key, '  Mike ');
    const b = await order(key, 'Ann', [DRINK, { ...DRINK, notes: 'No nuts' }]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const [mike, ann] = await queue();
    expect(mike.tab).toMatchObject({ name: 'Mike', kiosk: true, drinks_tonight: 1 });
    expect(ann.tab).toMatchObject({ name: 'Ann', kiosk: true, drinks_tonight: 2 });
    expect(mike.tab.id).not.toBe(ann.tab.id);
    expect(ann.items[1].notes).toBe('No nuts');
    expect(count('tab_keys')).toBe(0);
    expect(ntfy[0]).toContain(`Mike #${mike.tab.code} (kiosk): Final Ward`);
  });

  it('a retry gets the same round, also when both arrive together', async () => {
    const { key } = await setUp();
    const first = await order(key, 'Mike', [DRINK], 'same-key-1');
    const again = await order(key, 'Mike', [DRINK], 'same-key-1');
    expect(again.status).toBe(200);
    expect(again.body.round.id).toBe(first.body.round.id);
    const [x, y] = await Promise.all([order(key, 'Ann', [DRINK], 'same-key-2'), order(key, 'Ann', [DRINK], 'same-key-2')]);
    expect(x.body.round.id).toBe(y.body.round.id);
    expect(count('rounds')).toBe(2);
    expect(count('tabs')).toBe(2);
  });

  it('a retry gets its round whatever the body says by then', async () => {
    const { key } = await setUp();
    const first = await order(key, 'Mike', [DRINK], 'same-key-3');
    for (const [name, items] of [['', [DRINK]], ['Someone else', []], ['Mike', [{ type: 'custom', custom: { bartenders_choice: true } }]]] as [unknown, unknown[]][]) {
      const again = await order(key, name, items, 'same-key-3');
      expect(again.status).toBe(200);
      expect(again.body.round.id).toBe(first.body.round.id);
    }
    expect((await queue())[0].tab.name).toBe('Mike');
    expect(count('tabs')).toBe(1);
  });

  it('a refused order goes through with the same key once it is put right', async () => {
    const { key } = await setUp();
    expect((await order(key, '', [DRINK], 'same-key-4')).body.code).toBe('bad_request');
    await api('POST', '/bar/pause', { token: staff, body: { paused: true } });
    expect((await order(key, 'Mike', [DRINK], 'same-key-4')).body.code).toBe('paused');
    await api('POST', '/bar/pause', { token: staff, body: { paused: false } });
    expect((await order(key, 'Mike', [DRINK], 'same-key-4')).status).toBe(201);
    expect(count('tabs')).toBe(1);
    expect(count('rounds')).toBe(1);
  });

  it('the same Idempotency-Key on two kiosks is two rounds', async () => {
    const [a, b] = [await setUp(), await setUp()];
    expect((await order(a.key, 'Mike', [DRINK], 'same-key-1')).status).toBe(201);
    expect((await order(b.key, 'Ann', [DRINK], 'same-key-1')).status).toBe(201);
    expect(count('tabs')).toBe(2);
  });

  it('refuses the same things as a phone, and leaves no tab behind', async () => {
    const { key } = await setUp();
    const custom = { type: 'custom', custom: { bartenders_choice: true } };
    for (const [name, items] of [['', [DRINK]], [7, [DRINK]], ['Mike', []], ['Mike', [custom]], ['Mike', Array(7).fill(DRINK)]] as [unknown, unknown[]][]) {
      expect((await order(key, name, items)).body.code).toBe('bad_request');
    }
    expect((await api('POST', '/kiosk/rounds', { kiosk: key, body: { name: 'Mike', items: [DRINK] } })).body.code).toBe('idempotency_key_required');
    expect((await order(key, 'Mike', [{ type: 'menu', cocktail: 'nope' }])).body).toMatchObject({ code: 'unavailable', items: [0] });
    await api('POST', '/menu/86', { token: staff, body: { slug: 'final-ward-1', out: true } });
    expect((await order(key, 'Mike')).body.code).toBe('unavailable');
    await api('POST', '/bar/pause', { token: staff, body: { paused: true, message: 'Back in 10' } });
    expect((await order(key, 'Mike')).body).toMatchObject({ code: 'paused', message: 'Back in 10' });
    await api('POST', '/bar/close', { token: staff });
    expect((await order(key, 'Mike')).body.code).toBe('closed');
    expect(count('tabs')).toBe(0);
  });

  it('drops the tab when saving the round fails, and a retry still works', async () => {
    const { key } = await setUp();
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = (async () => { throw new Error('D1 is having a moment'); }) as typeof env.DB.batch;
    expect((await order(key, 'Mike', [DRINK], 'same-key-5')).status).toBe(500);
    expect(count('tabs')).toBe(0);
    env.DB.batch = batch;
    expect((await order(key, 'Mike', [DRINK], 'same-key-5')).status).toBe(201);
    expect(count('tabs')).toBe(1);
  });

  it('drops the tab when the bar closes in the middle of an order', async () => {
    const { key } = await setUp();
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = (async (stmts: any) => { raw().exec("UPDATE bar_sessions SET closed_at = 'now'"); return batch(stmts); }) as typeof env.DB.batch;
    expect((await order(key, 'Mike')).body.code).toBe('closed');
    expect(count('tabs')).toBe(0);
  });

  it('stops taking orders while too many kiosk drinks wait untouched, and a retry still gets its round', async () => {
    const { key } = await setUp();
    const six = Array(6).fill(DRINK);
    for (let n = 0; n < KIOSK_MAX_WAITING / 6; n++) expect((await order(key, `Guest ${n}`, six, `waiting-${n}`)).status).toBe(201);
    const refused = await order(key, 'One more');
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('too_many_open');
    expect(count('tabs')).toBe(KIOSK_MAX_WAITING / 6);
    expect((await order(key, 'Guest 0', six, 'waiting-0')).status).toBe(200);
    // A phone is not held up by it, and the kiosk is free again once the bar starts on something.
    const guest = await login('cus');
    const tab = (await api('POST', '/tabs', { token: guest, body: { name: 'Phone' } })).body;
    const phone = await app.request('/api/v2/rounds', {
      method: 'POST', body: JSON.stringify({ items: [DRINK] }),
      headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', Authorization: `Bearer ${guest}`, 'X-Tab-Key': tab.tab_key, 'Idempotency-Key': 'phone-key-1' },
    }, env, ctx());
    expect(phone.status).toBe(201);
    raw().exec("UPDATE items SET status = 'making' WHERE id = (SELECT i.id FROM items i JOIN tabs t ON t.id = i.tab_id WHERE t.kiosk = 1 LIMIT 1)");
    expect((await order(key, 'One more')).status).toBe(201);
  });

  it('opens the tab again when it went away before the round was saved', async () => {
    const { key } = await setUp();
    const batch = env.DB.batch.bind(env.DB);
    let first = true;
    env.DB.batch = (async (stmts: any) => { if (first) { first = false; raw().exec('DELETE FROM tabs'); } return batch(stmts); }) as typeof env.DB.batch;
    const r = await order(key, 'Mike');
    expect(r.status).toBe(201);
    expect(r.body.round.tab).toMatchObject({ name: 'Mike', kiosk: true });
    expect([count('tabs'), count('rounds'), ntfy.length]).toEqual([1, 1, 1]);
  });

  it('is limited per kiosk', async () => {
    const seen: string[] = [];
    env.ORDER_LIMITER = { limit: async ({ key }: { key: string }) => { seen.push(key); return { success: false }; } } as unknown as RateLimit;
    const { id, key } = await setUp();
    expect((await order(key, 'Mike')).status).toBe(429);
    expect(seen).toEqual([`kiosk:${id}`]);
  });
});

describe('the key does nothing else', () => {
  it('every other route sees a signed-out visitor', async () => {
    const { key } = await setUp();
    expect((await api('GET', '/me', { kiosk: key })).body.role).toBeNull();
    for (const [m, p] of [['GET', '/queue?v=2'], ['GET', '/rounds/mine'], ['POST', '/rounds'], ['POST', '/tabs'], ['GET', '/tabs'], ['GET', '/kiosks'],
      ['POST', '/kiosks'], ['POST', '/bar/close'], ['GET', '/stats/nights'], ['GET', '/bottles']] as const) {
      expect([p, (await api(m, p, { kiosk: key, ...(m === 'POST' ? { body: {} } : {}) })).status]).toEqual([p, 401]);
    }
    // Not as a login token either.
    expect((await api('GET', '/queue?v=2', { token: key })).status).toBe(401);
    expect(JSON.stringify((await api('GET', '/menu', { kiosk: key })).body)).not.toMatch(/"(amount|units|instructions|garnish)"/);
  });

  it('and a login is not a kiosk key', async () => {
    expect((await api('GET', '/kiosk', { token: staff })).body.code).toBe('kiosk_off');
    expect((await order('x'.repeat(43), 'Mike')).body.code).toBe('kiosk_off');
  });
});

describe('ending it', () => {
  it('works for four hours and more without a login, then stops by itself', async () => {
    const { key } = await setUp();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5 * 3600_000);
    const r = await api('GET', '/kiosk', { kiosk: key });
    expect(r.body).toMatchObject({ kiosk: { id: expect.any(String) }, bar: { open: true, paused: false, eighty_six: [] } });
    expect((await order(key, 'Mike')).status).toBe(201);
    vi.setSystemTime(Date.now() + KIOSK_TTL_MS);
    expect((await api('GET', '/kiosk', { kiosk: key })).body.code).toBe('kiosk_off');
    expect((await order(key, 'Mike')).status).toBe(401);
    await pruneOld(env);
    expect(count('kiosks')).toBe(0);
  });

  it('staff switch one off from the queue, and the other stays on', async () => {
    const [a, b] = [await setUp(), await setUp()];
    expect((await api('DELETE', `/kiosks/${a.id}`, { token: staff })).status).toBe(200);
    expect((await api('DELETE', `/kiosks/${a.id}`, { token: staff })).status).toBe(404);
    expect((await order(a.key, 'Mike')).body.code).toBe('kiosk_off');
    expect((await order(b.key, 'Mike')).status).toBe(201);
  });

  it('leaving on the tablet takes the staff or owner password', async () => {
    const { key } = await setUp();
    for (const password of ['cus', 'frd', 'nope', '', undefined]) {
      expect((await api('POST', '/kiosk/leave', { kiosk: key, body: { password } })).body.code).toBe('bad_password');
    }
    expect((await api('GET', '/kiosk', { kiosk: key })).status).toBe(200);
    expect((await api('POST', '/kiosk/leave', { kiosk: key, body: { password: 'stf' } })).body).toEqual({ ok: true });
    expect((await api('GET', '/kiosk', { kiosk: key })).status).toBe(401);
    expect((await api('POST', '/kiosk/leave', { body: { password: 'stf' } })).status).toBe(401);
  });
});
