import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app, consumeTicket, handleQueueSocket } from '../src/app';
import { CLOSE_SESSION_EXPIRED, QueueHub } from '../src/hub';
import { b64url } from '../src/auth';
import { ALERT_TIMING } from '../src/alerts';
import { encryptPayload, isAllowedPushEndpoint, vapidAuthorization } from '../src/webpush';
import { makeEnv, mockBa } from './helpers';
import type { Env } from '../src/env';

const O = 'https://streeter.cc';
const NTFY = 'https://ntfy.test/streeters';
const enc = new TextEncoder();
const dec = new TextDecoder();

let env: Env;
let ba: ReturnType<typeof mockBa>;
let pending: Promise<unknown>[];
let hubCalls: { url: string; init?: RequestInit }[];
let ntfyCalls: { headers: Headers; body: string }[];
let ntfyMode: 'ok' | 'error' | 'throw';
let pushCalls: { url: string; headers: Headers; body: Uint8Array }[];
let pushStatus: Record<string, number>;

const ctx = () => ({
  waitUntil: (p: Promise<unknown>) => { pending.push(p); },
  passThroughOnException: () => {},
  props: {},
}) as unknown as ExecutionContext;

async function settle() {
  while (pending.length) await Promise.all(pending.splice(0));
}

function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  return app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: O, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx());
}

async function login(pw: string) {
  return ((await (await call('POST', '/login', { password: pw })).json()) as { token: string }).token;
}

function fakeHub() {
  const stub = {
    fetch: async (url: string, init?: RequestInit) => {
      hubCalls.push({ url, init });
      return Response.json({ sent: 1 });
    },
  };
  return { idFromName: (n: string) => n, get: () => stub } as unknown as DurableObjectNamespace;
}

async function vapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey) as JsonWebKey;
  return { VAPID_PUBLIC_KEY: b64url(pub), VAPID_PRIVATE_KEY: jwk.d!, VAPID_SUBJECT: 'mailto:test@example.com', verifyKey: kp.publicKey };
}

// A browser-side subscription: ECDH key pair + auth secret.
async function client(endpoint: string) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { kp, sub: { endpoint, keys: { p256dh: b64url(pub), auth: b64url(auth) } }, pub, auth };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource }, k, len * 8));
}

// Independent RFC 8291 receiver, written from the spec.
async function decrypt(body: Uint8Array, c: Awaited<ReturnType<typeof client>>) {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16, false);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  expect(rs).toBeGreaterThanOrEqual(ciphertext.length);
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey } as never, c.kp.privateKey, 256));
  const info = new Uint8Array([...enc.encode('WebPush: info\0'), ...c.pub, ...asPublic]);
  const ikm = await hkdf(c.auth, ecdh, info, 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(2); // last-record delimiter
  return dec.decode(padded.slice(0, end));
}

beforeEach(() => {
  env = makeEnv({ QUEUE_HUB: fakeHub(), NTFY_URL: NTFY, NTFY_TOKEN: 'ntfy-secret' });
  ba = mockBa();
  pending = [];
  hubCalls = [];
  ntfyCalls = [];
  ALERT_TIMING.retryMs = 1;
  ntfyMode = 'ok';
  pushCalls = [];
  pushStatus = {};
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === NTFY) {
      if (ntfyMode === 'throw') throw new Error('ntfy down');
      ntfyCalls.push({ headers: new Headers(init?.headers), body: String(init?.body) });
      return new Response('{}', { status: ntfyMode === 'ok' ? 200 : 500 });
    }
    if (isAllowedPushEndpoint(url)) {
      pushCalls.push({ url, headers: new Headers(init?.headers), body: init?.body as Uint8Array });
      return new Response('', { status: pushStatus[url] ?? 201 });
    }
    return ba.fn(input, init);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const hubEvents = () => hubCalls.filter(h => h.url.endsWith('/broadcast')).map(h => JSON.parse(String(h.init?.body)));

describe('queue tickets', () => {
  it('only staff and owner can get one', async () => {
    expect((await call('POST', '/queue/ticket')).status).toBe(401);
    expect((await call('POST', '/queue/ticket', undefined, await login('cus'))).status).toBe(403);
    expect((await call('POST', '/queue/ticket', undefined, await login('frd'))).status).toBe(403);
    for (const pw of ['stf', 'own']) {
      const r = await call('POST', '/queue/ticket', undefined, await login(pw));
      expect(r.status).toBe(200);
      expect(r.headers.get('Cache-Control')).toBe('no-store');
      const { ticket } = await r.json() as { ticket: string };
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
  });

  it('works once and stores only a hash', async () => {
    const { ticket } = await (await call('POST', '/queue/ticket', undefined, await login('stf'))).json() as { ticket: string };
    const raw = (env.DB as unknown as { raw: import('node:sqlite').DatabaseSync }).raw;
    expect(JSON.stringify(raw.prepare('SELECT * FROM ws_tickets').all())).not.toContain(ticket);
    expect(await consumeTicket(env, ticket)).toMatchObject({ role: 'staff' });
    expect(await consumeTicket(env, ticket)).toBeNull();
    expect(await consumeTicket(env, null)).toBeNull();
    expect(await consumeTicket(env, 'x'.repeat(43))).toBeNull();
  });

  it('expires after 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { ticket } = await (await call('POST', '/queue/ticket', undefined, await login('own'))).json() as { ticket: string };
    vi.setSystemTime(Date.now() + 30_001);
    expect(await consumeTicket(env, ticket)).toBeNull();
    const raw = (env.DB as unknown as { raw: import('node:sqlite').DatabaseSync }).raw;
    expect(raw.prepare('SELECT COUNT(*) AS n FROM ws_tickets').get()).toEqual({ n: 0 });
  });

  it('checks upgrade, origin and ticket before reaching the hub', async () => {
    const ticket = async () => ((await (await call('POST', '/queue/ticket', undefined, await login('stf'))).json()) as { ticket: string }).ticket;
    const ws = (t: string | null, headers: Record<string, string> = {}) => handleQueueSocket(new Request(
      `https://streeter.cc/api/v2/queue/ws${t ? `?ticket=${t}` : ''}`,
      { headers: { Upgrade: 'websocket', Origin: O, ...headers } },
    ), env);

    expect((await handleQueueSocket(new Request(`https://streeter.cc/api/v2/queue/ws?ticket=${await ticket()}`, { headers: { Origin: O } }), env)).status).toBe(426);
    expect((await ws(await ticket(), { Origin: 'https://evil.test' })).status).toBe(403);
    expect((await handleQueueSocket(new Request(`https://streeter.cc/api/v2/queue/ws?ticket=${await ticket()}`, { headers: { Upgrade: 'websocket' } }), env)).status).toBe(403);
    expect((await ws(null)).status).toBe(401);
    expect(hubCalls).toHaveLength(0);

    const t = await ticket();
    expect((await ws(t, { 'X-Hub-Role': 'owner' })).status).toBe(200);
    expect(hubCalls).toHaveLength(1);
    expect(hubCalls[0]!.url).toBe('https://queue-hub/connect');
    const h = new Headers(hubCalls[0]!.init?.headers);
    expect(h.get('X-Hub-Role')).toBe('staff'); // client-supplied value is overwritten
    expect(Number(h.get('X-Hub-Exp'))).toBeGreaterThan(Date.now() / 1000);
    expect((await ws(t)).status).toBe(401); // single use
  });

  it('is routed outside Hono by the default export', async () => {
    const mod = await import('../src/index');
    const r = await mod.default.fetch(new Request('https://streeter.cc/api/v2/queue/ws', { headers: { Upgrade: 'websocket', Origin: O } }), env, ctx());
    expect(r.status).toBe(401);
  });
});

describe('queue events and ntfy', () => {
  it('broadcasts every change without session hashes', async () => {
    const owner = await login('own');
    const guest = await login('cus');
    await call('POST', '/bar/open', undefined, owner);
    const order = await (await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1', qty: 2, notes: 'less sweet' }, guest)).json() as { id: string };
    await call('POST', `/orders/${order.id}/status`, { status: 'Making' }, owner);
    await call('DELETE', `/orders/${order.id}`, undefined, owner);
    await call('POST', '/bar/close', undefined, owner);
    await settle();

    // POS v2 also sends bar.updated on open/close; legacy clients ignore it.
    const events = hubEvents().filter(e => e.type !== 'bar.updated');
    expect(events.map(e => [e.type, e.order?.status])).toEqual([
      ['bar.opened', undefined],
      ['order.created', 'Received'],
      ['order.updated', 'Making'],
      ['order.updated', 'Cancelled'],
      ['bar.closed', undefined],
    ]);
    expect(events[1].order.id).toBe(order.id);
    expect(events.every(e => typeof e.at === 'string')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('session_hash');
    expect(JSON.stringify(events)).not.toContain('bar_session_id');
  });

  it('sends ntfy the new order', async () => {
    const owner = await login('own');
    await call('POST', '/bar/open', undefined, owner);
    await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1', qty: 2, notes: 'less sweet' }, await login('cus'));
    await settle();
    expect(ntfyCalls).toHaveLength(1);
    const n = ntfyCalls[0]!;
    expect(n.body).toBe('Al: 2x Final Ward - less sweet');
    expect(n.headers.get('Title')).toBe('New order');
    expect(n.headers.get('Priority')).toBe('high');
    expect(n.headers.get('Tags')).toBe('cocktail');
    expect(n.headers.get('Authorization')).toBe('Bearer ntfy-secret');
  });

  it('never fails the order when ntfy or the hub is down', async () => {
    const owner = await login('own');
    await call('POST', '/bar/open', undefined, owner);
    for (const mode of ['error', 'throw'] as const) {
      ntfyMode = mode;
      const r = await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1' }, await login('cus'));
      expect(r.status).toBe(201);
      await settle();
    }
    env.QUEUE_HUB = { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error('hub down'); } }) } as unknown as DurableObjectNamespace;
    expect((await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1' }, await login('cus'))).status).toBe(201);
    await settle();
  });

  it('skips ntfy when NTFY_URL is unset', async () => {
    env.NTFY_URL = undefined;
    const owner = await login('own');
    await call('POST', '/bar/open', undefined, owner);
    await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1' }, await login('cus'));
    await settle();
    expect(ntfyCalls).toHaveLength(0);
  });
});

describe('web push', () => {
  const FCM = 'https://fcm.googleapis.com/fcm/send/';

  it('returns 503 when VAPID is not configured', async () => {
    expect((await call('GET', '/push/key')).status).toBe(503);
    const c = await client(`${FCM}a`);
    expect((await call('POST', '/push/subscribe', c.sub, await login('cus'))).status).toBe(503);
  });

  it('requires sign-in and a valid subscription; unsubscribe only touches your own', async () => {
    const v = await vapid();
    Object.assign(env, v);
    expect(((await (await call('GET', '/push/key')).json()) as { key: string }).key).toBe(v.VAPID_PUBLIC_KEY);

    const a = await client(`${FCM}a`);
    expect((await call('POST', '/push/subscribe', a.sub)).status).toBe(401);
    expect((await call('DELETE', '/push/subscribe')).status).toBe(401);
    const guest = await login('cus');
    const other = await login('frd');
    expect((await call('POST', '/push/subscribe', { ...a.sub, endpoint: 'https://evil.test/push' }, guest)).status).toBe(400);
    expect((await call('POST', '/push/subscribe', { ...a.sub, endpoint: 'http://fcm.googleapis.com/x' }, guest)).status).toBe(400);
    expect((await call('POST', '/push/subscribe', { ...a.sub, keys: { ...a.sub.keys, auth: 'abc' } }, guest)).status).toBe(400);
    expect((await call('POST', '/push/subscribe', { ...a.sub, keys: { ...a.sub.keys, p256dh: a.sub.keys.auth } }, guest)).status).toBe(400);
    expect((await call('POST', '/push/subscribe', a.sub, guest)).status).toBe(201);

    const raw = (env.DB as unknown as { raw: import('node:sqlite').DatabaseSync }).raw;
    const count = () => (raw.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as { n: number }).n;
    const row = raw.prepare('SELECT expires_at FROM push_subscriptions').get() as { expires_at: number };
    expect(row.expires_at).toBeGreaterThan(Date.now() / 1000 + 7 * 3600); // customer token exp (8 h)

    expect((await call('DELETE', '/push/subscribe', { endpoint: a.sub.endpoint }, other)).status).toBe(200);
    expect(count()).toBe(1);
    expect((await call('DELETE', '/push/subscribe', undefined, other)).status).toBe(200);
    expect(count()).toBe(1);
    expect((await call('DELETE', '/push/subscribe', { endpoint: a.sub.endpoint }, guest)).status).toBe(200);
    expect(count()).toBe(0);
  });

  it('pushes Ready to exactly that guest and drops gone subscriptions', async () => {
    const v = await vapid();
    Object.assign(env, v);
    const owner = await login('own');
    const guest = await login('cus');
    const other = await login('cus');
    const [g1, g2, o1] = await Promise.all([client(`${FCM}g1`), client('https://web.push.apple.com/g2'), client(`${FCM}o1`)]);
    await call('POST', '/push/subscribe', g1.sub, guest);
    await call('POST', '/push/subscribe', g2.sub, guest);
    await call('POST', '/push/subscribe', o1.sub, other);

    await call('POST', '/bar/open', undefined, owner);
    const order = await (await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1', qty: 2 }, guest)).json() as { id: string };
    await call('POST', '/orders', { name: 'Bo', cocktail: 'final-ward-1' }, other);
    await call('POST', `/orders/${order.id}/status`, { status: 'Making' }, owner);
    await settle();
    expect(pushCalls).toHaveLength(0);

    pushStatus[g2.sub.endpoint] = 410;
    await call('POST', `/orders/${order.id}/status`, { status: 'Ready' }, owner);
    await settle();
    expect(pushCalls.map(p => p.url).sort()).toEqual([g1.sub.endpoint, g2.sub.endpoint].sort());

    const p = pushCalls.find(x => x.url === g1.sub.endpoint)!;
    expect(p.headers.get('Content-Encoding')).toBe('aes128gcm');
    expect(p.headers.get('Urgency')).toBe('high');
    expect(p.headers.get('Topic')).toBe(order.id);
    expect(p.headers.get('Authorization')).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    const payload = JSON.parse(await decrypt(p.body, g1));
    expect(payload).toMatchObject({ type: 'order.status', title: 'Your drink is ready', order: { id: order.id, status: 'Ready', qty: 2 } });
    expect(JSON.stringify(payload)).not.toContain('session_hash');

    const raw = (env.DB as unknown as { raw: import('node:sqlite').DatabaseSync }).raw;
    expect(raw.prepare('SELECT endpoint FROM push_subscriptions ORDER BY endpoint').all().map(r => (r as { endpoint: string }).endpoint))
      .toEqual([g1.sub.endpoint, o1.sub.endpoint].sort());
  });

  it('pushes Declined with the reason, and skips expired subscriptions', async () => {
    Object.assign(env, await vapid());
    const owner = await login('own');
    const guest = await login('cus');
    const g = await client(`${FCM}g`);
    await call('POST', '/push/subscribe', g.sub, guest);
    await call('POST', '/bar/open', undefined, owner);
    const a = await (await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1' }, guest)).json() as { id: string };
    const b = await (await call('POST', '/orders', { name: 'Al', cocktail: 'final-ward-1' }, guest)).json() as { id: string };
    await call('POST', `/orders/${a.id}/status`, { status: 'Declined', reason: 'Out of rye' }, owner);
    await settle();
    expect(pushCalls).toHaveLength(1);
    expect(JSON.parse(await decrypt(pushCalls[0]!.body, g))).toMatchObject({ title: 'Order declined', body: '1x Final Ward: Out of rye' });

    const raw = (env.DB as unknown as { raw: import('node:sqlite').DatabaseSync }).raw;
    raw.prepare('UPDATE push_subscriptions SET expires_at = 1').run();
    await call('POST', `/orders/${b.id}/status`, { status: 'Ready' }, owner);
    await settle();
    expect(pushCalls).toHaveLength(1);
  });
});

describe('web push crypto', () => {
  it('round-trips RFC 8291 encryption', async () => {
    const c = await client('https://fcm.googleapis.com/fcm/send/x');
    for (const text of ['', 'hello', 'x'.repeat(3000), JSON.stringify({ emoji: '\u{1F378}', a: 1 })]) {
      const body = await encryptPayload({ endpoint: c.sub.endpoint, ...c.sub.keys }, enc.encode(text));
      expect(body.length).toBe(16 + 4 + 1 + 65 + enc.encode(text).length + 1 + 16);
      expect(await decrypt(body, c)).toBe(text);
    }
    await expect(encryptPayload({ endpoint: c.sub.endpoint, ...c.sub.keys }, new Uint8Array(5000))).rejects.toThrow();
  });

  it('decrypts the RFC 8291 appendix A example', async () => {
    // Fixed inputs from RFC 8291 Appendix A; the output must match the RFC byte for byte.
    const d = (s: string) => Uint8Array.from(Buffer.from(s, 'base64url'));
    const asPubRaw = d('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
    const asPriv = await crypto.subtle.importKey('jwk', {
      kty: 'EC', crv: 'P-256', d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
      x: b64url(asPubRaw.slice(1, 33)), y: b64url(asPubRaw.slice(33)),
    }, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const asPub = await crypto.subtle.importKey('raw', asPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
    const body = await encryptPayload({
      endpoint: 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV',
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    }, enc.encode('When I grow up, I want to be a watermelon'), {
      salt: d('DGv6ra1nlYgDCS1FRnbzlw'),
      senderKeys: { privateKey: asPriv, publicKey: asPub },
    });
    expect(Buffer.from(body).toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('signs a VAPID JWT for the endpoint origin', async () => {
    const v = await vapid();
    const h = await vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', {
      publicKey: v.VAPID_PUBLIC_KEY, privateKey: v.VAPID_PRIVATE_KEY, subject: v.VAPID_SUBJECT,
    }, 1_000_000);
    const [, jwt, k] = h.match(/^vapid t=([^,]+), k=(.+)$/)!;
    expect(k).toBe(v.VAPID_PUBLIC_KEY);
    const [hd, cl, sig] = jwt!.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(hd, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(Buffer.from(cl, 'base64url').toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: 1_000_000 + 12 * 3600, sub: 'mailto:test@example.com' });
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, v.verifyKey, Buffer.from(sig, 'base64url'), enc.encode(`${hd}.${cl}`));
    expect(ok).toBe(true);
  });
});

describe('QueueHub', () => {
  function fakeSocket(att: unknown) {
    return {
      sent: [] as string[], closed: null as null | number, att,
      send(m: string) { if (this.closed !== null) throw new Error('closed'); this.sent.push(m); },
      close(code: number) { this.closed = code; },
      serializeAttachment(a: unknown) { this.att = a; },
      deserializeAttachment() { return this.att; },
    };
  }
  function hub(sockets: ReturnType<typeof fakeSocket>[]) {
    const state = { acceptWebSocket: () => {}, getWebSockets: () => sockets, setWebSocketAutoResponse: () => {} };
    return new QueueHub(state as unknown as DurableObjectState, makeEnv());
  }
  const future = () => Math.floor(Date.now() / 1000) + 3600;

  it('broadcasts to live sockets and closes expired ones', async () => {
    const live = fakeSocket({ role: 'staff', exp: future() });
    const expired = fakeSocket({ role: 'owner', exp: 1 });
    const h = hub([live, expired]);
    const r = await h.fetch(new Request('https://queue-hub/broadcast', { method: 'POST', body: '{"type":"bar.opened"}' }));
    expect(await r.json()).toEqual({ sent: 1 });
    expect(live.sent).toEqual(['{"type":"bar.opened"}']);
    expect(expired.sent).toEqual([]);
    expect(expired.closed).toBe(CLOSE_SESSION_EXPIRED);
  });

  it('answers pings and ignores everything else', async () => {
    const s = fakeSocket({ role: 'staff', exp: future() });
    const h = hub([s]);
    await h.webSocketMessage(s as unknown as WebSocket, ' {"type":"ping"} ');
    await h.webSocketMessage(s as unknown as WebSocket, 'not json');
    await h.webSocketMessage(s as unknown as WebSocket, '{"type":"order.created"}');
    expect(s.sent).toEqual(['{"type":"pong"}']);
    const old = fakeSocket({ role: 'staff', exp: 1 });
    await h.webSocketMessage(old as unknown as WebSocket, '{"type":"ping"}');
    expect(old.closed).toBe(CLOSE_SESSION_EXPIRED);
  });

  it('only upgrades WebSocket requests with a role from the Worker', async () => {
    const h = hub([]);
    expect((await h.fetch(new Request('https://queue-hub/connect'))).status).toBe(426);
    expect((await h.fetch(new Request('https://queue-hub/connect', { headers: { Upgrade: 'websocket' } }))).status).toBe(400);
    expect((await h.fetch(new Request('https://queue-hub/nope'))).status).toBe(404);
  });
});

describe('entry module', () => {
  // workerd refuses to start when the entry module has named exports other than handlers/classes.
  it('exports only the default handler and Durable Object classes', async () => {
    const mod = await import('../src/index');
    expect(Object.keys(mod).sort()).toEqual(['QueueHub', 'default']);
  });
});
