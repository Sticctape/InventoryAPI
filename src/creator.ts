// Cocktail creator: guests and up describe a drink, the homelab creator service (creator-api.streeter.cc,
// behind a Cloudflare Access service token) designs one grounded riff on a book recipe. This Worker is the
// only client: it decides who the requester is, adds the shelf list from Bar Assistant, keeps each guest to
// their own creations, gives the owner the approval board, and trims the public gallery.
import type { Context, Hono } from 'hono';
import { baGet } from './ba';
import { CreatorError, creatorConfigured, creatorFetch } from './creator-client';
import { type PoolResult, giveBack, guestPoolOn, noAnswer, takeFromPool } from './creator-pool';
import type { AppEnv, Env, Role } from './env';
import { defer, ip, jsonBody, limited, role } from './http';
import { fail, tabFromHeader } from './pos-routes';
import { tabServed } from './served';
import { canSeeSpecs } from './views';
import { cleanText } from './text';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;

export const BRIEF_MIN = 8;
export const BRIEF_MAX = 400;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER_KEY_TTL = 60 * 24 * 3600;              // how long "this creation is yours" is remembered
const SHELF_TTL = 600;
const START_TIMEOUT_MS = 15_000;                    // starting a creation only queues it, so it answers fast
const PROVIDERS = ['default', 'local', 'anthropic', 'openai', 'google'];

const CREATOR_ROLE: Record<Role, 'guest' | 'friend' | 'staff' | 'owner'> = {
  customer: 'guest', friend: 'friend', staff: 'staff', owner: 'owner',
};

/** In-stock ingredient names from Bar Assistant (bar shelf), cached for 10 minutes. */
export async function shelfList(env: Env): Promise<string[]> {
  const cached = await env.CACHE.get('creator:shelf');
  if (cached) return JSON.parse(cached) as string[];
  const names = new Set<string>();
  for (let page = 1; page <= 10; page++) {
    const r = await baGet<any>(env, `/ingredients?filter[bar_shelf]=true&per_page=100&page=${page}`, { edge: false }); // an edge copy may be from before a change
    for (const i of r.data ?? []) if (i?.name) names.add(String(i.name));
    if (!r.meta || page >= Number(r.meta.last_page ?? 1)) break;
  }
  const list = [...names].sort();
  if (list.length) await env.CACHE.put('creator:shelf', JSON.stringify(list), { expirationTtl: SHELF_TTL });
  return list;
}

interface Requester { id: string; name: string; role: Role; tabId: string | null }

/** Who is asking. Guests need a tab (their name and their own history hang off it). */
async function requester(c: C): Promise<Requester | Response> {
  const session = c.get('session');
  if (!session) return fail(c, 401, 'login_required', 'Sign in first');
  const tab = await tabFromHeader(c);
  if (tab instanceof Response) return tab;
  if (tab) return { id: `tab:${tab.id}`, name: tab.name, role: session.role, tabId: tab.id };
  if (session.role === 'customer') return fail(c, 401, 'tab_required', 'Start a tab first');
  return { id: `${session.role}:${session.jti}`, name: session.role === 'owner' ? 'Owner' : '', role: session.role, tabId: null };
}

export const POOL_FULL = {
  now: 'The creator is busy with new guests. Try again in a few minutes. Once the bar has made you a drink, you get your own tries.',
  day: "New guests have used up today's tries. Once the bar has made you a drink, you get your own.",
};

/**
 * Which allowance a request draws on (src/creator-pool.ts): a served guest's own, the pool that guests the bar
 * has not served yet share, or neither (friends, staff, the pool switched off). Trouble reading it also counts
 * as neither: the request is then limited exactly as it was before the pool existed.
 */
async function allowance(env: Env, who: Requester): Promise<'served' | 'pooled' | 'none'> {
  if (who.role !== 'customer' || !who.tabId || !guestPoolOn(env)) return 'none';
  try {
    return await tabServed(env, who.tabId) ? 'served' : 'pooled';
  } catch (err) {
    console.error('Creator pool check failed', err);
    return 'none';
  }
}

const ownerKey = (id: string) => `creator:by:${id}`;

/** Fields a member of the public may see in the gallery: names and ingredients, no amounts or method. */
export function publicCreation(item: any) {
  const r = item.result ?? {};
  return {
    id: item.id,
    name: r.name,
    description: r.description,
    ingredients: (r.ingredients ?? []).map((i: any) => i.item),
    glass: r.glass,
    riffed_from: r.riffed_from ? { name: r.riffed_from.name, citation: r.riffed_from.citation } : null,
  };
}

/** Full spec for friends and up (and for the guest who made it). No brief, cost, model or trace. */
export function specCreation(item: any) {
  const r = item.result ?? {};
  return {
    ...publicCreation(item),
    ingredients: r.ingredients ?? [],
    method: r.method, garnish: r.garnish, house_prep: r.house_prep ?? [],
    why_it_works: r.why_it_works, changes: r.changes ?? [],
    also_influenced_by: r.also_influenced_by ?? null,
    notes_cited: (r.notes_cited ?? []).map((n: any) => ({ citation: n.citation })),
    abv: r.abv,
  };
}

/** A Find result: the book's own spec (never changed by the model) plus a one-line reason. */
export function foundView(p: any) {
  return {
    name: p.name, citation: p.citation, book: p.book, page: p.page,
    ingredients: p.ingredients ?? [], method: p.method ?? '', glass: p.glass ?? '', garnish: p.garnish ?? '', why: p.why ?? '',
  };
}

/** A requester's view of their own creation while it runs and after. */
function mineView(item: any) {
  const done = item.status === 'done' && item.result;
  const isFind = item.kind === 'find';
  return {
    id: item.id, kind: isFind ? 'find' : 'create', status: item.status, review_status: item.review_status, brief: item.brief, mode: item.mode,
    created_at: item.created_at, queue_position: item.queue_position ?? null,
    progress: (item.progress ?? []).map((p: any) => p.step),
    error: item.status === 'failed' ? 'The creator could not finish this one. Try rewording it.' : null,
    drink: done && !isFind ? specCreation(item) : null,
    found: done && isFind ? (item.result.picks ?? []).map(foundView) : null,
    note: done && isFind ? item.result.note ?? null : null,
  };
}

function guard(c: C, err: unknown) {
  if (err instanceof CreatorError) {
    const code = err.status === 429 ? 'daily_limit' : err.status === 503 ? 'creator_busy' : err.status === 404 ? 'not_found' : 'creator_error';
    const msg = err.status === 422 || err.status === 429 || err.status === 503 || err.status === 404 ? err.detail : 'The cocktail creator had a problem';
    return fail(c, err.status, code, msg);
  }
  throw err;
}

export function registerCreatorRoutes(app: Hono<AppEnv>) {
  app.use('/creator/*', async (c, next) => {
    if (!creatorConfigured(c.env)) return fail(c, 503, 'creator_off', 'The cocktail creator is not set up');
    await next();
    c.header('Cache-Control', c.req.path.endsWith('/gallery') && !canSeeSpecs(role(c)) ? 'public, max-age=120' : 'no-store');
  });

  // Start a creation. 202 + id; poll GET /creator/creations/:id.
  app.post('/creator/creations', async c => {
    const who = await requester(c);
    if (who instanceof Response) return who;
    const body = await jsonBody<{ brief?: unknown; mode?: unknown; provider?: unknown; kind?: unknown }>(c);
    const kind = body?.kind === 'find' ? 'find' : 'create';
    const brief = cleanText(body?.brief, BRIEF_MAX + 1);
    if (brief.length < BRIEF_MIN) return fail(c, 400, 'brief_short', 'Tell us a bit more about the drink you want');
    if (brief.length > BRIEF_MAX) return fail(c, 400, 'brief_long', `Keep it under ${BRIEF_MAX} characters`);
    let mode = body?.mode === 'dream' ? 'dream' : 'shelf';
    const provider = typeof body?.provider === 'string' && PROVIDERS.includes(body.provider) ? body.provider : 'default';
    if (provider !== 'default' && who.role !== 'owner') return fail(c, 403, 'forbidden', 'Only the owner can pick the model');
    // Limits come after validation so a typo doesn't burn a try. Per person first (a party shares one home IP,
    // so one guest spamming must not lock everyone else out), then a looser per-IP ceiling for guests the bar has
    // not served yet. Everyone else skips that one, so nobody on the house Wi-Fi can use it up for them.
    const from = await allowance(c.env, who);
    if (who.role !== 'owner') {
      if (await limited(c.env.CREATOR_LIMITER, `creator:${who.id}`)
        || (who.role === 'customer' && from !== 'served' && await limited(c.env.CREATOR_IP_LIMITER, `creator-ip:${ip(c)}`))) {
        return fail(c, 429, 'rate_limited', 'Too many requests, try again in a minute');
      }
    }

    let shelf: string[] | null = null;
    let note: string | null = null;
    if (mode === 'shelf') {
      shelf = await shelfList(c.env).catch(() => []);
      if (!shelf.length) { mode = 'dream'; shelf = null; note = 'The shelf list is unavailable, so this one may use bottles we are out of.'; }
    }

    // Guests the bar has not served yet share one pool: a fresh tab is not a fresh allowance.
    let place: PoolResult | null = null;
    if (from === 'pooled') {
      place = await takeFromPool(c.env, who.tabId!, kind).catch(err => {
        console.error('Creator pool failed, letting the request through', err);
        return null;
      });
      if (place && !place.ok) return fail(c, 429, 'new_guest_limit', POOL_FULL[place.full]);
    }
    // A request the creator refused gives its place back; one that got no answer keeps it for 10 minutes. Kept alive
    // with waitUntil so a guest who closes the page mid-request does not leave it taken.
    const start = creatorFetch(c.env, '/v1/creations', {
      method: 'POST',
      body: { brief, mode, shelf, provider, kind, requester: { id: who.id, name: cleanText(who.name, 60), role: CREATOR_ROLE[who.role] } },
      timeoutMs: START_TIMEOUT_MS,
    }).catch(async err => {
      if (place?.ok) {
        const settle = err instanceof CreatorError && err.answered ? giveBack : noAnswer;
        await settle(c.env, place.use).catch(e => console.error('Creator pool give-back failed', e));
      }
      throw err;
    });
    defer(c, start.catch(() => {}));                 // reported below
    let out: any;
    try {
      out = await start;
    } catch (err) {
      return guard(c, err);
    }
    await c.env.CACHE.put(ownerKey(out.id), who.id, { expirationTtl: OWNER_KEY_TTL });
    return c.json({ id: out.id, kind, status: out.status, queue_position: out.queue_position, mode, note }, 202);
  });

  // Your own creations (tab or login), newest first.
  app.get('/creator/creations', async c => {
    const who = await requester(c);
    if (who instanceof Response) return who;
    try {
      const out = await creatorFetch(c.env, `/v1/creations?requester_id=${encodeURIComponent(who.id)}&limit=20`);
      return c.json({ items: (out.items ?? []).map(mineView) });
    } catch (err) {
      return guard(c, err);
    }
  });

  app.get('/creator/creations/:id', async c => {
    const id = c.req.param('id');
    if (!ID.test(id)) return fail(c, 404, 'not_found', 'Not found');
    const isOwner = role(c) === 'owner';
    if (!isOwner) {
      const who = await requester(c);
      if (who instanceof Response) return who;
      if ((await c.env.CACHE.get(ownerKey(id))) !== who.id) return fail(c, 404, 'not_found', 'Not found');
    }
    try {
      const item = await creatorFetch(c.env, `/v1/creations/${id}${isOwner ? '?full=true' : ''}`);
      // Same shape for everyone (the /create page polls this); the owner also gets the full record.
      return c.json(isOwner ? { ...mineView(item), full: item } : mineView(item));
    } catch (err) {
      return guard(c, err);
    }
  });

  // Public gallery of owner-approved creations. Specs for friends and up, names + ingredients for everyone else.
  app.get('/creator/gallery', async c => {
    try {
      const out = await creatorFetch(c.env, '/v1/gallery?limit=60');
      const view = canSeeSpecs(role(c)) ? specCreation : publicCreation;
      return c.json({ items: (out.items ?? []).filter((i: any) => i.result).map(view) });
    } catch (err) {
      return guard(c, err);
    }
  });

  // ---- Owner: approval board, review, spend ----
  // Without a login 401, like every other owner route: the site then asks to sign in again.
  const ownerOnly = (c: C) => (role(c) === 'owner' ? null
    : c.get('session') ? fail(c, 403, 'forbidden', 'Owner only') : fail(c, 401, 'login_required', 'Sign in first'));

  app.get('/creator/review', async c => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const status = ['pending', 'approved', 'rejected'].includes(c.req.query('status') ?? '') ? c.req.query('status') : 'pending';
    try {
      return c.json(await creatorFetch(c.env, `/v1/creations?review_status=${status}&limit=100`));
    } catch (err) {
      return guard(c, err);
    }
  });

  app.post('/creator/creations/:id/review', async c => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const id = c.req.param('id');
    if (!ID.test(id)) return fail(c, 404, 'not_found', 'Not found');
    const body = await jsonBody<{ action?: unknown; note?: unknown; edits?: unknown }>(c);
    if (!['approve', 'reject', 'pending'].includes(String(body?.action))) return fail(c, 400, 'bad_action', 'action must be approve, reject or pending');
    const edits = body?.edits && typeof body.edits === 'object' && !Array.isArray(body.edits) ? cleanEdits(body.edits as Record<string, unknown>) : null;
    try {
      return c.json(await creatorFetch(c.env, `/v1/creations/${id}/review`, {
        method: 'POST', body: { action: body!.action, note: cleanText(body?.note, 500), edits },
      }));
    } catch (err) {
      return guard(c, err);
    }
  });

  app.get('/creator/spend', async c => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    try {
      return c.json(await creatorFetch(c.env, '/v1/spend'));
    } catch (err) {
      return guard(c, err);
    }
  });
}

const TEXT_EDITS: Record<string, number> = { name: 40, description: 220, why_it_works: 700, method: 300, glass: 60, garnish: 120 };

/** Owner text edits are cleaned like any other free text; ingredient edits keep the {amount, unit, item} shape. */
export function cleanEdits(e: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, max] of Object.entries(TEXT_EDITS)) {
    if (typeof e[k] === 'string') { const v = cleanText(e[k], max); if (v) out[k] = v; }
  }
  if (Array.isArray(e.ingredients)) {
    const lines = e.ingredients.slice(0, 12).map((l: any) => ({
      amount: cleanText(l?.amount, 12), unit: cleanText(l?.unit, 20), item: cleanText(l?.item, 80),
    })).filter(l => l.item);
    if (lines.length >= 2) out.ingredients = lines;
  }
  return Object.keys(out).length ? out : null;
}
