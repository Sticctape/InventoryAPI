import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { KIOSK_MAX_WAITING, KIOSK_PIN_TTL_MS, KIOSK_TTL_MS, MAX_KIOSKS, PIN_TRIES, PIN_TRIES_MAX, PIN_WAIT_MS } from '../src/kiosk';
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
const setUp = async (pin?: string) => { const r = await api('POST', '/kiosks', { token: staff, ...(pin ? { body: { pin } } : {}) }); return { id: r.body.kiosk.id as string, key: r.body.kiosk_key as string }; };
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
    expect(list).toEqual([{ id, created_at: expect.any(String), expires_at: expect.any(String), pin: false }]);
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

describe('the PIN', () => {
  const PIN = '4071';
  const unlock = (kiosk: string, pin: unknown = PIN) => api('POST', '/kiosk/unlock', { kiosk, body: { pin } });
  const newPin = (kiosk: string, password: unknown, pin: unknown) => api('POST', '/kiosk/pin', { kiosk, body: { password, pin } });
  const works = async (token: string) => (await api('GET', '/queue?v=2', { token })).status === 200;

  it('opens the queue on its own tablet, as staff', async () => {
    const { key } = await setUp(PIN);
    const r = await unlock(key);
    expect(r).toMatchObject({ status: 200, body: { role: 'staff', token: expect.any(String) } });
    expect(await works(r.body.token)).toBe(true);
    expect((await api('POST', '/bar/pause', { token: r.body.token, body: { paused: true } })).status).toBe(200);
    // Also when the owner set it up: the owner's own pages stay shut.
    const own = (await api('POST', '/kiosks', { token: await login('own'), body: { pin: PIN } })).body.kiosk_key;
    const byOwner = await unlock(own);
    expect(byOwner.body.role).toBe('staff');
    expect((await api('GET', '/stats/nights', { token: byOwner.body.token })).status).toBe(403);
  });

  it('is worth nothing without the tablet, or on another one', async () => {
    const { key } = await setUp(PIN);
    const other = await setUp('8362');
    const none = await setUp();
    expect((await api('POST', '/kiosk/unlock', { body: { pin: PIN } })).body.code).toBe('kiosk_off');
    expect((await unlock('x'.repeat(43))).body.code).toBe('kiosk_off');
    expect((await api('POST', '/login', { body: { password: PIN } })).status).toBe(401);
    expect((await unlock(other.key)).body.code).toBe('bad_pin');
    expect((await unlock(none.key)).body.code).toBe('pin_off');
    expect((await unlock(key)).status).toBe(200);
  });

  it('has to be four digits that are not the first thing a guest tries', async () => {
    const start = (pin: unknown) => api('POST', '/kiosks', { token: staff, body: { pin } });
    for (const pin of ['', '123', '12345', '12a4', 4071, {}]) expect([pin, (await start(pin)).body.code]).toEqual([pin, 'bad_request']);
    for (const pin of ['0000', '7777', '1234', '0123', '6789', '4321', '9876']) expect([pin, (await start(pin)).body.code]).toEqual([pin, 'easy_pin']);
    for (const pin of ['1357', '1122', '8901', null]) expect([pin, (await start(pin)).status]).toEqual([pin, 201]);
    const { key } = await setUp(PIN);
    expect((await newPin(key, 'stf', '1111')).body.code).toBe('easy_pin');
    expect((await unlock(key, 4071)).body.code).toBe('bad_request');
  });

  it('is nowhere in the database or in an answer', async () => {
    const { key } = await setUp(PIN);
    await unlock(key, '9999');
    const rows = raw().prepare('SELECT * FROM kiosks').all() as any[];
    expect(rows[0].pin_code).toMatch(/^[0-9a-f]{40}$/);
    expect(rows[0].pin_staff).toMatch(/^[0-9a-f]{40}$/);
    for (const r of [await api('GET', '/kiosk', { kiosk: key }), await api('GET', '/kiosks', { token: staff })]) {
      expect(JSON.stringify(r.body)).not.toMatch(/pin_|[0-9a-f]{40}/);
      expect(JSON.stringify(r.body)).toContain('"pin":true');
    }
  });

  it('waits a minute after five wrong ones, and is off after twenty', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { key } = await setUp(PIN);
    for (let n = 1; n < PIN_TRIES; n++) expect((await unlock(key, '9999')).body.code).toBe('bad_pin');
    expect((await unlock(key, '9999')).body.code).toBe('pin_wait');
    // The right one has to wait too, or the wait would tell a guesser something.
    expect(await unlock(key)).toMatchObject({ status: 429, body: { code: 'pin_wait' } });
    vi.setSystemTime(Date.now() + PIN_WAIT_MS);
    expect((await unlock(key)).status).toBe(200);

    // The right one starts the count again.
    for (let n = 1; n < PIN_TRIES_MAX; n++) {
      expect([n, (await unlock(key, '9999')).body.code]).toEqual([n, n % PIN_TRIES ? 'bad_pin' : 'pin_wait']);
      if (n % PIN_TRIES === 0) vi.setSystemTime(Date.now() + PIN_WAIT_MS);
    }
    expect((await unlock(key, '9999')).body.code).toBe('pin_off');
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    expect((await unlock(key)).body.code).toBe('pin_off');
    // Guests can still order, and the staff password brings it back.
    expect((await api('GET', '/kiosk', { kiosk: key })).status).toBe(200);
    expect((await newPin(key, 'stf', '5190')).status).toBe(200);
    expect((await unlock(key, '5190')).status).toBe(200);
  });

  it('many wrong ones at once count one by one', async () => {
    const { key } = await setUp(PIN);
    const all = await Promise.all(Array.from({ length: 30 }, (_, n) => unlock(key, String(5000 + n * 7))));
    expect(all.filter(r => r.body.code === 'bad_pin')).toHaveLength(PIN_TRIES - 1);
    expect(all.filter(r => r.body.code === 'pin_wait')).toHaveLength(30 - PIN_TRIES + 1);
  });

  it('one tablet that is being guessed at does not lock another', async () => {
    const [a, b] = [await setUp(PIN), await setUp(PIN)];
    for (let n = 0; n < PIN_TRIES; n++) await unlock(a.key, '9999');
    expect((await unlock(a.key)).body.code).toBe('pin_wait');
    expect((await unlock(b.key)).status).toBe(200);
  });

  it('the staff or owner password gives a tablet a PIN, or a new one', async () => {
    const { key } = await setUp();
    for (const password of ['cus', 'frd', 'nope', '', undefined]) expect((await newPin(key, password, PIN)).body.code).toBe('bad_password');
    expect((await api('POST', '/kiosk/pin', { body: { password: 'stf', pin: PIN } })).body.code).toBe('kiosk_off');
    expect((await unlock(key)).body.code).toBe('pin_off');
    const r = await newPin(key, 'own', PIN);
    expect(r.body.role).toBe('staff');
    expect(await works(r.body.token)).toBe(true);
    expect((await newPin(key, 'stf', '5190')).status).toBe(200);
    expect((await unlock(key)).body.code).toBe('bad_pin');
    expect((await unlock(key, '5190')).status).toBe(200);
  });

  it('passwords typed here count as sign-in tries', async () => {
    const { key } = await setUp(PIN);
    const seen: string[] = [];
    env.LOGIN_LIMITER = { limit: async ({ key: k }: { key: string }) => { seen.push(k); return { success: false }; } } as unknown as RateLimit;
    expect((await newPin(key, 'stf', '5190')).status).toBe(429);
    expect((await unlock(key)).status).toBe(200);
    expect(seen).toEqual(['login:unknown']);
  });

  it('switching the tablet off ends the login it opened, and only that one', async () => {
    const [a, b] = [await setUp(PIN), await setUp(PIN)];
    const [x, y] = [(await unlock(a.key)).body.token, (await unlock(b.key)).body.token];
    await api('DELETE', `/kiosks/${a.id}`, { token: staff });
    expect(await works(x)).toBe(false);
    expect((await api('GET', '/me', { token: x })).body.role).toBeNull();
    expect((await api('POST', '/queue/ticket', { token: x })).status).toBe(401);
    expect(await works(y)).toBe(true);
    expect(await works(staff)).toBe(true);
    // A tablet can switch itself off with the login it opened.
    expect((await api('DELETE', `/kiosks/${b.id}`, { token: y })).status).toBe(200);
    expect(await works(y)).toBe(false);
  });

  it('a new staff password, or signing all staff out, ends the PIN', async () => {
    for (const change of [{ STAFF_PASSWORD: 'stf2' }, { STAFF_TOKEN_VERSION: '2' }]) {
      const { key } = await setUp(PIN);
      const was = { ...env };
      Object.assign(env, change);
      expect((await unlock(key)).body.code).toBe('pin_off');
      expect((await newPin(key, env.STAFF_PASSWORD, PIN)).status).toBe(200);
      expect((await unlock(key)).status).toBe(200);
      env = was;
    }
  });

  it('keeps the tablet set up for as long as it is used', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { key } = await setUp(PIN);
    const plain = await setUp();
    const on = async (k: string) => (await api('GET', '/kiosk', { kiosk: k })).status === 200;
    for (let week = 0; week < 20; week++) {
      vi.setSystemTime(Date.now() + 7 * 24 * 3600_000);
      expect(await on(key)).toBe(true);
    }
    expect(await on(plain.key)).toBe(false);
    vi.setSystemTime(Date.now() + KIOSK_PIN_TTL_MS + 1);
    expect(await on(key)).toBe(false);
    expect((await unlock(key)).body.code).toBe('kiosk_off');
  });

  it('is written down once a day, not with every look', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { key } = await setUp(PIN);
    const expires = () => (raw().prepare('SELECT expires_at FROM kiosks').get() as any).expires_at as number;
    const first = expires();
    vi.setSystemTime(Date.now() + 23 * 3600_000);
    await api('GET', '/kiosk', { kiosk: key });
    expect(expires()).toBe(first);
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    await api('GET', '/kiosk', { kiosk: key });
    expect(expires()).toBe(Date.now() + KIOSK_PIN_TTL_MS);
  });
});
