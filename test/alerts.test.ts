import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALERT_TIMING, HELD_PREFIX, type OwnerAlert, resendHeldAlerts, sendOwnerAlert } from '../src/alerts';
import { POS_CRON, runScheduled } from '../src/cron';
import type { Env } from '../src/env';
import { makeEnv } from './helpers';

const NTFY = 'https://ntfy.test/streeters';
const HOME = 'https://creator.test/v1/alerts';
const alert: OwnerAlert = { title: 'New round', message: 'Zoë #K7QD: 2x Paloma', priority: 'default', tags: 'cocktail' };

type Reply = number | 'throw';
let env: Env;
let calls: { to: 'home' | 'ntfy'; headers: Headers; body: string }[];
let home: Reply[];                // replies in order; the last one repeats
let ntfy: Reply[];
let errors: string[];

const route = () => calls.map(c => c.to);
const held = () => [...(env.CACHE as unknown as { map: Map<string, string> }).map.keys()].filter(k => k.startsWith(HELD_PREFIX));

beforeEach(() => {
  ALERT_TIMING.retryMs = 1;
  calls = []; home = [200]; ntfy = [200]; errors = [];
  env = makeEnv({ NTFY_URL: NTFY, CREATOR_URL: 'https://creator.test', CREATOR_TOKEN: 'ct', CREATOR_ACCESS_CLIENT_ID: 'id', CREATOR_ACCESS_CLIENT_SECRET: 'sec' });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const to = url === HOME ? 'home' : url === NTFY ? 'ntfy' : null;
    if (!to) throw new Error(`unexpected fetch ${url}`);
    calls.push({ to, headers: new Headers(init.headers), body: String(init.body) });
    const list = to === 'home' ? home : ntfy;
    const reply = list.length > 1 ? list.shift()! : list[0]!;
    if (reply === 'throw') throw new Error('unreachable');
    return Response.json(reply === 429 ? { code: 42901, http: 429 } : { ok: reply === 200 }, { status: reply });
  });
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); ALERT_TIMING.retryMs = 2000; });

describe('owner alerts', () => {
  it('go through the homelab, once, with its credentials', async () => {
    await sendOwnerAlert(env, alert);
    expect(route()).toEqual(['home']);
    expect(JSON.parse(calls[0]!.body)).toEqual(alert);
    expect(calls[0]!.headers.get('X-Creator-Token')).toBe('ct');
    expect(calls[0]!.headers.get('CF-Access-Client-Id')).toBe('id');
    expect(held()).toEqual([]);
  });

  it.each<[string, Reply]>([['the homelab is down', 'throw'], ['the relay is not deployed yet', 404], ['ntfy refuses the homelab', 502], ['Access rejects us', 302]])(
    'go straight to ntfy when %s', async (_why, reply) => {
      home = [reply];
      await sendOwnerAlert(env, alert);
      expect(route()).toEqual(['home', 'ntfy']);
      expect(calls[1]!.body).toBe(alert.message);
      expect(calls[1]!.headers.get('Title')).toBe('New round');
      expect(calls[1]!.headers.get('X-Creator-Token')).toBeNull();
    });

  it('go straight to ntfy when the creator is not configured', async () => {
    env.CREATOR_TOKEN = undefined;
    await sendOwnerAlert(env, alert);
    expect(route()).toEqual(['ntfy']);
  });

  // Both routes, twice. No answer at any point means the phone may have rung.
  it.each<[string, Reply[], Reply[], string]>([
    ['sent', [502, 200], [429], 'sent'],
    ['sent', ['throw'], ['throw', 200], 'sent'],
    ['refused', [502], [429], 'refused'],
    ['unsure (home, first try)', ['throw', 502], [429], 'unsure'],
    ['unsure (home, second try)', [502, 'throw'], [429], 'unsure'],
    ['unsure (ntfy, first try)', [502], ['throw', 429], 'unsure'],
    ['unsure (ntfy, second try)', [502], [429, 'throw'], 'unsure'],
  ])('say what happened: %s', async (_name, homeSays, ntfySays, result) => {
    home = homeSays; ntfy = ntfySays;
    expect(await sendOwnerAlert(env, alert, false)).toBe(result);
    expect(held()).toEqual([]);
  });

  it('retry both routes before giving up', async () => {
    home = ['throw', 200]; ntfy = [429];
    await sendOwnerAlert(env, alert);
    expect(route()).toEqual(['home', 'ntfy', 'home']);
    expect(held()).toEqual([]);
    expect(errors).toContain('ntfy failed 429 42901');
  });

  it('are held and sent by the cron when everything fails, and say how late they are', async () => {
    home = ['throw']; ntfy = [429];
    await sendOwnerAlert(env, alert);
    expect(route()).toEqual(['home', 'ntfy', 'home', 'ntfy']);
    expect(held()).toHaveLength(1);

    expect(await resendHeldAlerts(env)).toBe(0);       // still failing: kept
    expect(held()).toHaveLength(1);

    home = [200]; calls = [];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
    expect(await runScheduled(POS_CRON, env)).toMatchObject({ alerts_resent: 1 });
    expect(JSON.parse(calls[0]!.body)).toEqual({ ...alert, title: 'New round (5 min ago)' });
    expect(held()).toEqual([]);
    expect(await resendHeldAlerts(env)).toBe(0);
  });

  it('do nothing when NTFY_URL is unset', async () => {
    env.NTFY_URL = undefined;
    await sendOwnerAlert(env, alert);
    expect(calls).toEqual([]);
  });
});
