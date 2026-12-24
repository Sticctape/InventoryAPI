// Now playing: the bar's current Spotify song, on GET /bar while the bar is open, for signed-in people only.
// Signed out, nothing may hint at it: no field on /bar, and a cover address nobody can guess from the song.
//
// One request at a time asks Spotify, at most every CHECK_MS, and D1 shares its answer with everyone. /bar
// never waits for Spotify: it sends the last answer and refreshes it after the response. Guests' phones never
// talk to Spotify either, so the album art goes through this Worker.
import type { Context, Hono } from 'hono';
import type { AppEnv, Env } from './env';
import { b64url, secretCode } from './auth';
import { defer, jsonBody } from './http';
import { photoHeaders, readCapped, sniffImageType } from './photos';
import { fail, needOwner, ok } from './pos-routes';
import { cleanText } from './text';

type C = Context<AppEnv>;

const ACCOUNTS = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';
const SCOPE = 'user-read-currently-playing';

export const CHECK_MS = 15_000;
const TIMEOUT_MS = 5_000;                  // a token refresh plus a song read must fit inside CHECK_MS
const BAD_CLIENT_WAIT_MS = 5 * 60_000;     // wrong app credentials won't fix themselves in 15 seconds
const STATE_MS = 10 * 60_000;
const GRACE_MS = 20_000;                   // how long past its end a song may stay up before the next check
/** Spotify ends every approval this long after it was given; refreshing doesn't extend it. */
export const APPROVAL_MS = 180 * 24 * 3600_000;

export interface Song {
  title: string;
  artists: string;
  album: string;
  art: string | null;                      // our own path, see handleSongArt
  url: string;                             // the song on Spotify (their terms require the link)
}

interface Row {
  state: string | null;
  state_expires: number | null;
  refresh_token: string | null;
  connected_at: number | null;
  access_token: string | null;
  access_expires: number | null;
  next_check: number;
  song: string | null;
  song_until: number | null;
  problem: string | null;
}

const configured = (env: Env) => !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET);
const readRow = (env: Env) => env.DB.prepare('SELECT * FROM spotify WHERE id = 1').first<Row>();
// As stored: `art` is Spotify's image id. Everything that leaves the Worker goes through songNow.
const storedSong = (row: Row | null): Song | null =>
  row?.refresh_token && row.song && (row.song_until ?? 0) > Date.now() ? JSON.parse(row.song) as Song : null;
// Spotify's image ids are public, so ours must not be one: /song-art/ would answer "is this song playing?" to anyone.
const artCode = (env: Env, id: string) => secretCode(`song-art:${id}`, env);
async function songNow(env: Env, row: Row | null): Promise<Song | null> {
  const song = storedSong(row);
  return song && { ...song, art: song.art && `${SONG_ART_PREFIX}${await artCode(env, song.art)}` };
}

// Must match the Spotify app's redirect URI exactly, so it never depends on where the owner came from.
const redirectUri = (env: Env) => `${env.ALLOWED_ORIGINS.split(',')[0]!.trim()}/now-playing/`;

// ---------------------------------------------------------------------------
// Talking to Spotify
// ---------------------------------------------------------------------------

class SpotifyError extends Error {
  constructor(public status: number, public code: string, public retryAfterMs = 0) { super(`Spotify ${status} ${code}`); }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function call(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.json().catch(() => null) as any;
  if (res.ok) return body;                 // null for 204: nothing is playing
  const seconds = Number(res.headers.get('Retry-After'));
  throw new SpotifyError(res.status, typeof body?.error === 'string' ? body.error : '', seconds > 0 ? seconds * 1000 : 0);
}

async function tokens(env: Env, form: Record<string, string>) {
  const t = await call(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}` },
    body: new URLSearchParams(form),
  });
  if (typeof t?.access_token !== 'string') throw new SpotifyError(502, 'no_token');
  return {
    access: t.access_token as string,
    expires: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    refresh: typeof t.refresh_token === 'string' && t.refresh_token ? t.refresh_token as string : null,
  };
}

/** The song as we store it, or null for anything we can't show: paused, an ad, a podcast, a file from the owner's computer. */
export function songFrom(playing: any): { song: Song; left: number } | null {
  const t = playing?.item;
  if (!playing?.is_playing || t?.type !== 'track' || t.is_local || !/^[A-Za-z0-9]{10,40}$/.test(t.id ?? '')) return null;
  const title = cleanText(t.name, 200);
  const artists = cleanText((t.artists ?? []).map((a: any) => a?.name).filter(Boolean).join(', '), 200);
  if (!title || !artists) return null;
  // The smallest cover that is still sharp at the size we show it (Spotify has 64, 300 and 640).
  const covers = [...(t.album?.images ?? [])].sort((a: any, b: any) => (a?.width ?? 0) - (b?.width ?? 0));
  const cover = covers.find((i: any) => i?.width >= 200) ?? covers.at(-1);
  const art = /^https:\/\/i\.scdn\.co\/image\/([0-9a-f]{40})$/.exec(cover?.url ?? '')?.[1];
  return {
    song: {
      title, artists, album: cleanText(t.album?.name, 200),
      art: art ?? null,
      url: `https://open.spotify.com/track/${t.id}`,
    },
    left: Math.max(0, (Number(t.duration_ms) || 0) - (Number(playing.progress_ms) || 0)),
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// Asks Spotify if nobody has in the last CHECK_MS. Never throws for Spotify's sake.
async function check(env: Env): Promise<void> {
  const now = Date.now();
  const row = await env.DB.prepare(
    'UPDATE spotify SET next_check = ? WHERE id = 1 AND next_check <= ? AND refresh_token IS NOT NULL RETURNING *',
  ).bind(now + CHECK_MS, now).first<Row>();
  if (!row) return;
  let refresh = row.refresh_token!;
  // Only touches the connection this check started with: the owner may disconnect or reconnect meanwhile.
  const save = (set: string, ...args: unknown[]) =>
    env.DB.prepare(`UPDATE spotify SET ${set} WHERE id = 1 AND refresh_token = ?`).bind(...args, refresh).run();
  try {
    let access = row.access_token;
    if (!access || (row.access_expires ?? 0) < now + 30_000) {
      const t = await tokens(env, { grant_type: 'refresh_token', refresh_token: refresh });
      // Spotify may replace the refresh token, and the old one then stops working: store it before anything else.
      await save('access_token = ?, access_expires = ?, refresh_token = ?', t.access, t.expires, t.refresh ?? refresh);
      refresh = t.refresh ?? refresh;
      access = t.access;
    }
    const playing = songFrom(await call(`${API}/me/player/currently-playing`, { headers: { Authorization: `Bearer ${access}` } }));
    await save('song = ?, song_until = ?, problem = NULL',
      playing ? JSON.stringify(playing.song) : null, playing ? Date.now() + playing.left + GRACE_MS : null);
  } catch (err) {
    const e = err instanceof SpotifyError ? err : null;
    if (e?.code === 'invalid_grant') {     // expired after 180 days, or removed in the owner's Spotify settings
      await save("refresh_token = NULL, access_token = NULL, song = NULL, problem = 'expired'");
    } else if (e?.code === 'invalid_client') {
      await save("song = NULL, problem = 'bad_client', next_check = ?", Date.now() + BAD_CLIENT_WAIT_MS);
    } else if (e?.status === 401) {
      await save('access_token = NULL');   // the next check gets a new one
    } else if (e?.status === 403) {        // no Premium, or this account isn't on the app's user list
      await save("song = NULL, problem = 'refused', next_check = ?", Date.now() + BAD_CLIENT_WAIT_MS);
    } else if (e?.retryAfterMs) {
      await save('next_check = ?', Date.now() + Math.max(e.retryAfterMs, CHECK_MS));
    }
    // Anything else is a hiccup: the song stays up until it should be over.
    console.error('Spotify check failed', err instanceof Error ? err.message : err);
  }
}

/** For GET /bar: the field for signed-in people, nothing at all for the rest. Trouble here means no song, never a failed /bar. */
export async function nowPlaying(c: C, open: boolean): Promise<{ now_playing?: Song | null }> {
  return c.get('session') ? { now_playing: await currentSong(c, open) } : {};
}

async function currentSong(c: C, open: boolean): Promise<Song | null> {
  if (!open || !configured(c.env)) return null;
  try {
    const row = await readRow(c.env);
    if (row?.refresh_token && row.next_check <= Date.now()) defer(c, check(c.env));
    return await songNow(c.env, row);
  } catch (err) {
    console.error('Now playing failed', err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Album art: GET /api/v2/song-art/<code>, only for the song that is playing. An <img> can't send a login, so the
// code is the permission: only signed-in people are told it.
// ---------------------------------------------------------------------------

export const SONG_ART_PREFIX = '/api/v2/song-art/';
const MAX_ART_BYTES = 1024 * 1024;
const DAY = 24 * 3600;

export async function handleSongArt(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  const url = new URL(req.url);
  const code = /^[0-9a-f]{40}$/.exec(url.pathname.slice(SONG_ART_PREFIX.length))?.[0];
  const notFound = () => Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (!code) return notFound();
  const send = (body: BodyInit | null, type: string) => {
    const headers = photoHeaders(type, `"${code}"`, DAY);
    headers.set('Cache-Control', `private, max-age=${DAY}, immutable`);
    return new Response(req.method === 'HEAD' ? null : body, { headers });
  };

  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = new Request(`${url.origin}${SONG_ART_PREFIX}${code}`);
  const hit = await cache?.match(cacheKey);
  if (hit) return send(hit.body, hit.headers.get('Content-Type')!);

  const id = storedSong(await readRow(env))?.art;
  if (!id || await artCode(env, id) !== code) return notFound();
  const res = await fetch(`https://i.scdn.co/image/${id}`, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  const bytes = res?.ok ? await readCapped(res, MAX_ART_BYTES) : null;
  const type = bytes && sniffImageType(bytes);
  if (!bytes || !type) return notFound();
  if (cache) ctx?.waitUntil(cache.put(cacheKey, new Response(bytes.slice(), { headers: photoHeaders(type, `"${code}"`, DAY) })));
  return send(bytes.slice(), type);
}

// ---------------------------------------------------------------------------
// The owner's side: connect, look, disconnect
// ---------------------------------------------------------------------------

async function status(env: Env) {
  const row = await readRow(env);
  const connected = !!row?.refresh_token;
  return {
    configured: configured(env),
    connected,
    ends_at: connected && row.connected_at ? new Date(row.connected_at + APPROVAL_MS).toISOString() : null,
    problem: row?.problem ?? null,
    song: await songNow(env, row),
    redirect_uri: redirectUri(env),
  };
}

export function registerSpotifyRoutes(app: Hono<AppEnv>) {
  // Asks Spotify even while the bar is closed, so the owner can test it.
  app.get('/spotify', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    if (configured(c.env)) await check(c.env);
    return ok(c, await status(c.env));
  });

  // Returns Spotify's approval page. The state proves that the code coming back belongs to a connect the owner started.
  app.post('/spotify/start', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    if (!configured(c.env)) return fail(c, 503, 'not_configured', 'Spotify is not set up yet');
    const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
    await c.env.DB.prepare('UPDATE spotify SET state = ?, state_expires = ? WHERE id = 1').bind(state, Date.now() + STATE_MS).run();
    return ok(c, {
      url: `${ACCOUNTS}/authorize?${new URLSearchParams({
        response_type: 'code', client_id: c.env.SPOTIFY_CLIENT_ID!, scope: SCOPE, redirect_uri: redirectUri(c.env), state,
      })}`,
    });
  });

  // Spotify sends the owner back to the site's /now-playing/ page, which posts the code here with the owner's login.
  app.post('/spotify/connect', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    if (!configured(c.env)) return fail(c, 503, 'not_configured', 'Spotify is not set up yet');
    const body = await jsonBody(c);
    const { code, state } = body ?? {};
    if (typeof code !== 'string' || !code || code.length > 2048 || typeof state !== 'string' || !state) {
      return fail(c, 400, 'bad_request', 'Spotify did not send an approval');
    }
    const used = await c.env.DB.prepare(
      'UPDATE spotify SET state = NULL, state_expires = NULL WHERE id = 1 AND state = ? AND state_expires > ? RETURNING id',
    ).bind(state, Date.now()).first();
    if (!used) return fail(c, 400, 'stale', 'That approval is no longer valid. Press Connect again.');
    let t: Awaited<ReturnType<typeof tokens>>;
    try {
      t = await tokens(c.env, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(c.env) });
      if (!t.refresh) throw new SpotifyError(502, 'no_refresh_token');
    } catch (err) {
      console.error('Spotify connect failed', err instanceof Error ? err.message : err);
      return err instanceof SpotifyError && err.code === 'invalid_client'
        ? fail(c, 502, 'bad_client', 'Spotify does not accept the app\'s Client ID and secret. Check both in Cloudflare.')
        : fail(c, 502, 'spotify_failed', 'Spotify did not finish the connection. Press Connect again.');
    }
    await c.env.DB.prepare(
      `UPDATE spotify SET refresh_token = ?, connected_at = ?, access_token = ?, access_expires = ?, next_check = 0,
         song = NULL, song_until = NULL, problem = NULL WHERE id = 1`,
    ).bind(t.refresh, Date.now(), t.access, t.expires).run();
    await check(c.env);
    return ok(c, await status(c.env));
  });

  app.delete('/spotify', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    await c.env.DB.prepare(
      `UPDATE spotify SET state = NULL, state_expires = NULL, refresh_token = NULL, connected_at = NULL, access_token = NULL,
         access_expires = NULL, next_check = 0, song = NULL, song_until = NULL, problem = NULL WHERE id = 1`,
    ).run();
    return ok(c, await status(c.env));
  });
}
