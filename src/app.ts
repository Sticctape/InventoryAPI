// The Hono app and its helpers. The Worker entry point is src/index.ts: workerd only accepts
// handlers and Durable Object classes as named exports of the entry module, so helpers live here.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { QUEUE_ROLES, b64url, extractToken, roleForPassword, sha256Hex, signToken, verifyToken } from './auth';
import { BarAssistantError, COCKTAIL_INCLUDES, baGet, patient } from './ba';
import type { AppEnv, Env, Role } from './env';
import { defer, ip, limited, requireQueueRole, role } from './http';
import { canMake } from './can-make';
import { cocktail, markEightySix, menu } from './menu';
import { openBar, openBarSession } from './nights';
import { barState, closeNight, countOpenItemsTonight, touchNight } from './pos';
import { barEvent, pushBarClosed } from './pos-notify';
import { TAB_PUSH_TTL_S, MAX_PUSH_PER_TAB, fail, queueV2, registerPosRoutes, tabFromHeader } from './pos-routes';
import { registerCreatorRoutes } from './creator';
import { registerFeaturedRoutes } from './featured';
import { registerGuestLinkRoutes } from './guest-link';
import { registerBottleRoutes } from './bottle-routes';
import { kioskIsOn, registerKioskRoutes } from './kiosk';
import { registerOptionRoutes } from './option-routes';
import { menuWithOptions } from './options';
import { registerPartyRoutes } from './party-routes';
import { registerInventoryRoutes } from './inventory-routes';
import { drawPreview, keptOff } from './library-preview';
import { registerShoppingRoutes } from './shopping';
import { nowPlaying, registerSpotifyRoutes } from './spotify';
import { cocktailPages, registerUnlockRoutes } from './unlocks';
import { withSecurityHeaders } from './security';
import { shuffle } from './shuffle';
import { type Cocktail, canSeeSpecs, fromBa, viewFor } from './views';
import { broadcast, hubStub, queueEvent, vapidKeys } from './notify';
import { isAllowedPushEndpoint, validKey } from './webpush';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const app = new Hono<AppEnv>().basePath('/api/v2');

const allowedOrigins = (env: Env) => env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean);

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

// First, so it also covers CORS refusals, errors and 404s.
app.use('*', async (c, next) => {
  await next();
  const res = withSecurityHeaders(c.res);
  if (res !== c.res) c.res = res;
  // Only what a route marks as cacheable may be kept. The rest is the login token, who you are, refusals and errors.
  if (!c.res.headers.has('Cache-Control') && c.req.method !== 'OPTIONS') c.header('Cache-Control', 'no-store');
});

app.use('*', async (c, next) => {
  const origins = allowedOrigins(c.env);
  const origin = c.req.header('Origin');
  if (origin && !origins.includes(origin)) return c.json({ error: 'CORS origin not allowed' }, 403);
  return cors({
    origin: origins,
    allowHeaders: ['Content-Type', 'Authorization', 'X-Staff-Token', 'X-Tab-Key', 'X-Kiosk-Key', 'Idempotency-Key', 'X-POS'],
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  })(c, next);
});

app.use('*', async (c, next) => {
  const session = await verifyToken(extractToken(c.req.raw), c.env);
  c.set('session', session?.kiosk && !await kioskIsOn(c.env, session.kiosk) ? null : session);
  await next();
  // Anything that can carry specs or personal data varies by who is asking.
  c.header('Vary', 'Origin, Authorization, X-Staff-Token, X-Tab-Key, X-POS', { append: false });
});

function cacheFor(c: Context<AppEnv>, seconds: number) {
  c.header('Cache-Control', canSeeSpecs(role(c)) ? 'private, no-store' : `public, max-age=${seconds}`);
}

app.onError((err, c) => {
  if (err instanceof BarAssistantError) {
    return c.json({ error: err.status === 404 ? 'Not found' : 'Bar data temporarily unavailable' }, err.status === 404 ? 404 : 502);
  }
  console.error('Unhandled error', c.req.path, err);
  return c.json({ error: 'Server error' }, 500);
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

app.post('/login', async c => {
  if (await limited(c.env.LOGIN_LIMITER, `login:${ip(c)}`)) {
    return c.json({ error: 'Too many attempts, try again in a minute' }, 429);
  }
  const body = await c.req.json().catch(() => null) as { password?: unknown } | null;
  const matched = await roleForPassword(body?.password, c.env);
  if (!matched) return c.json({ error: 'Invalid password' }, 401);
  return c.json({ ok: true, role: matched, token: await signToken(matched, c.env) });
});

app.get('/me', c => c.json({ role: role(c) }));

// ---------------------------------------------------------------------------
// Bar Assistant reads
// ---------------------------------------------------------------------------

app.get('/bar', async c => {
  const [bar, state] = await Promise.all([
    // Only the name and blurb come from Bar Assistant. Without them the bar is still open and taking orders.
    baGet<any>(c.env, `/bars/${encodeURIComponent(c.env.BA_BAR)}`, { snapshot: true }).catch(() => ({})),
    barState(c.env),
  ]);
  const b = bar.data ?? bar;
  c.header('Cache-Control', 'no-store');
  // Only pick display fields: the BA bar resource also carries invite codes and search tokens.
  return c.json({
    name: b.name ?? null,
    subtitle: b.subtitle ?? null,
    description: b.description ?? null,
    ...state, // open, opened_at, night_id, paused, pause_message, eighty_six, party, off_menu
    ...await nowPlaying(c, state.open), // signed-in only
  });
});

// Each cocktail carries `eighty_six` (out tonight). 86'd drinks stay listed so the UI can grey them out.
app.get('/menu', async c => {
  const [data, bar] = await Promise.all([menuWithOptions(c.env, role(c)), barState(c.env)]);
  cacheFor(c, 15);
  return c.json(markEightySix(data, bar.eighty_six));
});

const LIST_FILTERS: Record<string, string> = {
  q: 'filter[name]',
  ingredient: 'filter[ingredient_name]',
};
const LIST_ID_FILTERS: Record<string, string> = {
  tag: 'filter[tag_id]',
  glass: 'filter[glass_id]',
  method: 'filter[cocktail_method_id]',
  collection: 'filter[collection_id]',
};
const withStock = (x: Cocktail, can: Awaited<ReturnType<typeof canMake>>): Cocktail => ({ ...x, in_stock: can ? can.has(x.slug) : x.in_stock });
const SORTS = new Set(['name', '-name', 'created_at', '-created_at', 'abv', '-abv', 'average_rating', '-average_rating']);
const PER_PAGE = 24;

/**
 * One page of the shuffled library, in the shape Bar Assistant sends a page. Its own `random` shuffles again for every page, so
 * drinks would come up twice or never. Without filters it is the same read as the visitors' four, with a saved copy for an outage.
 */
async function shuffledPage(env: Env, filters: URLSearchParams, seed: string, page: number) {
  const all = await shuffle(await cocktailPages(env, filters.size ? { signal: patient() } : { snapshot: true }, filters), seed);
  const last = Math.max(1, Math.ceil(all.length / PER_PAGE));
  const at = Math.min(page, last);
  return { data: all.slice((at - 1) * PER_PAGE, at * PER_PAGE), meta: { current_page: at, last_page: last, total: all.length } };
}

/** Whatever was asked for, so a search or a page number can't get at the rest either. `total` is the whole library. */
async function signedOutLibrary(c: Context<AppEnv>) {
  const [all, can] = await Promise.all([cocktailPages(c.env), canMake(c)]);
  const drinks = await drawPreview(all.map(x => withStock(fromBa(x), can)));
  cacheFor(c, 300);
  return c.json({ data: drinks.map(d => viewFor(d, null)), meta: { page: 1, last_page: 1, total: all.length, preview: true } });
}

// `in_stock` is what we can make right now, the same answer POST /rounds goes by. Bar Assistant's own if we can't say.
app.get('/cocktails', async c => {
  const who = role(c);
  // A login that has ended is told so: four random drinks would look like the answer to a search.
  if (!who && extractToken(c.req.raw)) return fail(c, 401, 'login_required', 'Sign in first');
  if (!who) return signedOutLibrary(c);
  const params = new URLSearchParams({ bar_id: c.env.BA_BAR, include: COCKTAIL_INCLUDES, per_page: String(PER_PAGE) });
  for (const [ours, theirs] of Object.entries(LIST_FILTERS)) {
    const v = c.req.query(ours);
    if (v) params.set(theirs, v.slice(0, 80));
  }
  for (const [ours, theirs] of Object.entries(LIST_ID_FILTERS)) {
    const v = c.req.query(ours);
    if (v && /^\d{1,9}$/.test(v)) params.set(theirs, v);
  }
  const making = canMake(c);
  if (c.req.query('in_stock') === 'true') {
    const can = await making;
    if (can) params.set('filter[id]', [...can.values()].map(d => d.id).join('|') || '0');
    else params.set('filter[bar_shelf]', 'true');
  }
  const sort = c.req.query('sort');
  if (sort && SORTS.has(sort)) params.set('sort', sort);
  const asked = Number.parseInt(c.req.query('page') ?? '1', 10);
  const page = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 500) : 1;
  params.set('page', String(page));
  // The site makes up a new `seed` for every shuffle and sends it along for each page of it. Without one, every answer is a new shuffle.
  const seed = c.req.query('seed')?.slice(0, 80);

  const isDefault = [...params.keys()].length === 4 && page === 1;
  const [raw, can] = await Promise.all([
    sort === 'random'
      ? shuffledPage(c.env, new URLSearchParams([...params].filter(([key]) => key.startsWith('filter['))), seed || crypto.randomUUID(), page)
      : baGet<any>(c.env, `/cocktails?${params}`, isDefault ? { snapshot: true } : { signal: patient() }),
    making,
  ]);
  c.header('Cache-Control', canSeeSpecs(who) || (sort === 'random' && !seed) ? 'private, no-store' : 'private, max-age=300');
  return c.json({
    data: (raw.data ?? []).map((x: any) => viewFor(withStock(fromBa(x), can), who)),
    meta: {
      page: raw.meta?.current_page ?? 1,
      last_page: raw.meta?.last_page ?? 1,
      total: raw.meta?.total ?? null,
    },
  });
});

app.get('/cocktails/:slug', async c => {
  const slug = c.req.param('slug');
  if (!/^[a-z0-9-]{1,120}$/i.test(slug)) return c.json({ error: 'Not found' }, 404);
  const [full, can] = await Promise.all([cocktail(c.env, slug, patient()), canMake(c)]);
  // Bar Assistant finds a drink by its number too, and counting up would list the library to anyone.
  if (!role(c) && (full.slug !== slug || keptOff(slug))) return c.json({ error: 'Not found' }, 404);
  const data = viewFor(withStock(full, can), role(c));
  cacheFor(c, 300);
  return c.json(data);
});

// ---------------------------------------------------------------------------
// Bar open / close
// ---------------------------------------------------------------------------

// Older staff endpoints: not signed in -> 401; signed in without a queue role -> 403 (a 401 would make
// the site drop the guest's login).
function staffOnly(c: Context<AppEnv>): Role | Response {
  const r = requireQueueRole(c);
  if (r) return r;
  return c.get('session') ? c.json({ error: 'Bar staff only' }, 403) : c.json({ error: 'Unauthorized' }, 401);
}

app.post('/bar/open', async c => {
  const r = staffOnly(c);
  if (r instanceof Response) return r;
  const session = await openBar(c.env, r);
  await touchNight(c.env, session!.id);
  const bar = await barState(c.env);
  defer(c, broadcast(c.env, queueEvent('bar.opened')));
  defer(c, barEvent(c.env, bar));
  return c.json({ open: true, session, bar });
});

// Body { open_items?: 'cancel' | 'complete' }. With open items and no choice: 409 open_items so the UI
// can ask. With no body at all the bar just closes and open items are cancelled ("Bar closed").
app.post('/bar/close', async c => {
  const r = staffOnly(c);
  if (r instanceof Response) return r;
  const text = await c.req.text().catch(() => '');
  let mode: 'cancel' | 'complete' = 'cancel';
  if (text.trim()) {
    let body: any;
    try { body = JSON.parse(text); } catch { return fail(c, 400, 'bad_request', 'Invalid JSON'); }
    const choice = body?.open_items;
    if (choice !== undefined && choice !== 'cancel' && choice !== 'complete') {
      return fail(c, 400, 'bad_request', "open_items must be 'cancel' or 'complete'");
    }
    if (choice === undefined) {
      const count = await countOpenItemsTonight(c.env);
      if (count > 0) return fail(c, 409, 'open_items', `${count} drink${count === 1 ? ' is' : 's are'} still open`, { count });
    } else {
      mode = choice;
    }
  }
  const wasOpen = !!(await openBarSession(c.env));
  const closed = wasOpen ? await closeNight(c.env, mode, r) : null;
  const affected = closed?.affected ?? 0;
  if (closed?.mode === 'cancel') defer(c, pushBarClosed(c.env, closed.items));
  if (wasOpen) {
    defer(c, broadcast(c.env, queueEvent('bar.closed')));
    defer(c, barEvent(c.env, await barState(c.env)));
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ open: false, affected });
});

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

// { bar, open, done }. A signed-in guest gets 403, so the site does not treat it as a dead login.
app.get('/queue', async c => {
  if (!requireQueueRole(c)) {
    return c.get('session') ? fail(c, 403, 'forbidden', 'Bar staff only') : fail(c, 401, 'login_required', 'Sign in first');
  }
  c.header('Cache-Control', 'no-store');
  return c.json(await queueV2(c.env));
});

// ---------------------------------------------------------------------------
// Realtime queue: one-time WebSocket tickets
// ---------------------------------------------------------------------------

export const TICKET_TTL_MS = 30_000;

// Browsers cannot send Authorization on a WebSocket upgrade, so staff trade their token for a
// random ticket that is valid for 30 seconds and works once. Only its SHA-256 is stored.
app.post('/queue/ticket', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  if (!QUEUE_ROLES.includes(session.role)) return c.json({ error: 'Bar staff only' }, 403);
  const now = Date.now();
  const ticket = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM ws_tickets WHERE expires_at <= ?').bind(now),
    c.env.DB.prepare('INSERT INTO ws_tickets (ticket_hash, role, session_exp, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(ticket), session.role, session.exp, now + TICKET_TTL_MS),
  ]);
  c.header('Cache-Control', 'no-store');
  return c.json({ ticket, expires_in: TICKET_TTL_MS / 1000 });
});

// Deletes the ticket (whatever its state) and returns its grant only if it was still valid.
export async function consumeTicket(env: Env, ticket: string | null) {
  if (!ticket || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
  const row = await env.DB.prepare('DELETE FROM ws_tickets WHERE ticket_hash = ? RETURNING role, session_exp, expires_at')
    .bind(await sha256Hex(ticket)).first<{ role: Role; session_exp: number; expires_at: number }>();
  if (!row || row.expires_at <= Date.now()) return null;
  if (!QUEUE_ROLES.includes(row.role) || row.session_exp <= Date.now() / 1000) return null;
  return { role: row.role, exp: row.session_exp };
}

// GET /api/v2/queue/ws?ticket=... Handled outside Hono so the 101 response (with its webSocket)
// is passed through untouched by response middleware.
export async function handleQueueSocket(req: Request, env: Env): Promise<Response> {
  const json = (status: number, error: string) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
  if (req.method !== 'GET') return json(405, 'Method not allowed');
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json(426, 'Expected WebSocket upgrade');
  const origin = req.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) return json(403, 'Origin not allowed');
  const hub = hubStub(env);
  if (!hub) return json(503, 'Realtime queue not configured');
  const grant = await consumeTicket(env, new URL(req.url).searchParams.get('ticket'));
  if (!grant) return json(401, 'Invalid or expired ticket');
  const headers = new Headers(req.headers);
  headers.set('X-Hub-Role', grant.role);
  headers.set('X-Hub-Exp', String(grant.exp));
  return hub.fetch('https://queue-hub/connect', { method: 'GET', headers });
}

// ---------------------------------------------------------------------------
// Web Push (guests are told when their order is Ready or Declined)
// ---------------------------------------------------------------------------

export const MAX_PUSH_PER_SESSION = 5;

app.get('/push/key', c => {
  const keys = vapidKeys(c.env);
  if (!keys) return c.json({ error: 'Push notifications are not configured' }, 503);
  c.header('Cache-Control', 'public, max-age=3600');
  return c.json({ key: keys.publicKey });
});

app.post('/push/subscribe', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  if (!vapidKeys(c.env)) return c.json({ error: 'Push notifications are not configured' }, 503);
  // Body is PushSubscription.toJSON(): { endpoint, expirationTime, keys: { p256dh, auth } }
  const body = await c.req.json().catch(() => null) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : '';
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  if (!endpoint || endpoint.length > 1024 || !isAllowedPushEndpoint(endpoint)
    || !validKey(p256dh, 65, 4) || !validKey(auth, 16)) {
    return c.json({ error: 'Invalid push subscription' }, 400);
  }
  // With X-Tab-Key the subscription is bound to the tab (POS v2 pushes) and outlives the login.
  const tab = await tabFromHeader(c);
  if (tab instanceof Response) return tab;
  const hash = await sha256Hex(session.jti);
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE expires_at <= ?').bind(now).run();
  const others = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE session_hash = ? AND endpoint != ?')
    .bind(hash, endpoint).first<{ n: number }>();
  if ((others?.n ?? 0) >= MAX_PUSH_PER_SESSION) return c.json({ error: 'Too many devices for this session' }, 429);
  if (tab) {
    const forTab = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE tab_id = ? AND endpoint != ?')
      .bind(tab.id, endpoint).first<{ n: number }>();
    if ((forTab?.n ?? 0) >= MAX_PUSH_PER_TAB) return c.json({ error: 'Too many devices for this tab' }, 429);
  }
  const expires = tab ? Math.max(session.exp, now + TAB_PUSH_TTL_S) : session.exp;
  await c.env.DB.prepare(
    `INSERT INTO push_subscriptions (endpoint, session_hash, p256dh, auth, expires_at, tab_id) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET session_hash = excluded.session_hash, p256dh = excluded.p256dh,
       auth = excluded.auth, expires_at = MAX(excluded.expires_at, CASE WHEN push_subscriptions.tab_id IS NOT NULL
         AND excluded.tab_id IS NULL THEN push_subscriptions.expires_at ELSE 0 END),
       tab_id = COALESCE(excluded.tab_id, push_subscriptions.tab_id)`,
  ).bind(endpoint, hash, p256dh, auth, expires, tab?.id ?? null).run();
  return c.json({ ok: true }, 201);
});

// Body { endpoint } removes that subscription; no body removes all of this session's subscriptions.
app.delete('/push/subscribe', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const hash = await sha256Hex(session.jti);
  const tab = await tabFromHeader(c);
  const tabId = tab && !(tab instanceof Response) ? tab.id : null;
  const body = await c.req.json().catch(() => null) as { endpoint?: unknown } | null;
  if (typeof body?.endpoint === 'string') {
    // The tab's own device may remove its subscription even after its login changed.
    await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND (session_hash = ? OR (tab_id IS NOT NULL AND tab_id = ?))')
      .bind(body.endpoint, hash, tabId).run();
  } else {
    await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE session_hash = ?').bind(hash).run();
  }
  return c.json({ ok: true });
});

registerPosRoutes(app);
registerCreatorRoutes(app);
registerFeaturedRoutes(app);
registerPartyRoutes(app);
registerBottleRoutes(app);
registerInventoryRoutes(app);
registerUnlockRoutes(app);
registerShoppingRoutes(app);
registerOptionRoutes(app);
registerKioskRoutes(app);
registerGuestLinkRoutes(app);
registerSpotifyRoutes(app);

app.notFound(c => c.json({ error: 'Not found' }, 404));
