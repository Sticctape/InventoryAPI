// The Hono app and its helpers. The Worker entry point is src/index.ts: workerd only accepts
// handlers and Durable Object classes as named exports of the entry module, so helpers live here.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { QUEUE_ROLES, b64url, extractToken, roleForPassword, sha256Hex, signToken, verifyToken } from './auth';
import { BarAssistantError, COCKTAIL_INCLUDES, baGet } from './ba';
import type { AppEnv, Env, Role } from './env';
import { defer, ip, limited, requireQueueRole, role } from './http';
import { cocktail, markEightySix, menu } from './menu';
import {
  MAX_OPEN_PER_GUEST, STAFF_STATUSES, countOpenForGuest, createOrder, getOrder,
  openBar, openBarSession, ordersForGuest, publicOrder, queue, setStatus,
} from './orders';
import { barState, closeNight, countOpenItemsTonight, currentNight, eightySix, touchNight } from './pos';
import { barEvent, pushBarClosed } from './pos-notify';
import { TAB_PUSH_TTL_S, MAX_PUSH_PER_TAB, fail, queueV2, registerPosRoutes, tabFromHeader } from './pos-routes';
import { registerCreatorRoutes } from './creator';
import { registerFeaturedRoutes } from './featured';
import { registerBottleRoutes } from './bottle-routes';
import { registerKioskRoutes } from './kiosk';
import { registerOptionRoutes } from './option-routes';
import { menuWithOptions } from './options';
import { registerPartyRoutes } from './party-routes';
import { registerShoppingRoutes } from './shopping';
import { nowPlaying, registerSpotifyRoutes } from './spotify';
import { registerUnlockRoutes } from './unlocks';
import { withSecurityHeaders } from './security';
import { cleanOptional, cleanText } from './text';
import { canSeeSpecs, fromBa, viewFor } from './views';
import {
  PUSH_STATUSES, broadcast, hubStub, ntfyNewOrder, pushOrderStatus, queueEvent, vapidKeys,
} from './notify';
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
  c.set('session', await verifyToken(extractToken(c.req.raw), c.env));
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
    baGet<any>(c.env, `/bars/${encodeURIComponent(c.env.BA_BAR)}`),
    barState(c.env),
  ]);
  const b = bar.data ?? bar;
  c.header('Cache-Control', 'no-store');
  // Only pick display fields: the BA bar resource also carries invite codes and search tokens.
  return c.json({
    name: b.name ?? null,
    subtitle: b.subtitle ?? null,
    description: b.description ?? null,
    ...state, // open, opened_at, night_id, paused, pause_message, eighty_six, party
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
const SORTS = new Set(['name', '-name', 'created_at', '-created_at', 'abv', '-abv', 'average_rating', '-average_rating']);

app.get('/cocktails', async c => {
  const params = new URLSearchParams({ bar_id: c.env.BA_BAR, include: COCKTAIL_INCLUDES, per_page: '24' });
  for (const [ours, theirs] of Object.entries(LIST_FILTERS)) {
    const v = c.req.query(ours);
    if (v) params.set(theirs, v.slice(0, 80));
  }
  for (const [ours, theirs] of Object.entries(LIST_ID_FILTERS)) {
    const v = c.req.query(ours);
    if (v && /^\d{1,9}$/.test(v)) params.set(theirs, v);
  }
  if (c.req.query('in_stock') === 'true') params.set('filter[bar_shelf]', 'true');
  const sort = c.req.query('sort');
  if (sort && SORTS.has(sort)) params.set('sort', sort);
  const page = Number.parseInt(c.req.query('page') ?? '1', 10);
  params.set('page', String(Number.isFinite(page) && page > 0 ? Math.min(page, 500) : 1));

  const isDefault = [...params.keys()].length === 4 && params.get('page') === '1';
  const raw = await baGet<any>(c.env, `/cocktails?${params}`, { snapshot: isDefault });
  const who = role(c);
  cacheFor(c, 300);
  return c.json({
    data: (raw.data ?? []).map((x: any) => viewFor(fromBa(x), who)),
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
  const data = viewFor(await cocktail(c.env, slug), role(c));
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
// can ask. The deployed legacy site sends no body at all: then the bar just closes and any open POS v2
// items are cancelled ("Bar closed"), as before. Leftover legacy /orders are cancelled in every mode
// (closeNight, same transaction as the close).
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
// Orders
// ---------------------------------------------------------------------------

// Free text goes through the same sanitizer as POS v2 (src/text.ts).
const LEGACY_NAME_MAX = 40;
const LEGACY_NOTES_MAX = 120;
const LEGACY_REASON_MAX = 120;

app.post('/orders', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Sign in to order' }, 401);
  if (await limited(c.env.ORDER_LIMITER, `order:${session.jti}`)
    || await limited(c.env.ORDER_IP_LIMITER, `order-ip:${ip(c)}`)) {
    return c.json({ error: 'Slow down - too many orders, try again in a minute' }, 429);
  }

  const bar = await currentNight(c.env);
  if (!bar) return c.json({ error: 'The bar is closed right now' }, 409);
  if (bar.paused) return c.json({ error: bar.pause_message || 'Ordering is paused for a moment', code: 'paused', message: bar.pause_message }, 409);

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const name = cleanText(body?.name, LEGACY_NAME_MAX);
  const slug = typeof body?.cocktail === 'string' ? body.cocktail.trim() : '';
  const qty = Number(body?.qty ?? 1);
  const notes = cleanText(body?.notes, LEGACY_NOTES_MAX);
  if (!name || !slug || !Number.isInteger(qty) || qty < 1 || qty > 4) {
    return c.json({ error: 'Missing or invalid fields' }, 400);
  }

  // Only drinks on tonight's menu (Bar Assistant hides out-of-stock inventory-aware items).
  const m = await menu(c.env, 'owner');
  const item = m.categories.flatMap((cat: any) => cat.items).find((i: any) => i.type === 'cocktail' && i.slug === slug);
  if (!item) return c.json({ error: "That drink isn't on tonight's menu" }, 400);
  if ((await eightySix(c.env, bar.id)).includes(slug)) return c.json({ error: `${item.name} just ran out`, code: 'unavailable' }, 409);

  const hash = await sha256Hex(session.jti);
  if (session.role !== 'owner' && session.role !== 'staff'
    && (await countOpenForGuest(c.env, hash)) >= MAX_OPEN_PER_GUEST) {
    return c.json({ error: `You already have ${MAX_OPEN_PER_GUEST} drinks on the way` }, 429);
  }

  const order = await createOrder(c.env, {
    bar_session_id: bar.id, session_hash: hash, guest_name: name,
    cocktail_slug: slug, cocktail_name: item.name, qty, notes,
  }, session.role);
  defer(c, broadcast(c.env, queueEvent('order.created', order)));
  defer(c, ntfyNewOrder(c.env, order!));
  c.header('Cache-Control', 'no-store');
  return c.json(publicOrder(order!), 201);
});

app.get('/orders/mine', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  c.header('Cache-Control', 'no-store');
  return c.json({ orders: (await ordersForGuest(c.env, await sha256Hex(session.jti))).map(publicOrder) });
});

app.get('/orders/:id', async c => {
  const id = c.req.param('id');
  if (!/^[A-F0-9]{10}$/.test(id)) return c.json({ error: 'Order not found' }, 404);
  const order = await getOrder(c.env, id);
  if (!order) return c.json({ error: 'Order not found' }, 404);
  c.header('Cache-Control', 'no-store');
  return c.json(publicOrder(order));
});

// Guests cancel their own order while it's still "Received"; staff/owner can cancel any open order.
app.delete('/orders/:id', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const order = await getOrder(c.env, c.req.param('id'));
  if (!order) return c.json({ error: 'Order not found' }, 404);
  const isStaff = QUEUE_ROLES.includes(session.role);
  if (!isStaff) {
    if (order.session_hash !== await sha256Hex(session.jti)) return c.json({ error: 'Not your order' }, 403);
    if (order.status !== 'Received') return c.json({ error: 'Order already in progress' }, 409);
  } else if (!['Received', 'Making', 'Ready'].includes(order.status)) {
    return c.json({ error: 'Order already finished' }, 409);
  }
  const updated = (await setStatus(c.env, order, 'Cancelled', session.role))!;
  defer(c, broadcast(c.env, queueEvent('order.updated', updated)));
  return c.json(publicOrder(updated));
});

app.post('/orders/:id/status', async c => {
  const r = staffOnly(c);
  if (r instanceof Response) return r;
  const order = await getOrder(c.env, c.req.param('id'));
  if (!order) return c.json({ error: 'Order not found' }, 404);
  const body = await c.req.json().catch(() => null) as { status?: unknown; reason?: unknown } | null;
  const status = typeof body?.status === 'string' ? body.status : '';
  if (!(STAFF_STATUSES as readonly string[]).includes(status)) return c.json({ error: 'Invalid status' }, 400);
  const reason = cleanOptional(body?.reason, LEGACY_REASON_MAX);
  const updated = (await setStatus(c.env, order, status, r, reason))!;
  defer(c, broadcast(c.env, queueEvent('order.updated', updated)));
  if (PUSH_STATUSES.includes(updated.status)) defer(c, pushOrderStatus(c.env, updated));
  return c.json(publicOrder(updated));
});

// POS v2 shape { bar, open, done } with ?v=2 or X-POS: 2; otherwise the legacy orders shape the
// deployed site still reads.
app.get('/queue', async c => {
  const v2 = c.req.query('v') === '2' || c.req.header('X-POS') === '2';
  if (!requireQueueRole(c)) {
    // v2 follows the POS error convention: a signed-in guest gets 403, so the site does not treat it as a dead login.
    if (v2) return c.get('session') ? fail(c, 403, 'forbidden', 'Bar staff only') : fail(c, 401, 'login_required', 'Sign in first');
    return c.get('session') ? c.json({ error: 'Bar staff only' }, 403) : c.json({ error: 'Unauthorized' }, 401);
  }
  if (v2) {
    c.header('Cache-Control', 'no-store');
    return c.json(await queueV2(c.env));
  }
  const bar = await openBarSession(c.env);
  c.header('Cache-Control', 'no-store');
  if (!bar) return c.json({ open: false, orders: { open: [], done: [] } });
  const q = await queue(c.env, bar.id);
  return c.json({
    open: true,
    opened_at: bar.opened_at,
    orders: { open: q.open.map(publicOrder), done: q.done.map(publicOrder) },
  });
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
registerUnlockRoutes(app);
registerShoppingRoutes(app);
registerOptionRoutes(app);
registerKioskRoutes(app);
registerSpotifyRoutes(app);

app.notFound(c => c.json({ error: 'Not found' }, 404));
