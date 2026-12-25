// A bar night with rate limiters that really count, for the tests of migration 0016's limits. Every guest is on
// one address, as on the house Wi-Fi. The clock is fake and only moves with later().
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { ALERT_TIMING } from '../src/alerts';
import { app } from '../src/app';
import { POS_CRON, runScheduled } from '../src/cron';
import type { Env } from '../src/env';
import { makeEnv, mockBa } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
export const NTFY = 'https://ntfy.test/streeters';
export const CREATOR = 'https://creator.test';
export const HOUSE = '203.0.113.7';
export const MIN = 60_000;

export interface Night {
  env: Env;
  owner: string;                                               // login tokens
  staff: string;
  alerts: { title: string; body: string; priority: string }[]; // what reached the phone
  ntfyUp: boolean;
  creations: any[];                                            // what reached the creator
  creatorReply: { status: number; body: any };
}
export const night = {} as Night;
let pending: Promise<unknown>[];

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
export const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
export const raw = () => (night.env.DB as unknown as { raw: DatabaseSync }).raw;
export const count = (sql: string) => (raw().prepare(sql).get() as { n: number }).n;
export const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
export const cron = async () => { await runScheduled(POS_CRON, night.env); await settle(); };

export interface Opts { token?: string; tab?: string; ip?: string; headers?: Record<string, string> }
export async function json(method: string, path: string, body?: unknown, o: Opts = {}) {
  const headers: Record<string, string> = {
    Origin: 'https://streeter.cc', 'Content-Type': 'application/json', 'CF-Connecting-IP': o.ip ?? HOUSE, ...o.headers,
  };
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  if (o.tab) headers['X-Tab-Key'] = o.tab;
  const r = await app.request(`/api/v2${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, night.env, ctx());
  return { status: r.status, body: await r.json().catch(() => null) as any };
}
export const login = async (pw: string, ip?: string) => (await json('POST', '/login', { password: pw }, { ip })).body.token as string;

export interface Guest { token: string; key: string; id: string; code: string; name: string }
export async function guest(name = 'Mike', pin?: string): Promise<Guest> {
  const token = await login('cus');
  const r = await json('POST', '/tabs', { name, ...(pin ? { pin } : {}) }, { token });
  expect(r.status).toBe(201);
  return { token, key: r.body.tab_key, id: r.body.tab.id, code: r.body.tab.code, name };
}

let idem = 0;
export const menuItem = { type: 'menu', cocktail: 'final-ward-1' };
export const customItem = { type: 'custom', custom: { base: 'mezcal', vibes: ['smoky'] } };
export async function order(g: Guest, items: unknown[] = [menuItem]) {
  const r = await json('POST', '/rounds', { items }, { token: g.token, tab: g.key, headers: { 'Idempotency-Key': `abuse-${++idem}-key` } });
  await settle();
  return r;
}
export async function orderAndCancel(g: Guest) {
  const r = await order(g);
  if (r.status === 201) await json('DELETE', `/items/${r.body.round.items[0].id}`, undefined, { token: g.token, tab: g.key });
  await settle();
  return r;
}
export const queue = async () => (await json('GET', '/queue?v=2', undefined, { token: night.staff })).body.open as any[];
export async function setStatus(item: any, status: string) {
  const r = await json('POST', `/items/${item.id}/status`, { status, version: item.version }, { token: night.staff });
  expect(r.status).toBe(200);
  await settle();
  return r.body.item;
}
/** The bar makes the tab a drink. */
export async function serve(g: Guest) {
  const r = await order(g);
  expect(r.status).toBe(201);
  await setStatus(await setStatus(r.body.round.items[0], 'ready'), 'completed');
}

// Like Cloudflare's limiter: a fixed window per key.
function limiter(limit: number, periodS = 60): RateLimit {
  const hits = new Map<string, number>();
  return {
    limit: async ({ key }: { key: string }) => {
      const k = `${key}@${Math.floor(Date.now() / (periodS * 1000))}`;
      hits.set(k, (hits.get(k) ?? 0) + 1);
      return { success: hits.get(k)! <= limit };
    },
  } as unknown as RateLimit;
}

/** Opens the bar before each test of the file. The limiter numbers are copied from wrangler.toml. */
export function useNight() {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-31T23:00:00Z') });
    pending = [];
    ALERT_TIMING.retryMs = 1;
    Object.assign(night, {
      alerts: [], ntfyUp: true, creations: [], creatorReply: { status: 202, body: null },
      env: makeEnv({
        NTFY_URL: NTFY, CREATOR_URL: CREATOR, CREATOR_TOKEN: 'ct',
        LOGIN_LIMITER: limiter(60), TAB_LIMITER: limiter(30), PIN_LIMITER: limiter(20),
        ORDER_LIMITER: limiter(6), ORDER_IP_LIMITER: limiter(60),
        CREATOR_LIMITER: limiter(4), CREATOR_IP_LIMITER: limiter(20),
      }),
    });
    const ba = mockBa();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${CREATOR}/v1/alerts`) return Response.json({ detail: 'not here' }, { status: 404 }); // go direct
      if (url === NTFY) {
        if (!night.ntfyUp) return Response.json({ code: 42908 }, { status: 429 });
        const h = new Headers(init?.headers);
        night.alerts.push({ title: h.get('Title')!, body: String(init?.body), priority: h.get('Priority')! });
        return Response.json({});
      }
      if (url === `${CREATOR}/v1/creations`) {
        const { status, body } = night.creatorReply;
        if (status !== 202) return Response.json(body, { status });
        night.creations.push(JSON.parse(String(init?.body)));
        const id = `11111111-2222-4333-8444-${String(night.creations.length).padStart(12, '0')}`;
        return Response.json({ id, status: 'queued', queue_position: 1 }, { status: 202 });
      }
      if (url.includes('/api/ingredients?')) return Response.json({ data: [{ name: 'Gin' }], meta: { last_page: 1 } });
      return ba.fn(input, init);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    night.owner = await login('own', '198.51.100.1');
    night.staff = await login('stf', '198.51.100.1');
    await json('POST', '/bar/open', undefined, { token: night.owner });
  });
  afterEach(() => { ALERT_TIMING.retryMs = 2000; vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
}
