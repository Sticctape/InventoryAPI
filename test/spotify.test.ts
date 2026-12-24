import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { APPROVAL_MS, CHECK_MS, handleSongArt } from '../src/spotify';
import { JPEG, makeEnv, mockBa } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ART = 'ab67616d00001e02'.padEnd(40, '0');
const track = (extra: any = {}, item: any = {}) => ({
  is_playing: true, progress_ms: 60_000, currently_playing_type: 'track', device: { name: 'Living room' },
  context: { uri: 'spotify:playlist:secret' },
  item: {
    type: 'track', id: '4uLU6hMCjMI75M1A2tKUQC', name: 'Smooth Operator', duration_ms: 240_000, is_local: false,
    artists: [{ name: 'Sade' }, { name: 'Friend' }],
    album: { name: 'Diamond Life', images: [640, 300, 64].map(width => ({ width, url: width === 300 ? `https://i.scdn.co/image/${ART}` : `https://i.scdn.co/image/${'f'.repeat(40)}` })) },
    ...item,
  },
  ...extra,
});

let env: Env;
let owner: string;
let guest: string;
let calls: { url: string; auth: string | null; body: string }[];
let playing: () => Response;
let token: (form: URLSearchParams) => Response;

const spotifyCalls = (part = '') => calls.filter(c => c.url.includes('spotify.com') && c.url.includes(part));
async function api(method: string, path: string, body?: unknown, login?: string) {
  const r = await app.request(`/api/v2${path}`, {
    method,
    headers: { Origin: 'https://streeter.cc', 'Content-Type': 'application/json', ...(login ? { Authorization: `Bearer ${login}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text) as any, text };
}
const login = async (password: string) => (await api('POST', '/login', { password })).body.token as string;
const settle = () => new Promise(r => setTimeout(r, 0));
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
// What a guest sees after /bar has had its chance to refresh the song behind the response.
async function song() {
  await api('GET', '/bar', undefined, guest);
  await settle(); await settle();
  return (await api('GET', '/bar', undefined, guest)).body.now_playing;
}
async function connect() {
  const { body } = await api('POST', '/spotify/start', undefined, owner);
  const state = new URL(body.url).searchParams.get('state');
  return api('POST', '/spotify/connect', { code: 'the-code', state }, owner);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T01:00:00Z'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  calls = [];
  playing = () => Response.json(track());
  token = form => Response.json({ access_token: `access-${form.get('grant_type')}`, expires_in: 3600, ...(form.get('code') ? { refresh_token: 'refresh-1' } : {}) });
  env = makeEnv({ SPOTIFY_CLIENT_ID: 'client', SPOTIFY_CLIENT_SECRET: 'hush' });
  const ba = mockBa();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization'), body: String(init?.body ?? '') });
    if (url.startsWith('https://accounts.spotify.com/api/token')) return token(new URLSearchParams(String(init?.body)));
    if (url.startsWith('https://api.spotify.com/v1/me/player/currently-playing')) return playing();
    if (url.startsWith('https://i.scdn.co/')) return new Response(JPEG);
    return ba.fn(input, init);
  });
  owner = await login('own');
  guest = await login('cus');
  await api('POST', '/bar/open', undefined, owner);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('connecting', () => {
  it('sends the owner to Spotify for the one read-only permission', async () => {
    const url = new URL((await api('POST', '/spotify/start', undefined, owner)).body.url);
    expect(url.origin + url.pathname).toBe('https://accounts.spotify.com/authorize');
    expect(url.searchParams.get('scope')).toBe('user-read-currently-playing');
    expect(url.searchParams.get('redirect_uri')).toBe('https://streeter.cc/now-playing/');
    expect(url.searchParams.get('client_id')).toBe('client');
  });

  it('trades the code for a connection and shows the owner the song and the end date', async () => {
    const r = await connect();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ connected: true, problem: null, song: { title: 'Smooth Operator' } });
    expect(Date.parse(r.body.ends_at)).toBe(Date.now() + APPROVAL_MS);
    expect(r.text).not.toMatch(/refresh-1|access-|hush/);
    const [t] = spotifyCalls('/api/token');
    expect(t!.auth).toBe(`Basic ${btoa('client:hush')}`);
    expect(new URLSearchParams(t!.body).get('redirect_uri')).toBe('https://streeter.cc/now-playing/');
  });

  it('accepts a state once, for ten minutes, and only the right one', async () => {
    const start = async () => new URL((await api('POST', '/spotify/start', undefined, owner)).body.url).searchParams.get('state');
    const send = (state: unknown) => api('POST', '/spotify/connect', { code: 'c', state }, owner);
    const state = await start();
    expect((await send('wrong')).body.code).toBe('stale');
    expect((await send(state)).status).toBe(200);
    expect((await send(state)).body.code).toBe('stale');
    const old = await start();
    later(10 * 60_000 + 1);
    expect((await send(old)).body.code).toBe('stale');
    expect((await send(null)).status).toBe(400);
  });

  it('is the owner\'s alone', async () => {
    for (const [method, path] of [['GET', '/spotify'], ['POST', '/spotify/start'], ['POST', '/spotify/connect'], ['DELETE', '/spotify']] as const) {
      expect((await api(method, path)).status).toBe(401);
      for (const pw of ['stf', 'frd', 'cus']) expect((await api(method, path, undefined, await login(pw))).status).toBe(403);
    }
    expect(spotifyCalls()).toHaveLength(0);
  });

  it('says so when the app is not set up or its secret is wrong', async () => {
    token = () => Response.json({ error: 'invalid_client' }, { status: 400 });
    expect((await connect()).body.code).toBe('bad_client');
    env = { ...env, SPOTIFY_CLIENT_SECRET: undefined };
    expect((await api('GET', '/spotify', undefined, owner)).body).toMatchObject({ configured: false, connected: false });
    expect((await api('POST', '/spotify/start', undefined, owner)).status).toBe(503);
  });

  it('forgets everything on disconnect', async () => {
    await connect();
    expect((await api('DELETE', '/spotify', undefined, owner)).body).toMatchObject({ connected: false, song: null, ends_at: null });
    const row = await env.DB.prepare('SELECT * FROM spotify').first<Record<string, unknown>>();
    expect(Object.entries(row!).filter(([k, v]) => v !== null && k !== 'id' && k !== 'next_check')).toEqual([]);
    expect(await song()).toBeNull();
  });
});

describe('the song on /bar', () => {
  it('carries the song and nothing else about the account', async () => {
    await connect();
    expect(await song()).toEqual({
      title: 'Smooth Operator', artists: 'Sade, Friend', album: 'Diamond Life',
      art: expect.stringMatching(/^\/api\/v2\/song-art\/[0-9a-f]{40}$/), url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
    });
    expect((await api('GET', '/bar', undefined, guest)).text).not.toMatch(/Living room|playlist|refresh|access|progress/);
  });

  it('only shows and only asks while the bar is open', async () => {
    await connect();
    await api('POST', '/bar/close', undefined, owner);
    later(CHECK_MS);
    calls = [];
    expect(await song()).toBeNull();
    expect(spotifyCalls()).toHaveLength(0);
  });

  it('asks Spotify at most once per 15 seconds however many phones ask', async () => {
    await connect();
    later(CHECK_MS);
    calls = [];
    await Promise.all(Array.from({ length: 30 }, () => api('GET', '/bar', undefined, guest)));
    await settle();
    expect(spotifyCalls('currently-playing')).toHaveLength(1);
    later(CHECK_MS - 1);
    await song();
    expect(spotifyCalls('currently-playing')).toHaveLength(1);
    later(1);
    await song();
    expect(spotifyCalls('currently-playing')).toHaveLength(2);
  });

  it.each([
    ['nothing playing', () => new Response(null, { status: 204 })],
    ['paused', () => Response.json(track({ is_playing: false }))],
    ['an ad', () => Response.json(track({ currently_playing_type: 'ad', item: null }))],
    ['a podcast', () => Response.json(track({}, { type: 'episode' }))],
    ['a file from the owner\'s computer', () => Response.json(track({}, { is_local: true, id: null }))],
  ])('shows nothing for %s', async (_, answer) => {
    await connect();
    playing = answer;
    later(CHECK_MS);
    expect(await song()).toBeNull();
  });

  it('cleans the text and never passes on a foreign image address', async () => {
    playing = () => Response.json(track({}, { name: 'A\u202Eb\n c', album: { name: 'x', images: [{ width: 300, url: 'https://evil.example/a.jpg' }] } }));
    await connect();
    expect(await song()).toMatchObject({ title: 'A b c', art: null });
  });

  it('keeps the song through a Spotify outage, but not past its end', async () => {
    await connect();
    playing = () => new Response('oops', { status: 502 });
    later(CHECK_MS);
    expect((await song()).title).toBe('Smooth Operator');
    later(4 * 60_000);
    expect(await song()).toBeNull();
    playing = () => Response.json(track());
    later(CHECK_MS);
    expect((await song()).title).toBe('Smooth Operator');
  });

  it('waits as long as Spotify asks when it is rate limited', async () => {
    await connect();
    playing = () => new Response('{}', { status: 429, headers: { 'Retry-After': '120' } });
    later(CHECK_MS);
    await song();
    calls = [];
    later(119_000);
    await song();
    expect(spotifyCalls()).toHaveLength(0);
    later(2_000);
    await song();
    expect(spotifyCalls('currently-playing')).toHaveLength(1);
  });

  it('works without Spotify set up, and /bar survives a broken table', async () => {
    env.DB.prepare('DROP TABLE spotify').run();
    const r = await api('GET', '/bar', undefined, guest);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ open: true, now_playing: null });
  });
});

describe('who sees it', () => {
  it('is for signed-in people only, every role', async () => {
    await connect();
    for (const pw of ['own', 'stf', 'frd', 'cus']) {
      expect((await api('GET', '/bar', undefined, await login(pw))).body.now_playing).toMatchObject({ title: 'Smooth Operator' });
    }
  });

  it('gives a visitor without a valid login nothing at all, and asks Spotify nothing for them', async () => {
    await connect();
    later(CHECK_MS);
    calls = [];
    for (const who of [undefined, 'not-a-token', `${guest.slice(0, -4)}AAAA`]) {
      const r = await api('GET', '/bar', undefined, who);
      expect(r.body.open).toBe(true);
      expect(r.text).not.toMatch(/now_playing|song|spotify|Smooth|Sade/i);
    }
    later(9 * 3600_000);                   // the guest's own login has run out
    expect((await api('GET', '/bar', undefined, guest)).body).not.toHaveProperty('now_playing');
    await settle();
    expect(spotifyCalls()).toHaveLength(0);
  });

  it('never shows Spotify\'s own image id, which would let anyone test for a song', async () => {
    const r = await connect();
    expect(r.text).not.toContain(ART);
    expect((await song()).art).toMatch(/^\/api\/v2\/song-art\/[0-9a-f]{40}$/);
    expect(JSON.stringify(await song())).not.toContain(ART);
  });
});

describe('the login to Spotify', () => {
  it('gets a new access token when the old one runs out and stores a replaced refresh token', async () => {
    await connect();
    token = () => Response.json({ access_token: 'access-2', expires_in: 3600, refresh_token: 'refresh-2' });
    later(3600_000);
    calls = [];
    expect((await song()).title).toBe('Smooth Operator');
    expect(new URLSearchParams(spotifyCalls('/api/token')[0]!.body).get('refresh_token')).toBe('refresh-1');
    expect(spotifyCalls('currently-playing')[0]!.auth).toBe('Bearer access-2');
    later(3600_000);
    calls = [];
    await song();
    expect(new URLSearchParams(spotifyCalls('/api/token')[0]!.body).get('refresh_token')).toBe('refresh-2');
  });

  it('gets a new access token after a 401', async () => {
    await connect();
    playing = () => new Response('{}', { status: 401 });
    later(CHECK_MS);
    await song();
    playing = () => Response.json(track());
    calls = [];
    later(CHECK_MS);
    expect((await song()).title).toBe('Smooth Operator');
    expect(spotifyCalls('/api/token')).toHaveLength(1);
  });

  it('tells the owner when the approval has run out, and stops asking', async () => {
    await connect();
    token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    later(3600_000);
    expect(await song()).toBeNull();
    calls = [];
    later(CHECK_MS);
    expect((await api('GET', '/spotify', undefined, owner)).body).toMatchObject({ connected: false, problem: 'expired' });
    expect(spotifyCalls()).toHaveLength(0);
  });

  it('tells the owner when Spotify refuses the account', async () => {
    playing = () => new Response('{}', { status: 403 });
    expect((await connect()).body).toMatchObject({ connected: true, problem: 'refused', song: null });
  });

  it('does not undo a disconnect that happens during a check', async () => {
    await connect();
    later(CHECK_MS);
    const real = playing;
    playing = () => { void env.DB.prepare('UPDATE spotify SET refresh_token = NULL, song = NULL').run(); return real(); };
    expect(await song()).toBeNull();
    expect((await api('GET', '/spotify', undefined, owner)).body).toMatchObject({ connected: false, song: null });
  });
});

describe('album art', () => {
  const art = (id: string, method = 'GET') => handleSongArt(new Request(`https://streeter.cc/api/v2/song-art/${id}`, { method }), env);

  it('serves the current song\'s cover and nothing else', async () => {
    await connect();
    const code = (await song()).art.split('/').pop();
    const r = await art(code);
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toMatch(/^private/);
    expect(r.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(JPEG);
    calls = [];
    for (const id of [ART, 'f'.repeat(40), '../x', '', `${code}0`]) expect((await art(id)).status).toBe(404);
    expect((await art(code, 'POST')).status).toBe(405);
    expect(spotifyCalls()).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});
