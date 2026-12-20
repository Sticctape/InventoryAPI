import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { b64url } from '../src/auth';
import { runPosCron, runScheduled, POS_CRON } from '../src/cron';
import { STAFF_TRANSITIONS, type ItemStatus } from '../src/pos';
import { customSummary } from '../src/pos-notify';
import { fakePrice } from '../src/receipt';
import { csvCell } from '../src/stats';
import { TAB_CODE_ALPHABET } from '../src/tabs';
import { cleanText } from '../src/text';
import { isAllowedPushEndpoint } from '../src/webpush';
import { makeEnv, mockBa } from './helpers';
import type { Env } from '../src/env';

/* eslint-disable @typescript-eslint/no-explicit-any */
const O = 'https://streeter.cc';
const NTFY = 'https://ntfy.test/streeters';
const SLUG = 'final-ward-1';

let env: Env;
let ba: ReturnType<typeof mockBa>;
let pending: Promise<unknown>[];
let hubCalls: { url: string; body: any }[];
let ntfyCalls: { headers: Headers; body: string }[];
let pushCalls: string[];
let baWrites: { url: string; init?: RequestInit }[];
let baWriteMode: 'ok' | 'reject' | 'down';

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
async function settle() { while (pending.length) await Promise.all(pending.splice(0)); }
const raw = () => (env.DB as unknown as { raw: DatabaseSync }).raw;

interface Opts { token?: string; tab?: string; headers?: Record<string, string>; rawBody?: string }
function call(method: string, path: string, body?: unknown, o: Opts = {}) {
  const headers: Record<string, string> = { Origin: O, 'Content-Type': 'application/json', ...o.headers };
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  if (o.tab) headers['X-Tab-Key'] = o.tab;
  return app.request(`/api/v2${path}`, { method, headers, body: o.rawBody ?? (body === undefined ? undefined : JSON.stringify(body)) }, env, ctx());
}
async function json(method: string, path: string, body?: unknown, o: Opts = {}) {
  const r = await call(method, path, body, o);
  return { status: r.status, body: await r.json().catch(() => null) as any, headers: r.headers };
}
async function login(pw: string) {
  return ((await (await call('POST', '/login', { password: pw })).json()) as { token: string }).token;
}
async function newTab(token: string, name = 'Mike', pin?: string) {
  const r = await json('POST', '/tabs', { name, ...(pin ? { pin } : {}) }, { token });
  expect(r.status).toBe(201);
  return { tab: r.body.tab, key: r.body.tab_key as string };
}
let idem = 0;
const menuItem = (extra: Record<string, unknown> = {}) => ({ type: 'menu', cocktail: SLUG, ...extra });
const customItem = (extra: Record<string, unknown> = {}) => ({ type: 'custom', custom: { base: 'mezcal', vibes: ['smoky'], strength: 'strong', avoid: 'egg', description: 'something smoky', bartenders_choice: false, no_alcohol: false, ...extra } });
function order(token: string, key: string, items: unknown[], idemKey = `key-${++idem}-abcdef`) {
  return json('POST', '/rounds', { items }, { token, tab: key, headers: { 'Idempotency-Key': idemKey } });
}
const hubEvents = () => hubCalls.map(h => h.body);
function setItem(id: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  raw().prepare(`UPDATE items SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...(keys.map(k => fields[k]) as never[]), id);
}
const itemRow = (id: string) => raw().prepare('SELECT * FROM items WHERE id = ?').get(id) as any;

async function useVapid() {
  const vkp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']) as CryptoKeyPair;
  Object.assign(env, {
    VAPID_PUBLIC_KEY: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', vkp.publicKey) as ArrayBuffer)),
    VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', vkp.privateKey) as JsonWebKey).d!,
    VAPID_SUBJECT: 'mailto:test@example.com',
  });
}
async function pushSub(endpoint: string) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const p256dh = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer));
  return { endpoint, keys: { p256dh, auth: b64url(crypto.getRandomValues(new Uint8Array(16))) } };
}

let owner: string;
let staff: string;
let guest: string;

beforeEach(async () => {
  env = makeEnv({
    QUEUE_HUB: { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init?: RequestInit) => {
      hubCalls.push({ url, body: JSON.parse(String(init?.body ?? 'null')) });
      return Response.json({ sent: 1 });
    } }) } as unknown as DurableObjectNamespace,
    NTFY_URL: NTFY,
  });
  ba = mockBa();
  pending = []; hubCalls = []; ntfyCalls = []; pushCalls = []; baWrites = []; baWriteMode = 'ok';
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === NTFY) { ntfyCalls.push({ headers: new Headers(init?.headers), body: String(init?.body) }); return new Response('{}'); }
    if (isAllowedPushEndpoint(url)) { pushCalls.push(url); return new Response('', { status: 201 }); }
    const h = new Headers(init?.headers);
    if (h.get('Authorization') === 'Bearer ba-write') {
      baWrites.push({ url, init });
      if (baWriteMode === 'down') throw new Error('down');
      if (h.get('Bar-Assistant-Bar-Id') !== '2') return new Response('{}', { status: 403 });
      if (init?.method === 'POST' && url === 'https://ba.test/api/cocktails') {
        if (baWriteMode === 'reject') return Response.json({ message: 'The instructions field is required.' }, { status: 422 });
        return new Response(null, { status: 201, headers: { Location: '/api/cocktails/smoky-riff-2' } });
      }
      if (url === 'https://ba.test/api/cocktails/smoky-riff-2') return Response.json({ data: { id: 777, slug: 'smoky-riff-2' } });
      return new Response('{}', { status: 404 });
    }
    return ba.fn(input, init);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  owner = await login('own');
  staff = await login('stf');
  guest = await login('cus');
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

const openBar = () => call('POST', '/bar/open', undefined, { token: owner });

// ---------------------------------------------------------------------------

describe('text sanitizing', () => {
  it('trims, strips controls and invisible characters, caps by characters', () => {
    expect(cleanText('  a\u0000b\nc\u202Ed\u200B  ', 40)).toBe('a b c d');
    expect(cleanText('\u{1F378}'.repeat(5), 3)).toBe('\u{1F378}'.repeat(3));
    expect(cleanText(42, 10)).toBe('');
  });
});

describe('tabs', () => {
  it('creates a tab with a 4-char code and a key stored only as a hash', async () => {
    expect((await json('POST', '/tabs', { name: 'Mike' })).body.code).toBe('login_required');
    const r = await json('POST', '/tabs', { name: '  Mi\u0007ke <b>' + 'x'.repeat(60), pin: '1234' }, { token: guest });
    expect(r.status).toBe(201);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.body.tab_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const t = r.body.tab;
    expect(t.name).toBe(('Mi ke <b>' + 'x'.repeat(60)).slice(0, 40));
    expect([...t.code].every((ch: string) => TAB_CODE_ALPHABET.includes(ch))).toBe(true);
    expect(t).toMatchObject({ has_pin: true, banned: false, drinks_tonight: 0 });
    const dump = JSON.stringify(raw().prepare('SELECT * FROM tab_keys').all()) + JSON.stringify(raw().prepare('SELECT * FROM tabs').all());
    expect(dump).not.toContain(r.body.tab_key);
    expect(dump).not.toContain('1234');
    expect((await json('POST', '/tabs', { name: ' \u0000 ' }, { token: guest })).status).toBe(400);
    expect((await json('POST', '/tabs', { name: 'A', pin: '12a4' }, { token: guest })).status).toBe(400);
  });

  it('needs a valid key for /tabs/me; survives a new login; forget drops only this device', async () => {
    const { key, tab } = await newTab(guest);
    expect((await json('GET', '/tabs/me', undefined, { token: guest })).body.code).toBe('tab_required');
    expect((await json('GET', '/tabs/me', undefined, { token: guest, tab: 'x'.repeat(43) })).status).toBe(401);
    expect((await json('GET', '/tabs/me', undefined, { tab: key })).body.code).toBe('login_required');
    const relogin = await login('cus');
    expect((await json('GET', '/tabs/me', undefined, { token: relogin, tab: key })).body.tab.id).toBe(tab.id);

    const p = await json('PATCH', '/tabs/me', { name: 'Michael', pin: '4321' }, { token: guest, tab: key });
    expect(p.body.tab).toMatchObject({ name: 'Michael', has_pin: true });
    expect((await json('PATCH', '/tabs/me', { pin: null }, { token: guest, tab: key })).body.tab.has_pin).toBe(false);
    expect((await json('PATCH', '/tabs/me', { name: '' }, { token: guest, tab: key })).status).toBe(400);

    expect((await json('POST', '/tabs/me/forget', undefined, { token: guest, tab: key })).status).toBe(200);
    expect((await json('GET', '/tabs/me', undefined, { token: guest, tab: key })).status).toBe(401);
  });

  it('recovers with code + PIN, adds a key, and locks out after 5 wrong PINs per hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { key, tab } = await newTab(guest, 'Mike', '2468');
    const noPin = await newTab(guest, 'Nopin');
    expect((await json('POST', '/tabs/recover', { code: noPin.tab.code, pin: '0000' }, { token: guest })).body.code).toBe('bad_pin');
    expect((await json('POST', '/tabs/recover', { code: tab.code, pin: '24' }, { token: guest })).status).toBe(400);

    const ok = await json('POST', '/tabs/recover', { code: `#${tab.code.toLowerCase()}`, pin: '2468' }, { token: guest });
    expect(ok.status).toBe(200);
    expect(ok.body.tab.id).toBe(tab.id);
    expect(ok.body.tab_key).not.toBe(key);
    expect((await json('GET', '/tabs/me', undefined, { token: guest, tab: key })).status).toBe(200); // old device keeps its key

    for (let i = 0; i < 5; i++) {
      expect((await json('POST', '/tabs/recover', { code: tab.code, pin: '1111' }, { token: guest })).body.code).toBe('bad_pin');
    }
    const locked = await json('POST', '/tabs/recover', { code: tab.code, pin: '2468' }, { token: guest });
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('locked');
    vi.setSystemTime(Date.now() + 3600_001);
    expect((await json('POST', '/tabs/recover', { code: tab.code, pin: '2468' }, { token: guest })).status).toBe(200);
  });

  it('per-IP limits apply to tab creation and PIN recovery', async () => {
    env.TAB_LIMITER = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    env.PIN_LIMITER = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    expect((await json('POST', '/tabs', { name: 'A' }, { token: guest })).status).toBe(429);
    expect((await json('POST', '/tabs/recover', { code: 'ABCD', pin: '1234' }, { token: guest })).status).toBe(429);
  });

  it('owner lists, renames, bans, merges and deletes tabs', async () => {
    await openBar();
    const a = await newTab(guest, 'Al');
    const b = await newTab(guest, 'Bo');
    expect((await json('GET', '/tabs', undefined, { token: staff })).status).toBe(403);
    expect((await json('GET', '/tabs?q=al', undefined, { token: owner })).body.tabs.map((t: any) => t.name)).toEqual(['Al']);
    expect((await json('GET', `/tabs?q=${b.tab.code}`, undefined, { token: owner })).body.tabs[0].id).toBe(b.tab.id);

    await order(guest, a.key, [menuItem()]);
    expect((await json('PATCH', `/tabs/${a.tab.id}`, { name: 'Alan', banned: true }, { token: owner })).body.tab).toMatchObject({ name: 'Alan', banned: true });
    const banned = await order(guest, a.key, [menuItem()]);
    expect(banned.status).toBe(403);
    expect(banned.body.code).toBe('tab_banned');
    await json('PATCH', `/tabs/${a.tab.id}`, { banned: false }, { token: owner });

    expect((await json('POST', `/tabs/${a.tab.id}/merge`, { into: a.tab.id }, { token: owner })).status).toBe(400);
    const merged = await json('POST', `/tabs/${a.tab.id}/merge`, { into: b.tab.id }, { token: owner });
    expect(merged.body.tab).toMatchObject({ id: b.tab.id, drinks_tonight: 1 });
    expect((await json('GET', '/tabs/me', undefined, { token: guest, tab: a.key })).body.tab.id).toBe(b.tab.id); // keys moved
    expect((await json('GET', '/rounds/mine', undefined, { token: guest, tab: b.key })).body.open).toHaveLength(1);

    expect((await json('DELETE', `/tabs/${b.tab.id}`, undefined, { token: owner })).status).toBe(200);
    for (const t of ['tabs', 'tab_keys', 'rounds', 'items', 'item_events']) {
      expect((raw().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n).toBe(0);
    }
    expect((await json('GET', '/tabs/me', undefined, { token: guest, tab: b.key })).status).toBe(401);
  });
});

describe('rounds', () => {
  it('rejects when closed, paused, 86d or unavailable, in that order', async () => {
    const { key } = await newTab(guest);
    expect((await order(guest, key, [menuItem()])).body.code).toBe('closed');
    await openBar();
    await json('POST', '/bar/pause', { paused: true, message: 'Backed up, 5 min' }, { token: staff });
    const paused = await order(guest, key, [menuItem()]);
    expect(paused.status).toBe(409);
    expect(paused.body).toMatchObject({ code: 'paused', message: 'Backed up, 5 min' });
    expect((await json('GET', '/bar')).body).toMatchObject({ open: true, paused: true, pause_message: 'Backed up, 5 min', eighty_six: [] });
    await json('POST', '/bar/pause', { paused: false }, { token: staff });

    const bar = await json('POST', '/menu/86', { slug: SLUG, out: true }, { token: staff });
    expect(bar.body.eighty_six).toEqual([SLUG]);
    const menu = await json('GET', '/menu');
    expect(menu.body.categories[0].items[0]).toMatchObject({ slug: SLUG, eighty_six: true });
    const out = await order(guest, key, [customItem(), menuItem(), menuItem({ cocktail: 'not-on-menu' })]);
    expect(out.status).toBe(409);
    expect(out.body).toMatchObject({ code: 'unavailable', items: [1, 2], names: ['Final Ward', 'not-on-menu'] });
    await json('POST', '/menu/86', { slug: SLUG, out: false }, { token: staff });
    expect((await order(guest, key, [menuItem()])).status).toBe(201);
  });

  it('validates the body and requires an Idempotency-Key', async () => {
    await openBar();
    const { key } = await newTab(guest);
    const noKey = await json('POST', '/rounds', { items: [menuItem()] }, { token: guest, tab: key });
    expect(noKey.body.code).toBe('idempotency_key_required');
    expect((await order(guest, key, [])).status).toBe(400);
    expect((await order(guest, key, Array(7).fill(menuItem()))).status).toBe(400);
    expect((await order(guest, key, [{ type: 'custom', custom: { vibes: ['weird'] } }])).status).toBe(400);
    expect((await order(guest, key, [{ type: 'custom', custom: {} }])).status).toBe(400);
    expect((await order(guest, key, [{ type: 'wine' }])).status).toBe(400);
  });

  it('creates a round, notifies once, and returns the original for a repeated key', async () => {
    await openBar();
    const { key, tab } = await newTab(guest);
    const r = await order(guest, key, [menuItem({ for_name: 'Sue', notes: 'less\nsweet' }), menuItem(), customItem()], 'same-key-123');
    expect(r.status).toBe(201);
    const round = r.body.round;
    expect(round.tab).toEqual({ id: tab.id, name: 'Mike', code: tab.code, drinks_tonight: 3 });
    expect(round.items.map((i: any) => [i.type, i.cocktail_name, i.status, i.version])).toEqual([
      ['menu', 'Final Ward', 'received', 1], ['menu', 'Final Ward', 'received', 1], ['custom', 'Custom request', 'received', 1],
    ]);
    expect(round.items[0]).toMatchObject({ for_name: 'Sue', notes: 'less sweet', rating: 0, messages: [], id: expect.stringMatching(/^[A-F0-9]{10}$/) });
    expect(round.items[2].custom).toEqual({ base: 'mezcal', vibes: ['smoky'], strength: 'strong', avoid: 'egg', description: 'something smoky', bartenders_choice: false, no_alcohol: false });

    const again = await order(guest, key, [menuItem()], 'same-key-123');
    expect(again.status).toBe(200);
    expect(again.body.round.id).toBe(round.id);
    expect(again.body.round.items).toHaveLength(3);

    await call('POST', '/bar/close', { open_items: 'cancel' }, { token: owner });
    expect((await order(guest, key, [menuItem()], 'same-key-123')).status).toBe(200); // retry after close still answers

    await settle();
    expect(ntfyCalls).toHaveLength(1);
    expect(ntfyCalls[0]!.body.split('\n')[0]).toBe(`Mike #${tab.code}: 2x Final Ward, Custom (mezcal, smoky, strong)`);
    expect(ntfyCalls[0]!.headers.get('Priority')).toBe('high');
    expect(ntfyCalls[0]!.headers.get('Tags')).toContain('sparkles');
    expect(hubEvents().filter(e => e.type === 'round.created')).toHaveLength(1);
  });

  it('two parallel submits with the same key make one round', async () => {
    await openBar();
    const { key } = await newTab(guest);
    const [a, b] = await Promise.all([order(guest, key, [menuItem()], 'parallel-key'), order(guest, key, [menuItem()], 'parallel-key')]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.round.id).toBe(b.body.round.id);
    expect((raw().prepare('SELECT COUNT(*) AS n FROM items').get() as any).n).toBe(1);
  });

  it('a plain round gets a normal-priority ntfy', async () => {
    await openBar();
    const { key } = await newTab(guest, 'Al');
    await order(guest, key, [menuItem()]);
    await settle();
    expect(ntfyCalls[0]!.headers.get('Priority')).toBe('default');
    expect(ntfyCalls[0]!.body).toMatch(/^Al #\w{4}: Final Ward$/);
  });

  it('enforces 1 open custom and 8 open items per tab (staff exempt from the cap)', async () => {
    await openBar();
    const { key } = await newTab(guest);
    expect((await order(guest, key, [customItem(), customItem({ base: 'gin' })])).body.code).toBe('custom_limit');
    expect((await order(guest, key, [customItem()])).status).toBe(201);
    expect((await order(guest, key, [customItem()])).body.code).toBe('custom_limit');
    expect((await order(guest, key, Array(6).fill(menuItem()))).status).toBe(201);
    const capped = await order(guest, key, Array(2).fill(menuItem()));
    expect(capped.status).toBe(429);
    expect(capped.body.code).toBe('too_many_open');

    const s = await newTab(staff, 'Bartender');
    for (let i = 0; i < 2; i++) expect((await order(staff, s.key, Array(6).fill(menuItem()))).status).toBe(201);
  });

  it('rate limits rounds per tab and IP', async () => {
    await openBar();
    const { key } = await newTab(guest);
    env.ORDER_LIMITER = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    expect((await order(guest, key, [menuItem()])).body.code).toBe('rate_limited');
  });

  it('lists my open rounds and history grouped by night', async () => {
    await openBar();
    const { key } = await newTab(guest);
    const other = await newTab(guest, 'Other');
    const first = (await order(guest, key, [menuItem()])).body.round;
    await order(guest, other.key, [menuItem()]);
    await call('POST', '/bar/close', { open_items: 'complete' }, { token: owner });
    await openBar();
    await order(guest, key, [menuItem()]);
    const mine = (await json('GET', '/rounds/mine', undefined, { token: guest, tab: key })).body;
    expect(mine.open).toHaveLength(1);
    expect(mine.history).toHaveLength(1);
    expect(mine.history[0].rounds.map((r: any) => r.id)).toEqual([first.id]);
    expect(mine.history[0].rounds[0].items[0]).toMatchObject({ status: 'completed', status_reason: 'bar_closed' });
    expect(JSON.stringify(mine)).not.toContain('Other');
  });
});

describe('item status machine', () => {
  async function oneItem(type: 'menu' | 'custom' = 'menu') {
    await openBar();
    const t = await newTab(guest);
    const round = (await order(guest, t.key, [type === 'menu' ? menuItem() : customItem()])).body.round;
    return { ...t, round, item: round.items[0] };
  }
  const status = (id: string, s: string, version: number, extra: Record<string, unknown> = {}) =>
    json('POST', `/items/${id}/status`, { status: s, version, ...extra }, { token: staff });

  it('allows every transition in the table (including undo within the window)', async () => {
    const { item } = await oneItem('custom');
    for (const [from, tos] of Object.entries(STAFF_TRANSITIONS) as [ItemStatus, ItemStatus[]][]) {
      for (const to of tos) {
        const now = new Date().toISOString();
        setItem(item.id, { status: from, status_at: now, completed_at: from === 'completed' ? now : null });
        const v = itemRow(item.id).version;
        const r = await status(item.id, to, v);
        expect([from, to, r.status]).toEqual([from, to, 200]);
        expect(r.body.item).toMatchObject({ status: to, version: v + 1 });
      }
    }
    const events = raw().prepare('SELECT COUNT(*) AS n FROM item_events WHERE item_id = ?').get(item.id) as any;
    expect(events.n).toBe(1 + Object.values(STAFF_TRANSITIONS).flat().length);
  });

  it('refuses transitions outside the table', async () => {
    const { item } = await oneItem();
    for (const [from, to] of [['received', 'completed'], ['completed', 'making'], ['cancelled', 'making'], ['ready', 'received'], ['received', 'needs_reply'], ['declined', 'ready']]) {
      setItem(item.id, { status: from, status_at: new Date().toISOString() });
      const r = await status(item.id, to!, itemRow(item.id).version);
      expect([from, to, r.status, r.body.code]).toEqual([from, to, 409, 'bad_transition']);
    }
    expect((await status(item.id, 'bogus', 1)).status).toBe(400);
    expect((await json('POST', `/items/${item.id}/status`, { status: 'making', version: 1 }, { token: guest })).status).toBe(403);
  });

  it('answers a stale version with the current item', async () => {
    const { item } = await oneItem();
    expect((await status(item.id, 'making', 1)).status).toBe(200);
    const stale = await status(item.id, 'ready', 1);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale', item: { status: 'making', version: 2 } });
    // Two bartenders tap at once: exactly one wins.
    const [a, b] = await Promise.all([status(item.id, 'ready', 2), status(item.id, 'declined', 2, { reason: 'Out' })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(itemRow(item.id).version).toBe(3);
  });

  it('tracks ready/completed times and honours the 10-minute undo windows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { item } = await oneItem();
    await status(item.id, 'ready', 1);
    expect(itemRow(item.id).ready_at).not.toBeNull();
    const done = await status(item.id, 'completed', 2, { reason: 'no_show' });
    expect(done.body.item).toMatchObject({ status: 'completed', status_reason: 'no_show' });
    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect((await status(item.id, 'ready', 3)).status).toBe(200);
    await status(item.id, 'completed', 4);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const late = await status(item.id, 'ready', 5);
    expect(late.body).toMatchObject({ code: 'bad_transition', detail: 'undo_expired' });

    setItem(item.id, { status: 'declined', status_at: new Date().toISOString() });
    expect((await status(item.id, 'received', itemRow(item.id).version)).status).toBe(200);
    setItem(item.id, { status: 'cancelled', status_at: new Date().toISOString() });
    await call('POST', '/bar/close', undefined, { token: owner });
    const closed = await status(item.id, 'received', itemRow(item.id).version);
    expect(closed.body.detail).toBe('night_closed');
  });

  it('guest cancels only while received / needs reply; races with the bartender are atomic', async () => {
    const { item, key } = await oneItem();
    const other = await newTab(guest, 'Other');
    expect((await json('DELETE', `/items/${item.id}`, undefined, { token: guest, tab: other.key })).status).toBe(404);

    const [cancel, making] = await Promise.all([
      json('DELETE', `/items/${item.id}`, undefined, { token: guest, tab: key }),
      status(item.id, 'making', 1),
    ]);
    const final = itemRow(item.id);
    if (cancel.status === 200) {
      expect(making.status).toBe(409);
      expect(final.status).toBe('cancelled');
    } else {
      expect(cancel.body.code).toBe('in_progress');
      expect(making.status).toBe(200);
      expect(final.status).toBe('making');
    }
    expect(final.version).toBe(2);
    expect((raw().prepare('SELECT COUNT(*) AS n FROM item_events WHERE item_id = ?').get(item.id) as any).n).toBe(2);

    setItem(item.id, { status: 'making' });
    const late = await json('DELETE', `/items/${item.id}`, undefined, { token: guest, tab: key });
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ code: 'in_progress', item: { status: 'making' } });
    setItem(item.id, { status: 'received' });
    expect((await json('DELETE', `/items/${item.id}`, undefined, { token: guest, tab: key })).body.item.status).toBe('cancelled');
    expect((await json('DELETE', `/items/${item.id}`, undefined, { token: guest, tab: key })).status).toBe(200); // idempotent
  });

  it('runs the ask / reply flow on custom items with Web Push', async () => {
    const { item, key } = await oneItem('custom');
    await useVapid();
    expect((await json('POST', '/push/subscribe', await pushSub('https://fcm.googleapis.com/fcm/send/x'), { token: guest, tab: key })).status).toBe(201);

    expect((await json('POST', `/items/${item.id}/ask`, { message: 'Out of mezcal - tequila OK?', version: 9 }, { token: staff })).body.code).toBe('stale');
    const asked = await json('POST', `/items/${item.id}/ask`, { message: 'Out of mezcal - tequila OK?', version: 1 }, { token: staff });
    expect(asked.body.item).toMatchObject({ status: 'needs_reply', messages: [{ from: 'bar', body: 'Out of mezcal - tequila OK?' }] });
    await settle();
    expect(pushCalls).toEqual(['https://fcm.googleapis.com/fcm/send/x']);

    const other = await newTab(guest, 'Other');
    expect((await json('POST', `/items/${item.id}/reply`, { message: 'yes' }, { token: guest, tab: other.key })).status).toBe(404);
    expect((await json('POST', `/items/${item.id}/reply`, { message: '  ' }, { token: guest, tab: key })).status).toBe(400);
    const replied = await json('POST', `/items/${item.id}/reply`, { message: 'Yes please!' }, { token: guest, tab: key });
    expect(replied.body.item).toMatchObject({ status: 'received', version: 3 });
    expect(replied.body.item.messages.map((m: any) => m.from)).toEqual(['bar', 'guest']);
    expect((await json('POST', `/items/${item.id}/reply`, { message: 'again' }, { token: guest, tab: key })).body.code).toBe('bad_transition');
  });

  it('refuses questions on menu items', async () => {
    const { item } = await oneItem();
    expect((await json('POST', `/items/${item.id}/ask`, { message: 'Hm?', version: 1 }, { token: staff })).body.code).toBe('bad_transition');
  });

  it('records what was made, ratings and priority', async () => {
    const { item, key, round } = await oneItem('custom');
    expect((await json('POST', `/items/${item.id}/made`, { slug: 'secret-2' }, { token: staff })).body.code).toBe('unknown_cocktail');
    const made = await json('POST', `/items/${item.id}/made`, { slug: SLUG }, { token: staff });
    expect(made.body.item).toMatchObject({ made_slug: SLUG, made_name: 'Final Ward' });
    expect((await json('POST', `/items/${item.id}/made`, { name: 'Smoky riff' }, { token: staff })).body.item).toMatchObject({ made_slug: null, made_name: 'Smoky riff' });

    expect((await json('POST', `/items/${item.id}/rating`, { rating: 1 }, { token: guest, tab: key })).body.code).toBe('bad_transition');
    setItem(item.id, { status: 'completed' });
    expect((await json('POST', `/items/${item.id}/rating`, { rating: 2 }, { token: guest, tab: key })).status).toBe(400);
    expect((await json('POST', `/items/${item.id}/rating`, { rating: -1 }, { token: guest, tab: key })).body.item.rating).toBe(-1);

    const second = (await order(guest, key, [menuItem()])).body.round;
    expect((await json('POST', `/rounds/${second.id}/priority`, { priority: true }, { token: staff })).body.round.priority).toBe(true);
    const q = (await json('GET', '/queue?v=2', undefined, { token: staff })).body;
    expect(q.open.map((r: any) => r.id)).toEqual([second.id]);
    expect(q.done.map((r: any) => r.id)).toEqual([round.id]);
    expect(q.bar).toMatchObject({ open: true, paused: false });
  });
});

describe('queue and bar', () => {
  it('serves the legacy /queue shape unless v=2 or X-POS: 2', async () => {
    await openBar();
    const legacy = (await json('GET', '/queue', undefined, { token: staff })).body;
    expect(legacy).toMatchObject({ open: true, orders: { open: [], done: [] } });
    const v2 = (await json('GET', '/queue', undefined, { token: staff, headers: { 'X-POS': '2' } })).body;
    expect(Object.keys(v2).sort()).toEqual(['bar', 'done', 'open']);
    // v2 uses the POS error convention (a signed-in guest is 403, not a dead login); legacy keeps 401.
    expect((await json('GET', '/queue?v=2', undefined, { token: guest })).body).toMatchObject({ code: 'forbidden' });
    expect((await json('GET', '/queue?v=2', undefined, { token: guest })).status).toBe(403);
    expect((await json('GET', '/queue?v=2')).status).toBe(401);
    expect((await json('GET', '/queue', undefined, { token: guest })).status).toBe(401);
    const bar = (await json('GET', '/bar')).body;
    expect(bar).toMatchObject({ name: 'Streeters', open: true, paused: false, pause_message: null, eighty_six: [] });
    expect(bar.night_id).toMatch(/^[A-F0-9]{16}$/);
  });

  it('allows the new headers and PATCH in CORS', async () => {
    const r = await app.request('/api/v2/tabs/me', {
      method: 'OPTIONS',
      headers: { Origin: O, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-tab-key,idempotency-key' },
    }, env);
    expect(r.headers.get('Access-Control-Allow-Methods')).toContain('PATCH');
    expect(r.headers.get('Access-Control-Allow-Headers')).toContain('X-Tab-Key');
    expect(r.headers.get('Access-Control-Allow-Headers')).toContain('Idempotency-Key');
  });

  it('close: legacy (no body) cancels, JSON without a choice asks, complete/cancel apply', async () => {
    await openBar();
    const { key } = await newTab(guest);
    await order(guest, key, [menuItem(), menuItem()]);
    const ask = await json('POST', '/bar/close', {}, { token: staff });
    expect(ask.status).toBe(409);
    expect(ask.body).toMatchObject({ code: 'open_items', count: 2 });
    expect((await json('POST', '/bar/close', { open_items: 'nope' }, { token: staff })).status).toBe(400);
    const done = await json('POST', '/bar/close', { open_items: 'complete' }, { token: staff });
    expect(done.body).toEqual({ open: false, affected: 2 });
    expect(raw().prepare("SELECT DISTINCT status, status_reason FROM items").all()).toEqual([{ status: 'completed', status_reason: 'bar_closed' }]);

    await openBar();
    await order(guest, key, [menuItem()]);
    const legacy = await json('POST', '/bar/close', undefined, { token: staff, rawBody: '' });
    expect(legacy.body).toEqual({ open: false, affected: 1 });
    expect(raw().prepare("SELECT status, status_reason FROM items WHERE status = 'cancelled'").all()).toEqual([{ status: 'cancelled', status_reason: 'Bar closed' }]);
    expect((await json('POST', '/bar/close', {}, { token: staff })).body).toEqual({ open: false, affected: 0 });

    await openBar();
    await order(guest, key, [menuItem()]);
    expect((await json('POST', '/bar/close', { open_items: 'cancel' }, { token: staff })).body.affected).toBe(1);
    await settle();
    expect(hubEvents().filter(e => e.type === 'bar.updated').at(-1).bar.open).toBe(false);
  });
});

describe('cron', () => {
  it('auto-completes Ready drinks after 30 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await openBar();
    const { key } = await newTab(guest);
    const item = (await order(guest, key, [menuItem()])).body.round.items[0];
    await json('POST', `/items/${item.id}/status`, { status: 'ready', version: 1 }, { token: staff });
    vi.setSystemTime(Date.now() + 29 * 60_000);
    expect((await runPosCron(env)).auto_completed).toBe(0);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await runPosCron(env)).auto_completed).toBe(1);
    expect(itemRow(item.id)).toMatchObject({ status: 'completed', status_reason: 'auto', version: 3 });
    expect(hubEvents().some(e => e.type === 'item.updated' && e.item.status_reason === 'auto')).toBe(true);
  });

  it('auto-closes a night idle for 4 hours and cancels leftovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await openBar();
    const { key } = await newTab(guest);
    await order(guest, key, [menuItem()]);
    vi.setSystemTime(Date.now() + 3 * 3600_000);
    await json('POST', '/menu/86', { slug: 'x', out: true }, { token: staff }); // activity
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    expect((await runPosCron(env)).auto_closed).toBe(false);
    vi.setSystemTime(Date.now() + 2.1 * 3600_000);
    const r = await runScheduled(POS_CRON, env);
    expect(r).toEqual({ pos: { auto_completed: 0, auto_closed: true, cancelled_at_close: 1 } });
    expect(raw().prepare('SELECT closed_reason FROM bar_sessions').get()).toEqual({ closed_reason: 'auto' });
    expect(raw().prepare('SELECT status, status_reason FROM items').get()).toEqual({ status: 'cancelled', status_reason: 'Bar closed' });
  });

  it('the scheduled handler dispatches on the cron string', async () => {
    const mod = await import('../src/index');
    const jobs: Promise<unknown>[] = [];
    const c = { waitUntil: (p: Promise<unknown>) => jobs.push(p) } as unknown as ExecutionContext;
    await mod.default.scheduled!({ cron: POS_CRON, scheduledTime: Date.now(), type: 'scheduled', noRetry() {} } as ScheduledController, env, c);
    await Promise.all(jobs);
    expect(ba.calls).toHaveLength(0); // the POS job never touches Bar Assistant
  });
});

describe('receipt', () => {
  it('prices only completed drinks, deterministically, and is always $0.00 due', async () => {
    await openBar();
    const { key } = await newTab(guest);
    const items = (await order(guest, key, [menuItem(), menuItem(), menuItem({ for_name: 'Sue' }), customItem()])).body.round.items;
    for (const i of items.slice(0, 3)) setItem(i.id, { status: 'completed' });
    setItem(items[3].id, { status: 'completed', made_name: 'Smoky riff' });
    const r = (await json('GET', '/tabs/me/receipt', undefined, { token: guest, tab: key })).body;
    const p = fakePrice('Final Ward');
    expect(p).toBeGreaterThanOrEqual(11);
    expect(p).toBeLessThanOrEqual(16);
    expect(r.lines).toEqual([
      { name: 'Final Ward', for_name: null, qty: 2, price: p },
      { name: 'Final Ward', for_name: 'Sue', qty: 1, price: p },
      { name: "Smoky riff + bartender's ego surcharge", for_name: null, qty: 1, price: 18 },
    ]);
    expect(r.subtotal).toBe(3 * p + 18);
    expect(r.tax).toBe(0);
    expect(r.subtotal + r.tax + r.tip).toBe(0);
    expect(r.total).toBe(0);
    expect(r.footer[0]).toBe('$0.00 DUE - paid in friendship');
    expect(r.night.id).toMatch(/^[A-F0-9]{16}$/);
    const all = (await json('GET', '/tabs/me/receipt?night=all', undefined, { token: guest, tab: key })).body;
    expect(all.night).toBeNull();
    expect(all.subtotal).toBe(r.subtotal);
    expect((await json('GET', '/tabs/me/receipt?night=NOPE', undefined, { token: guest, tab: key })).status).toBe(404);
  });
});

describe('stats and CSV', () => {
  it('escapes CSV and guards against formula injection', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@me')).toBe("'@me");
    expect(csvCell(-1)).toBe('-1');
    expect(csvCell(null)).toBe('');
  });

  it('summarises nights and exports items', async () => {
    await openBar();
    const evil = await newTab(guest, '=cmd|"/c calc"!A1');
    const nice = await newTab(guest, 'Sue, Jr.');
    const a = (await order(guest, evil.key, [menuItem(), customItem()])).body.round.items;
    await order(guest, nice.key, [menuItem()]);
    await json('POST', `/items/${a[0].id}/status`, { status: 'ready', version: 1 }, { token: staff });
    await json('POST', `/items/${a[0].id}/status`, { status: 'completed', version: 2 }, { token: staff });
    await json('POST', `/items/${a[1].id}/status`, { status: 'declined', version: 1, reason: '-no mezcal' }, { token: staff });

    expect((await json('GET', '/stats/nights', undefined, { token: staff })).status).toBe(403);
    const nights = (await json('GET', '/stats/nights', undefined, { token: owner })).body.nights;
    expect(nights[0]).toMatchObject({ items_completed: 1, tabs: 2, closed_at: null });
    const s = (await json('GET', `/stats/nights/${nights[0].id}`, undefined, { token: owner })).body;
    expect(s.night).toEqual(nights[0]); // same NightSummary shape as the list (the stats screen shows `tabs`)
    expect(s.totals).toEqual({ rounds: 2, items: 3, completed: 1, declined: 1, cancelled: 0, customs: 1 });
    expect(s.top_drinks).toEqual([{ name: 'Final Ward', count: 2 }]);
    expect(s.top_tabs).toHaveLength(2);
    expect(s.avg_make_seconds).toBeGreaterThanOrEqual(0);
    expect(s.by_hour[0].hour).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/);
    expect(s.by_hour.reduce((n: number, h: any) => n + h.count, 0)).toBe(3);
    expect((await json('GET', '/stats/nights/NOPE', undefined, { token: owner })).status).toBe(404);

    const r = await call('GET', '/stats/export.csv?from=2000-01-01', undefined, { token: owner });
    expect(r.headers.get('Content-Type')).toContain('text/csv');
    const lines = (await r.text()).trim().split('\r\n');
    expect(lines[0]).toBe('night_id,round_id,item_id,created_at,tab_name,tab_code,type,drink,for_name,status,status_reason,ready_seconds,rating');
    expect(lines).toHaveLength(4);
    expect(lines.join('\n')).toContain(`"'=cmd|""/c calc""!A1"`);
    expect(lines.join('\n')).toContain('"Sue, Jr."');
    expect(lines.join('\n')).toContain(",'-no mezcal,");
    const empty = await (await call('GET', '/stats/export.csv?to=2000-01-01', undefined, { token: owner })).text();
    expect(empty.trim().split('\r\n')).toHaveLength(1);
  });
});

describe('web push for tabs', () => {
  it('binds a subscription to the tab and refuses a bad tab key', async () => {
    await useVapid();
    const sub = await pushSub('https://fcm.googleapis.com/fcm/send/tab1');
    await openBar();
    const { key, tab } = await newTab(guest);
    expect((await json('POST', '/push/subscribe', sub, { token: guest, tab: 'y'.repeat(43) })).status).toBe(401);
    expect((await json('POST', '/push/subscribe', sub, { token: guest, tab: key })).status).toBe(201);
    const row = raw().prepare('SELECT tab_id, expires_at FROM push_subscriptions').get() as any;
    expect(row.tab_id).toBe(tab.id);
    expect(row.expires_at).toBeGreaterThan(Date.now() / 1000 + 20 * 86400); // outlives the 8 h login

    const item = (await order(guest, key, [menuItem()])).body.round.items[0];
    await json('POST', `/items/${item.id}/status`, { status: 'making', version: 1 }, { token: staff });
    await settle();
    expect(pushCalls).toHaveLength(0);
    await json('POST', `/items/${item.id}/status`, { status: 'ready', version: 2 }, { token: staff });
    await settle();
    expect(pushCalls).toEqual([sub.endpoint]);

    // A new login on the same phone can still remove the tab's subscription.
    expect((await json('DELETE', '/push/subscribe', { endpoint: sub.endpoint }, { token: await login('cus'), tab: key })).status).toBe(200);
    expect((raw().prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as any).n).toBe(0);
  });
});

describe('save to Bar Assistant', () => {
  async function completedCustom() {
    await openBar();
    const { key } = await newTab(guest);
    const item = (await order(guest, key, [customItem()])).body.round.items[0];
    return item;
  }

  it('is 503 without a write token, and only for completed customs', async () => {
    const item = await completedCustom();
    expect((await json('POST', `/items/${item.id}/save-to-ba`, undefined, { token: owner })).body.code).toBe('not_configured');
    env.BA_WRITE_TOKEN = 'ba-write';
    expect((await json('POST', `/items/${item.id}/save-to-ba`, undefined, { token: staff })).status).toBe(403);
    expect((await json('POST', `/items/${item.id}/save-to-ba`, undefined, { token: owner })).body.code).toBe('bad_transition');
  });

  it('creates a draft cocktail in the draft bar once and stores its id', async () => {
    const item = await completedCustom();
    env.BA_WRITE_TOKEN = 'ba-write';
    setItem(item.id, { status: 'completed', made_name: 'Smoky riff', completed_at: new Date().toISOString() });

    baWriteMode = 'reject';
    expect((await json('POST', `/items/${item.id}/save-to-ba`, undefined, { token: owner })).body.code).toBe('ba_rejected');
    expect(itemRow(item.id).ba_cocktail_slug).toBeNull(); // claim released
    baWriteMode = 'ok';

    const r = await json('POST', `/items/${item.id}/save-to-ba`, undefined, { token: owner });
    expect(r.status).toBe(200);
    expect(r.body.item.ba_cocktail_id).toBe(777);
    const post = baWrites.filter(w => w.init?.method === 'POST').at(-1)!;
    expect(baWrites.filter(w => w.init?.method === 'POST')).toHaveLength(2); // one rejected, one created
    const sent = JSON.parse(String(post.init!.body));
    expect(sent).toMatchObject({ name: 'Smoky riff', ingredients: [] });
    expect(sent.instructions).toBeTruthy();
    expect(sent.description).toContain('Avoid: egg');
    expect((await json('POST', `/items/${item.id}/save-to-ba`, undefined, { token: owner })).body.code).toBe('already_saved');
  });
});

describe('helpers', () => {
  it('summarises custom specs for ntfy', () => {
    expect(customSummary({ base: 'none', vibes: [], strength: 'normal', avoid: '', description: 'x', bartenders_choice: true, no_alcohol: true }))
      .toBe("Custom (no alcohol, bartender's choice)");
  });
});
