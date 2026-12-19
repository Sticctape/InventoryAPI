import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { QUEUE_ROLES, extractToken, roleForPassword, sha256Hex, signToken, verifyToken } from './auth';
import { BarAssistantError, baGet, barPath } from './ba';
import type { AppEnv, Env, Role } from './env';
import {
  MAX_OPEN_PER_GUEST, STAFF_STATUSES, closeBar, countOpenForGuest, createOrder, getOrder,
  openBar, openBarSession, ordersForGuest, publicOrder, queue, setStatus,
} from './orders';
import { type Cocktail, canSeeSpecs, fromBa, viewFor } from './views';

/* eslint-disable @typescript-eslint/no-explicit-any */

const app = new Hono<AppEnv>().basePath('/api/v2');

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

app.use('*', async (c, next) => {
  const origins = c.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean);
  const origin = c.req.header('Origin');
  if (origin && !origins.includes(origin)) return c.json({ error: 'CORS origin not allowed' }, 403);
  return cors({
    origin: origins,
    allowHeaders: ['Content-Type', 'Authorization', 'X-Staff-Token'],
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  })(c, next);
});

app.use('*', async (c, next) => {
  c.set('session', await verifyToken(extractToken(c.req.raw), c.env));
  await next();
  // Anything that can carry specs or personal data varies by who is asking.
  c.header('Vary', 'Origin, Authorization, X-Staff-Token', { append: false });
});

const role = (c: Context<AppEnv>): Role | null => c.get('session')?.role ?? null;
const ip = (c: Context<AppEnv>) => c.req.header('CF-Connecting-IP') || 'unknown';

async function limited(limiter: RateLimit | undefined, key: string) {
  if (!limiter) return false;
  return !(await limiter.limit({ key })).success;
}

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

async function cocktail(env: Env, slug: string): Promise<Cocktail> {
  const r = await baGet<any>(env, barPath(env, `/cocktails/${encodeURIComponent(slug)}`));
  return fromBa(r.data ?? r);
}

// Tonight's menu: Bar Assistant's public menu (enabled categories, inventory-aware items),
// each cocktail item enriched with its recipe and filtered by role.
async function menu(env: Env, who: Role | null) {
  const raw = await baGet<any>(env, barPath(env, '/menu'), { snapshot: true });
  const m = raw.data ?? raw;
  const categories = await Promise.all((m.categories ?? []).map(async (cat: any) => ({
    name: String(cat.name ?? ''),
    items: (await Promise.all((cat.items ?? []).map(async (item: any) => {
      const base = {
        type: String(item.type ?? 'cocktail'),
        slug: item.slug ?? null,
        name: String(item.name ?? ''),
        description: item.description ?? null,
        image: item.image ?? null,
        price: item.price ?? null,
      };
      if (base.type !== 'cocktail' || !base.slug) return { ...base, cocktail: null };
      try {
        return { ...base, cocktail: viewFor(await cocktail(env, base.slug), who) };
      } catch {
        return { ...base, cocktail: null };
      }
    }))),
  })));
  return { bar: m.bar ?? null, updated_at: m.updated_at ?? null, categories };
}

app.get('/bar', async c => {
  const [bar, session] = await Promise.all([
    baGet<any>(c.env, barPath(c.env), { snapshot: true }),
    openBarSession(c.env),
  ]);
  const b = bar.data ?? bar;
  c.header('Cache-Control', 'no-store');
  return c.json({
    name: b.name ?? null,
    subtitle: b.subtitle ?? null,
    description: b.description ?? null,
    image: b.images?.[0]?.url ?? null,
    open: !!session,
    opened_at: session?.opened_at ?? null,
  });
});

app.get('/menu', async c => {
  const data = await menu(c.env, role(c));
  cacheFor(c, 60);
  return c.json(data);
});

const LIST_FILTERS: Record<string, string> = {
  q: 'filter[name]',
  tag: 'filter[tag]',
  ingredient: 'filter[ingredient_name]',
  glass: 'filter[glass]',
  method: 'filter[method]',
  collection: 'filter[collection_id]',
};
const SORTS = new Set(['name', '-name', 'created_at', '-created_at', 'abv', '-abv', 'average_rating', '-average_rating', 'random']);

app.get('/cocktails', async c => {
  const params = new URLSearchParams();
  for (const [ours, theirs] of Object.entries(LIST_FILTERS)) {
    const v = c.req.query(ours);
    if (v) params.set(theirs, v.slice(0, 80));
  }
  if (c.req.query('in_stock') === 'true') params.set('filter[bar_shelf]', 'true');
  const sort = c.req.query('sort');
  if (sort && SORTS.has(sort)) params.set('sort', sort);
  const page = Number.parseInt(c.req.query('page') ?? '1', 10);
  params.set('page', String(Number.isFinite(page) && page > 0 ? Math.min(page, 500) : 1));

  const isDefault = [...params.keys()].length === 1 && params.get('page') === '1';
  const raw = await baGet<any>(c.env, barPath(c.env, `/cocktails?${params}`), { snapshot: isDefault });
  const who = role(c);
  cacheFor(c, 300);
  return c.json({
    data: (raw.data ?? []).map((x: any) => viewFor(fromBa(x), who)),
    meta: {
      page: raw.meta?.current_page ?? 1,
      last_page: raw.meta?.last_page ?? 1,
      total: raw.meta?.total ?? null,
      collections: raw.meta?.filters?.collections ?? [],
      tags: raw.meta?.filters?.tags ?? [],
      glasses: raw.meta?.filters?.glasses ?? [],
      methods: raw.meta?.filters?.methods ?? [],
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

function requireQueueRole(c: Context<AppEnv>) {
  const r = role(c);
  return r && QUEUE_ROLES.includes(r) ? r : null;
}

app.post('/bar/open', async c => {
  const r = requireQueueRole(c);
  if (!r) return c.json({ error: 'Unauthorized' }, 401);
  return c.json({ open: true, session: await openBar(c.env, r) });
});

app.post('/bar/close', async c => {
  if (!requireQueueRole(c)) return c.json({ error: 'Unauthorized' }, 401);
  await closeBar(c.env);
  return c.json({ open: false });
});

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

app.post('/orders', async c => {
  const session = c.get('session');
  if (!session) return c.json({ error: 'Sign in to order' }, 401);
  if (await limited(c.env.ORDER_LIMITER, `order:${session.jti}`)
    || await limited(c.env.ORDER_IP_LIMITER, `order-ip:${ip(c)}`)) {
    return c.json({ error: 'Slow down - too many orders, try again in a minute' }, 429);
  }

  const bar = await openBarSession(c.env);
  if (!bar) return c.json({ error: 'The bar is closed right now' }, 409);

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 40) : '';
  const slug = typeof body?.cocktail === 'string' ? body.cocktail.trim() : '';
  const qty = Number(body?.qty ?? 1);
  const notes = typeof body?.notes === 'string' ? body.notes.trim().slice(0, 120) : '';
  if (!name || !slug || !Number.isInteger(qty) || qty < 1 || qty > 4) {
    return c.json({ error: 'Missing or invalid fields' }, 400);
  }

  // Only drinks on tonight's menu (Bar Assistant hides out-of-stock inventory-aware items).
  const m = await menu(c.env, 'owner');
  const item = m.categories.flatMap(cat => cat.items).find(i => i.type === 'cocktail' && i.slug === slug);
  if (!item) return c.json({ error: "That drink isn't on tonight's menu" }, 400);

  const hash = await sha256Hex(session.jti);
  if (session.role !== 'owner' && session.role !== 'staff'
    && (await countOpenForGuest(c.env, hash)) >= MAX_OPEN_PER_GUEST) {
    return c.json({ error: `You already have ${MAX_OPEN_PER_GUEST} drinks on the way` }, 429);
  }

  const order = await createOrder(c.env, {
    bar_session_id: bar.id, session_hash: hash, guest_name: name,
    cocktail_slug: slug, cocktail_name: item.name, qty, notes,
  }, session.role);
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
  return c.json(publicOrder((await setStatus(c.env, order, 'Cancelled', session.role))!));
});

app.post('/orders/:id/status', async c => {
  const r = requireQueueRole(c);
  if (!r) return c.json({ error: 'Unauthorized' }, 401);
  const order = await getOrder(c.env, c.req.param('id'));
  if (!order) return c.json({ error: 'Order not found' }, 404);
  const body = await c.req.json().catch(() => null) as { status?: unknown; reason?: unknown } | null;
  const status = typeof body?.status === 'string' ? body.status : '';
  if (!(STAFF_STATUSES as readonly string[]).includes(status)) return c.json({ error: 'Invalid status' }, 400);
  const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 120) || null : null;
  return c.json(publicOrder((await setStatus(c.env, order, status, r, reason))!));
});

app.get('/queue', async c => {
  if (!requireQueueRole(c)) return c.json({ error: 'Unauthorized' }, 401);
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

app.notFound(c => c.json({ error: 'Not found' }, 404));

export default app;
