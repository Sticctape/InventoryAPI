// POS v2 routes (see the API contract): tabs, rounds and items, the staff queue actions, pause / 86,
// receipts and owner stats. Registered on the main app by registerPosRoutes().
import type { Context, Hono } from 'hono';
import { sha256Hex } from './auth';
import { BarAssistantError } from './ba';
import { BaWriteError, createDraft, draftCocktail, draftId, findDraftByName } from './bawrite';
import { canMake } from './can-make';
import { barToday } from './dates';
import type { AppEnv, Env, Role, Session } from './env';
import { defer, ip, jsonBody, limited, requireQueueRole, role } from './http';
import { cocktail, menu, menuCocktails } from './menu';
import { deleteNights } from './nights';
import { parseOptions, resolveOptions } from './options';
import {
  type CustomSpec, type ItemRow, type ItemStatus, type NewItem, type Round, type TransitionError, ITEM_STATUSES, MAX_ITEMS_PER_ROUND, MAX_OPEN_CUSTOM_PER_TAB,
  MAX_OPEN_ITEMS_PER_TAB, MESSAGE_MAX, PAUSE_MESSAGE_MAX, REASON_MAX, IDEMPOTENCY_TTL_MS,
  applyStatus, askGuest, barState, createRound, currentNight, eightySix, expireIdempotencyKeys, getItem,
  guestReply, itemView, messagesFor, offMenuOn, openCounts, queueRounds, roundByKey, roundView, roundsForTab,
  setEightySix, setOffMenu, setPaused, setPriority, staffTransitionError, updateItemFields,
} from './pos';
import { barEvent, emit, ntfyRound, pushItemStatus } from './pos-notify';
import { buildPartyReceipt, buildReceipt } from './receipt';
import { knownGuest } from './served';
import { runningLow, stockChanged } from './stock';
import { NIGHTS_LISTED, exportCsv, nightStats, nightsList, parseBound } from './stats';
import {
  TAB_NAME_MAX, type TabRow, createTab, deleteTab, forgetKey, getTab, guesser, isPin, isTabCode, isTabKey, issueKey, listTabs,
  mergeTabs, normalizeCode, recoverTab, tabByKey, tabView, touchTab, updateTab,
} from './tabs';
import { cleanOptional, cleanText } from './text';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;

export const BASES = ['gin', 'whiskey', 'rum', 'tequila', 'mezcal', 'vodka', 'brandy', 'surprise', 'none'];
export const VIBES = ['citrusy', 'boozy', 'sweet', 'bitter', 'tiki', 'smoky', 'herbal', 'fizzy', 'creamy', 'fruity', 'spicy'];
export const STRENGTHS = ['light', 'normal', 'strong'];
export const FOR_NAME_MAX = 40;
export const NOTES_MAX = 120;
export const AVOID_MAX = 120;
export const DESCRIPTION_MAX = 280;
export const MADE_NAME_MAX = 60;
export const TAB_PUSH_TTL_S = 30 * 24 * 3600;
export const MAX_PUSH_PER_TAB = 10;

const SLUG = /^[a-z0-9-]{1,120}$/;
const ITEM_ID = /^[A-F0-9]{10}$/;

// ---------------------------------------------------------------------------
// Responses and auth
// ---------------------------------------------------------------------------

export function ok(c: C, body: unknown, status: 200 | 201 = 200) {
  c.header('Cache-Control', 'no-store');
  return c.json(body as object, status);
}

export function fail(c: C, status: number, code: string, error: string, extra: Record<string, unknown> = {}) {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, code, ...extra }, status as 400);
}

export function needSession(c: C): Session | Response {
  return c.get('session') ?? fail(c, 401, 'login_required', 'Sign in first');
}

export function needStaff(c: C): Role | Response {
  if (!c.get('session')) return fail(c, 401, 'login_required', 'Sign in first');
  return requireQueueRole(c) ?? fail(c, 403, 'forbidden', 'Bar staff only');
}

export function needOwner(c: C): Role | Response {
  if (!c.get('session')) return fail(c, 401, 'login_required', 'Sign in first');
  return role(c) === 'owner' ? 'owner' : fail(c, 403, 'forbidden', 'Owner only');
}

// Resolves X-Tab-Key to the guest's tab. Missing/unknown -> 401 tab_required, banned -> 403 tab_banned.
export async function tabFromHeader(c: C): Promise<TabRow | Response | null> {
  const key = c.req.header('X-Tab-Key');
  if (key === undefined) return null;
  const tab = isTabKey(key) ? await tabByKey(c.env, key) : null;
  if (!tab) return fail(c, 401, 'tab_required', 'Start a tab first');
  if (tab.banned) return fail(c, 403, 'tab_banned', 'This tab is closed. Talk to the bartender.');
  return tab;
}

async function needTab(c: C): Promise<{ session: Session; tab: TabRow } | Response> {
  const session = needSession(c);
  if (session instanceof Response) return session;
  const tab = await tabFromHeader(c);
  if (tab instanceof Response) return tab;
  if (!tab) return fail(c, 401, 'tab_required', 'Start a tab first');
  defer(c, touchTab(c.env, tab.id));
  return { session, tab };
}

async function ownItem(c: C, tab: TabRow): Promise<ItemRow | Response> {
  const id = c.req.param('id') ?? '';
  const item = ITEM_ID.test(id) ? await getItem(c.env, id) : null;
  if (!item || item.tab_id !== tab.id) return fail(c, 404, 'not_found', 'Drink not found');
  return item;
}

async function anyItem(c: C): Promise<ItemRow | Response> {
  const id = c.req.param('id') ?? '';
  const item = ITEM_ID.test(id) ? await getItem(c.env, id) : null;
  return item ?? fail(c, 404, 'not_found', 'Drink not found');
}

const itemEvent = async (env: Env, item: ItemRow) => emit(env, 'item.updated', { item: await itemView(env, item), round_id: item.round_id });

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function parseCustomSpec(raw: any): CustomSpec | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'custom is required';
  const base = raw.base ?? null;
  if (base !== null && !BASES.includes(base)) return 'Unknown base spirit';
  const vibesRaw = raw.vibes ?? [];
  if (!Array.isArray(vibesRaw) || vibesRaw.some(v => !VIBES.includes(v))) return 'Unknown vibe';
  const strength = raw.strength ?? null;
  if (strength !== null && !STRENGTHS.includes(strength)) return 'Unknown strength';
  const spec: CustomSpec = {
    base,
    vibes: VIBES.filter(v => vibesRaw.includes(v)),
    strength,
    avoid: cleanText(raw.avoid, AVOID_MAX),
    description: cleanText(raw.description, DESCRIPTION_MAX),
    bartenders_choice: raw.bartenders_choice === true,
    no_alcohol: raw.no_alcohol === true,
  };
  if (!spec.description && !spec.bartenders_choice && !spec.base && !spec.vibes.length && !spec.no_alcohol) {
    return "Describe the drink, pick a vibe or choose bartender's choice";
  }
  return spec;
}

export function parseRoundItems(body: any): NewItem[] | string {
  const raw = body?.items;
  if (!Array.isArray(raw) || raw.length < 1) return 'Add at least one drink';
  if (raw.length > MAX_ITEMS_PER_ROUND) return `At most ${MAX_ITEMS_PER_ROUND} drinks per round`;
  const out: NewItem[] = [];
  for (const [n, it] of raw.entries()) {
    if (!it || typeof it !== 'object') return `Drink ${n + 1} is invalid`;
    const common = { for_name: cleanOptional(it.for_name, FOR_NAME_MAX), notes: cleanText(it.notes, NOTES_MAX) };
    if (it.type === 'menu') {
      const slug = typeof it.cocktail === 'string' ? it.cocktail.trim().toLowerCase() : '';
      if (!SLUG.test(slug)) return `Drink ${n + 1} has no valid cocktail`;
      const options = parseOptions(it.options);
      if (typeof options === 'string') return `Drink ${n + 1}: ${options}`;
      out.push({ type: 'menu', cocktail_slug: slug, cocktail_name: slug, custom: null, options, ...common });
    } else if (it.type === 'custom') {
      if (it.options != null) return `Drink ${n + 1}: a custom request has no options, describe it instead`;
      const spec = parseCustomSpec(it.custom);
      if (typeof spec === 'string') return `Drink ${n + 1}: ${spec}`;
      out.push({ type: 'custom', cocktail_slug: null, cocktail_name: 'Custom request', custom: spec, options: null, ...common });
    } else {
      return `Drink ${n + 1} has an unknown type`;
    }
  }
  return out;
}

const roundErrors = {
  closed: [409, 'The bar is closed right now'],
  paused: [409, 'Ordering is paused for a moment'],
  unavailable: [409, 'Some drinks just ran out'],
  option_unavailable: [409, "One of your changes isn't available anymore"],
  custom_limit: [409, `You can have ${MAX_OPEN_CUSTOM_PER_TAB} custom request on the go at a time`],
  conflict: [409, 'Something changed, please try again'],
} as const;

// A round can also be refused while a smaller one would still fit, so say how much does.
function tooManyOpen(open: number) {
  const room = MAX_OPEN_ITEMS_PER_TAB - open;
  return room > 0 ? `You have ${open} drinks on the way and can add ${room} more for now` : `You already have ${open} drinks on the way`;
}

export interface RoundRequest {
  tabId: string;
  role: Role;
  limiterKey: string; // ORDER_LIMITER counts rounds per this
  items: NewItem[] | string; // parseRoundItems(): a string says what is wrong
  /** Takes drinks that aren't on tonight's menu too, while staff have that switched on. */
  offMenu?: boolean;
  /** Not held to the per-address limit, so nobody else in the house can use it up for them. */
  known: () => Promise<boolean>;
  /** For a tab that is only opened once its round is good to go, and dropped again when the round still fails. */
  openTab?: () => Promise<unknown>;
  dropTab?: () => Promise<void>;
  /** A limit of the caller's own, asked last: what to tell the guest (429 too_many_open), or null to go ahead. */
  full?: (adding: number) => Promise<string | null>;
  /** The tab went away while its round was on the way: the id of the tab to try once more with, or null. */
  elsewhere: () => Promise<string | null>;
  /** The answer when that did not help either. */
  gone?: () => Promise<Response | null>;
}

/** Checks and places a round. The order of the checks is in the README. */
export async function submitRound(c: C, o: RoundRequest): Promise<Response> {
  const { tabId, role, items } = o;
  const key = c.req.header('Idempotency-Key')?.trim() ?? '';
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) return fail(c, 400, 'idempotency_key_required', 'Idempotency-Key header is required');

  // A retry of a round we already have: answer with it, whatever happened since.
  const previous = await roundByKey(c.env, tabId, key);
  if (previous && Date.now() - Date.parse(previous.created_at) <= IDEMPOTENCY_TTL_MS) {
    return ok(c, { round: await roundView(c.env, previous.id) });
  }
  if (previous) await expireIdempotencyKeys(c.env, tabId);

  // Before any refusal: a parallel request with the same key may have created the round meanwhile.
  // Then this one is a replay and gets that round, not an error.
  const refuse = async (status: number, code: string, error: string, extra: Record<string, unknown> = {}) => {
    const made = await roundByKey(c.env, tabId, key);
    return made ? ok(c, { round: await roundView(c.env, made.id) }) : fail(c, status, code, error, extra);
  };

  if (typeof items === 'string') return fail(c, 400, 'bad_request', items);

  const night = await currentNight(c.env);
  if (!night) return refuse(409, 'closed', roundErrors.closed[1]);
  if (night.paused) return refuse(409, 'paused', night.pause_message || roundErrors.paused[1], { message: night.pause_message });

  // Replays never reach the limiters (the key was looked up above and is re-checked here).
  if (await roundByKey(c.env, tabId, key)) return refuse(409, 'conflict', roundErrors.conflict[1]);
  if (await limited(c.env.ORDER_LIMITER, o.limiterKey)
    || (await limited(c.env.ORDER_IP_LIMITER, `order-ip:${ip(c)}`) && !await o.known())) {
    return refuse(429, 'rate_limited', 'Slow down - too many orders, try again in a minute');
  }

  // A drink must be on tonight's menu, or one we can make while off-menu orders are on, and not 86'd. Customs never need Bar Assistant.
  if (items.some(i => i.type === 'menu')) {
    const available = menuCocktails(await menu(c.env, 'owner'));
    const out = new Set(await eightySix(c.env, night.id));
    const others = o.offMenu && items.some(i => i.type === 'menu' && !available.has(i.cocktail_slug!)) && await offMenuOn(c.env)
      ? await canMake(c) : null;
    const bad: number[] = [];
    const names: string[] = [];
    items.forEach((it, n) => {
      if (it.type !== 'menu') return;
      const m = available.get(it.cocktail_slug!) ?? others?.get(it.cocktail_slug!);
      if (!m || out.has(it.cocktail_slug!)) {
        bad.push(n);
        names.push(m?.name ?? it.cocktail_slug!);
      } else {
        it.cocktail_name = m.name;
      }
    });
    if (bad.length) return refuse(409, 'unavailable', roundErrors.unavailable[1], { items: bad, names });
    const refused = await resolveOptions(c.env, items, available);
    if (refused.length) {
      return refuse(409, 'option_unavailable', roundErrors.option_unavailable[1], { items: refused, names: refused.map(n => items[n]!.cocktail_name) });
    }
  }

  const exempt = role === 'owner' || role === 'staff';
  const counts = await openCounts(c.env, tabId);
  const customs = items.filter(i => i.type === 'custom').length;
  if (counts.customs + customs > MAX_OPEN_CUSTOM_PER_TAB) return refuse(409, 'custom_limit', roundErrors.custom_limit[1]);
  if (!exempt && counts.items + items.length > MAX_OPEN_ITEMS_PER_TAB) return refuse(429, 'too_many_open', tooManyOpen(counts.items));

  const full = await o.full?.(items.length);
  if (full) return refuse(429, 'too_many_open', full);

  const place = (on: string) => createRound(c.env, { night, tabId: on, role, key, items, exemptFromCap: exempt });
  // Handed over whole before the insert is done: a phone that drops its connection stops the rest of this handler, and a
  // saved round must still reach the queue and the owner's phone. Only the request that created it announces it.
  const placing = (async () => {
    let saved = false;
    try {
      await o.openTab?.();
      let res = await place(tabId);
      if (!res.ok && res.code === 'tab_gone') {
        const other = await o.elsewhere();
        if (other) res = await place(other);
      }
      saved = res.ok;
      // Saved, so one failed read must not cost it its alert.
      const view = (id: string) => roundView(c.env, id).catch(() => roundView(c.env, id));
      return { res, round: res.ok ? await view(res.round.id) : null };
    } finally {
      // Not saved, or it threw: do not leave the tab that was opened for it behind.
      if (!saved) await o.dropTab?.().catch(err => console.error('Could not drop an unused tab', err));
    }
  })();
  const announce = (send: (round: Round) => Promise<void>) =>
    defer(c, placing.then(({ res, round }) => (res.ok && res.created && round ? send(round) : undefined)));
  announce(round => emit(c.env, 'round.created', { round }));
  announce(round => ntfyRound(c.env, round));

  const { res, round } = await placing;
  if (res.ok && round) return ok(c, { round }, res.created ? 201 : 200);
  if (res.ok || res.code === 'tab_gone') return (await o.gone?.()) ?? fail(c, 409, 'conflict', roundErrors.conflict[1]);
  if (res.code === 'too_many_open') return refuse(429, res.code, tooManyOpen(res.open));
  const [status, message] = roundErrors[res.code];
  return refuse(status, res.code, message);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerPosRoutes(app: Hono<AppEnv>) {
  // ---- Tabs (guest) ----

  app.post('/tabs', async c => {
    const session = needSession(c);
    if (session instanceof Response) return session;
    if (await limited(c.env.TAB_LIMITER, `tab:${ip(c)}`)) return fail(c, 429, 'rate_limited', 'Too many new tabs, try again in a minute');
    const body = await jsonBody<any>(c);
    const name = cleanText(body?.name, TAB_NAME_MAX);
    if (!name) return fail(c, 400, 'bad_request', 'Enter a name for your tab');
    const pin = body?.pin ?? null;
    if (pin !== null && !isPin(pin)) return fail(c, 400, 'bad_request', 'PIN must be 4 digits');
    const { tab, key } = await createTab(c.env, name, pin);
    return ok(c, { tab: await tabView(c.env, tab), tab_key: key }, 201);
  });

  app.get('/tabs/me', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    return ok(c, { tab: await tabView(c.env, g.tab) });
  });

  app.patch('/tabs/me', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    const body = await jsonBody<any>(c);
    const patch: { name?: string; pin?: string | null } = {};
    if (body?.name !== undefined) {
      patch.name = cleanText(body.name, TAB_NAME_MAX);
      if (!patch.name) return fail(c, 400, 'bad_request', 'Enter a name for your tab');
    }
    if (body?.pin !== undefined) {
      if (body.pin !== null && !isPin(body.pin)) return fail(c, 400, 'bad_request', 'PIN must be 4 digits');
      if (body.pin !== null && await limited(c.env.PIN_LIMITER, `pin-set:${g.tab.id}`)) {
        return fail(c, 429, 'rate_limited', 'Too many PIN changes, try again in a minute');
      }
      patch.pin = body.pin;
    }
    const tab = (await updateTab(c.env, g.tab.id, patch))!;
    if (patch.name) defer(c, emit(c.env, 'tab.updated', { tab_id: tab.id }));
    return ok(c, { tab: await tabView(c.env, tab) });
  });

  app.post('/tabs/recover', async c => {
    const session = needSession(c);
    if (session instanceof Response) return session;
    // Per login first (more than anyone needs: 5 wrong PINs lock a login out), so one login that keeps trying
    // cannot use up the limit that everyone in the house shares.
    const who = await guesser(session.jti);
    if (await limited(c.env.ORDER_LIMITER, `pin:${who}`) || await limited(c.env.PIN_LIMITER, `pin:${ip(c)}`)) {
      return fail(c, 429, 'rate_limited', 'Too many attempts, try again in a minute');
    }
    const body = await jsonBody<any>(c);
    const code = normalizeCode(body?.code);
    if (!isTabCode(code) || !isPin(body?.pin)) return fail(c, 400, 'bad_request', 'Enter your 4-character tab code and 4-digit PIN');
    const r = await recoverTab(c.env, code, body.pin, ip(c), who);
    if (!r.ok && (r.reason === 'locked' || r.reason === 'code_locked')) return fail(c, 429, 'locked', 'Too many wrong PINs for this tab. Try again in an hour or ask the bartender.');
    // Same code as the per-tab lock; the site shows the message as it is.
    if (!r.ok && r.reason === 'ip_locked') return fail(c, 429, 'locked', 'Too many wrong PINs from this network. PINs are off here for up to a day: start a new tab, or ask the bartender.');
    if (!r.ok) return fail(c, 401, 'bad_pin', "Wrong code or PIN. Tabs without a PIN can't be recovered: ask the bartender.");
    if (r.tab.banned) return fail(c, 403, 'tab_banned', 'This tab is closed. Talk to the bartender.');
    const key = await issueKey(c.env, r.tab.id);
    return ok(c, { tab: await tabView(c.env, r.tab), tab_key: key });
  });

  app.post('/tabs/me/forget', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    const endpoint = (await jsonBody<any>(c))?.endpoint;
    await forgetKey(c.env, c.req.header('X-Tab-Key')!, g.tab.id, await sha256Hex(g.session.jti),
      typeof endpoint === 'string' && endpoint.length <= 1024 ? endpoint : null);
    return ok(c, { ok: true });
  });

  app.get('/tabs/me/receipt', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    const which = c.req.query('night');
    let night: { id: string; opened_at: string } | null = null;
    let items: ItemRow[];
    if (which === 'all') {
      items = (await c.env.DB.prepare(`SELECT * FROM items WHERE tab_id = ? AND status = 'completed' ORDER BY created_at`)
        .bind(g.tab.id).all<ItemRow>()).results;
    } else {
      if (which) {
        night = await c.env.DB.prepare('SELECT id, opened_at FROM bar_sessions WHERE id = ?').bind(which).first();
        if (!night) return fail(c, 404, 'not_found', 'Night not found');
      } else {
        night = await currentNight(c.env)
          ?? await c.env.DB.prepare(
            `SELECT b.id, b.opened_at FROM bar_sessions b WHERE b.id IN (SELECT night_id FROM items WHERE tab_id = ?)
             ORDER BY b.opened_at DESC LIMIT 1`,
          ).bind(g.tab.id).first();
      }
      items = night
        ? (await c.env.DB.prepare(`SELECT * FROM items WHERE tab_id = ? AND night_id = ? AND status = 'completed' ORDER BY created_at`)
          .bind(g.tab.id, night.id).all<ItemRow>()).results
        : [];
    }
    if (night) night = { id: night.id, opened_at: night.opened_at };
    return ok(c, await buildReceipt(c.env, await tabView(c.env, g.tab), night, items));
  });

  // ---- Tabs (owner) ----

  app.get('/tabs', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    return ok(c, { tabs: await listTabs(c.env, cleanText(c.req.query('q'), 40)) });
  });

  app.patch('/tabs/:id', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const tab = await getTab(c.env, c.req.param('id'));
    if (!tab) return fail(c, 404, 'not_found', 'Tab not found');
    const body = await jsonBody<any>(c);
    const patch: { name?: string; banned?: boolean } = {};
    if (body?.name !== undefined) {
      patch.name = cleanText(body.name, TAB_NAME_MAX);
      if (!patch.name) return fail(c, 400, 'bad_request', 'Name cannot be empty');
    }
    if (body?.banned !== undefined) {
      if (typeof body.banned !== 'boolean') return fail(c, 400, 'bad_request', 'banned must be true or false');
      patch.banned = body.banned;
    }
    const updated = (await updateTab(c.env, tab.id, patch))!;
    defer(c, emit(c.env, 'tab.updated', { tab_id: tab.id }));
    return ok(c, { tab: await tabView(c.env, updated) });
  });

  app.post('/tabs/:id/merge', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const from = await getTab(c.env, c.req.param('id'));
    const into = typeof body?.into === 'string' ? await getTab(c.env, body.into) : null;
    if (!from || !into) return fail(c, 404, 'not_found', 'Tab not found');
    if (from.id === into.id) return fail(c, 400, 'bad_request', 'Cannot merge a tab into itself');
    await mergeTabs(c.env, from.id, into.id);
    defer(c, emit(c.env, 'tab.updated', { tab_id: into.id, merged_from: from.id }));
    return ok(c, { tab: await tabView(c.env, (await getTab(c.env, into.id))!) });
  });

  app.delete('/tabs/:id', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const tab = await getTab(c.env, c.req.param('id'));
    if (!tab) return fail(c, 404, 'not_found', 'Tab not found');
    await deleteTab(c.env, tab.id);
    defer(c, emit(c.env, 'tab.updated', { tab_id: tab.id, deleted: true }));
    return ok(c, { ok: true });
  });

  // ---- Rounds and items (guest) ----

  app.post('/rounds', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    const { session, tab } = g;
    return submitRound(c, {
      tabId: tab.id, role: session.role, limiterKey: `round:${tab.id}`, items: parseRoundItems(await jsonBody<any>(c)),
      offMenu: true, known: () => knownGuest(c.env, session.role, tab.id),
      // The owner merged this tab into another one meanwhile: the phone's key opens that one now, so the round goes there.
      elsewhere: async () => {
        const merged = await tabByKey(c.env, c.req.header('X-Tab-Key')!);
        return merged && !merged.banned ? merged.id : null;
      },
      // Deleted: the same answer as for any other request with this key.
      gone: async () => {
        const now = await tabFromHeader(c);
        return now instanceof Response ? now : null;
      },
    });
  });

  app.get('/rounds/mine', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    const { open, history } = await roundsForTab(c.env, g.tab.id);
    return ok(c, { tab: await tabView(c.env, g.tab), open, history });
  });

  app.delete('/items/:id', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    let item = await ownItem(c, g.tab);
    if (item instanceof Response) return item;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (item.status === 'cancelled') return ok(c, { item: await itemView(c.env, item) });
      if (item.status !== 'received' && item.status !== 'needs_reply') {
        return fail(c, 409, 'in_progress', "Too late, it's already being made", { item: await itemView(c.env, item) });
      }
      const updated = await applyStatus(c.env, item, 'cancelled', 'guest', null);
      if (updated) {
        defer(c, itemEvent(c.env, updated));
        return ok(c, { item: await itemView(c.env, updated) });
      }
      item = (await getItem(c.env, item.id))!;
    }
    return fail(c, 409, 'stale', 'Something changed, please try again', { item: await itemView(c.env, item) });
  });

  app.post('/items/:id/reply', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    let item = await ownItem(c, g.tab);
    if (item instanceof Response) return item;
    const message = cleanText((await jsonBody<any>(c))?.message, MESSAGE_MAX);
    if (!message) return fail(c, 400, 'bad_request', 'Write a reply');
    for (let attempt = 0; attempt < 3; attempt++) {
      if (item.status !== 'needs_reply') {
        return fail(c, 409, 'bad_transition', 'The bartender is not waiting for an answer', { item: await itemView(c.env, item) });
      }
      const updated = await guestReply(c.env, item, message);
      if (updated) {
        defer(c, itemEvent(c.env, updated));
        return ok(c, { item: await itemView(c.env, updated) });
      }
      item = (await getItem(c.env, item.id))!;
    }
    return fail(c, 409, 'stale', 'Something changed, please try again', { item: await itemView(c.env, item) });
  });

  app.post('/items/:id/rating', async c => {
    const g = await needTab(c);
    if (g instanceof Response) return g;
    const item = await ownItem(c, g.tab);
    if (item instanceof Response) return item;
    const rating = (await jsonBody<any>(c))?.rating;
    if (rating !== -1 && rating !== 0 && rating !== 1) return fail(c, 400, 'bad_request', 'rating must be -1, 0 or 1');
    if (!(await updateItemFields(c.env, item.id, { rating }, `AND status = 'completed'`))) {
      return fail(c, 409, 'bad_transition', 'Only enjoyed drinks can be rated', { item: await itemView(c.env, item) });
    }
    const updated = (await getItem(c.env, item.id))!;
    defer(c, itemEvent(c.env, updated));
    return ok(c, { item: await itemView(c.env, updated) });
  });

  // ---- Staff ----

  app.post('/items/:id/status', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const to = body?.status as ItemStatus;
    if (!ITEM_STATUSES.includes(to)) return fail(c, 400, 'bad_request', 'Invalid status');
    if (!Number.isInteger(body?.version)) return fail(c, 400, 'bad_request', 'version is required');
    const item = await anyItem(c);
    if (item instanceof Response) return item;
    if (item.version !== body.version) return fail(c, 409, 'stale', 'Already updated', { item: await itemView(c.env, item) });
    if (to === 'needs_reply') return fail(c, 409, 'bad_transition', 'Use "ask" to send the guest a question', { item: await itemView(c.env, item) });
    const refuse = async (problem: TransitionError, current: ItemRow) => {
      const msg = problem === 'bad_transition' ? `Can't go from ${current.status} to ${to}`
        : problem === 'undo_expired' ? 'Too late to undo (10 minutes)' : 'That bar night is closed';
      return fail(c, 409, 'bad_transition', msg, { detail: problem, item: await itemView(c.env, current) });
    };
    const problem = await staffTransitionError(c.env, item, to);
    if (problem) return refuse(problem, item);
    let reason: string | null = null;
    if (to === 'declined' || to === 'cancelled') reason = cleanOptional(body.reason, REASON_MAX);
    if (to === 'completed' && body.reason === 'no_show') reason = 'no_show';
    const updated = await applyStatus(c.env, item, to, r, reason);
    if (!updated) {
      const now = (await getItem(c.env, item.id))!;
      // Unchanged item: the undo lost a race with the bar closing.
      const late = now.version === item.version ? await staffTransitionError(c.env, now, to) : null;
      if (late) return refuse(late, now);
      return fail(c, 409, 'stale', 'Already updated', { item: await itemView(c.env, now) });
    }
    defer(c, itemEvent(c.env, updated));
    if (to === 'ready' || to === 'declined' || to === 'cancelled') defer(c, pushItemStatus(c.env, updated));
    defer(c, stockChanged(c.env, updated.id));
    return ok(c, { item: await itemView(c.env, updated) });
  });

  app.post('/items/:id/ask', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const message = cleanText(body?.message, MESSAGE_MAX);
    if (!message) return fail(c, 400, 'bad_request', 'Write a question');
    if (!Number.isInteger(body?.version)) return fail(c, 400, 'bad_request', 'version is required');
    const item = await anyItem(c);
    if (item instanceof Response) return item;
    if (item.version !== body.version) return fail(c, 409, 'stale', 'Already updated', { item: await itemView(c.env, item) });
    if (item.type !== 'custom' || (item.status !== 'received' && item.status !== 'making')) {
      return fail(c, 409, 'bad_transition', 'Questions are for custom requests that are received or in the works', { item: await itemView(c.env, item) });
    }
    const updated = await askGuest(c.env, item, message, r);
    if (!updated) return fail(c, 409, 'stale', 'Already updated', { item: await itemView(c.env, (await getItem(c.env, item.id))!) });
    defer(c, itemEvent(c.env, updated));
    defer(c, pushItemStatus(c.env, updated, message));
    return ok(c, { item: await itemView(c.env, updated) });
  });

  app.post('/items/:id/made', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const item = await anyItem(c);
    if (item instanceof Response) return item;
    const body = await jsonBody<any>(c);
    if (body?.version !== undefined && !Number.isInteger(body.version)) return fail(c, 400, 'bad_request', 'version must be an integer');
    if (body?.version !== undefined && item.version !== body.version) return fail(c, 409, 'stale', 'Already updated', { item: await itemView(c.env, item) });
    if (item.status === 'cancelled' || item.status === 'declined') {
      return fail(c, 409, 'bad_transition', `This drink was ${item.status}`, { item: await itemView(c.env, item) });
    }
    const hasSlug = body?.slug !== undefined && body.slug !== null && body.slug !== '';
    let made_slug: string | null = null;
    let made_name = cleanOptional(body?.name, MADE_NAME_MAX);
    if (!hasSlug && !made_name) return fail(c, 400, 'bad_request', 'Give a cocktail (slug) or a name');
    if (hasSlug) {
      const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
      if (!SLUG.test(slug)) return fail(c, 400, 'unknown_cocktail', 'Unknown cocktail');
      try {
        const found = await cocktail(c.env, slug); // bar-scoped (BA_BAR) lookup
        made_slug = found.slug;
        made_name = made_name ?? found.name;
      } catch (err) {
        if (err instanceof BarAssistantError && err.status === 404) return fail(c, 400, 'unknown_cocktail', 'That cocktail is not in the bar');
        throw err;
      }
    }
    const guard = `AND status NOT IN ('cancelled','declined')${Number.isInteger(body?.version) ? ` AND version = ${Number(body.version)}` : ''}`;
    if (!(await updateItemFields(c.env, item.id, { made_slug, made_name }, guard))) {
      const now = (await getItem(c.env, item.id))!;
      const code = now.status === 'cancelled' || now.status === 'declined' ? 'bad_transition' : 'stale';
      return fail(c, 409, code, code === 'stale' ? 'Already updated' : `This drink was ${now.status}`, { item: await itemView(c.env, now) });
    }
    const updated = (await getItem(c.env, item.id))!;
    defer(c, itemEvent(c.env, updated));
    defer(c, stockChanged(c.env, updated.id)); // a different recipe may have been poured
    return ok(c, { item: await itemView(c.env, updated) });
  });

  app.post('/rounds/:id/priority', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    if (typeof body?.priority !== 'boolean') return fail(c, 400, 'bad_request', 'priority must be true or false');
    if (!(await setPriority(c.env, c.req.param('id'), body.priority))) return fail(c, 404, 'not_found', 'Round not found');
    const round = (await roundView(c.env, c.req.param('id')))!;
    defer(c, emit(c.env, 'round.updated', { round }));
    return ok(c, { round });
  });

  app.post('/items/:id/save-to-ba', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    if (!c.env.BA_WRITE_TOKEN) return fail(c, 503, 'not_configured', 'Saving to Bar Assistant is not configured (BA_WRITE_TOKEN)');
    const item = await anyItem(c);
    if (item instanceof Response) return item;
    if (item.type !== 'custom' || item.status !== 'completed') {
      return fail(c, 409, 'bad_transition', 'Only enjoyed custom drinks can be saved', { item: await itemView(c.env, item) });
    }
    if (item.ba_cocktail_id) return fail(c, 409, 'already_saved', 'Already saved to Bar Assistant', { item: await itemView(c.env, item) });
    return saveToBa(c, item);
  });

  // ---- Bar: pause, off-menu orders and 86 ----

  app.post('/bar/pause', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    if (typeof body?.paused !== 'boolean') return fail(c, 400, 'bad_request', 'paused must be true or false');
    const night = await currentNight(c.env);
    if (!night) return fail(c, 409, 'closed', 'The bar is closed');
    await setPaused(c.env, night.id, body.paused, cleanOptional(body.message, PAUSE_MESSAGE_MAX));
    const bar = await barState(c.env);
    defer(c, barEvent(c.env, bar));
    return ok(c, bar);
  });

  // Also while the bar is closed: it stays as it is from one night to the next.
  app.post('/bar/off-menu', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    if (typeof body?.on !== 'boolean') return fail(c, 400, 'bad_request', 'on must be true or false');
    await setOffMenu(c.env, body.on);
    const bar = await barState(c.env);
    defer(c, barEvent(c.env, bar));
    return ok(c, bar);
  });

  app.post('/menu/86', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const slug = typeof body?.slug === 'string' ? body.slug.trim().toLowerCase() : '';
    if (!SLUG.test(slug) || typeof body?.out !== 'boolean') return fail(c, 400, 'bad_request', '{ slug, out } required');
    const night = await currentNight(c.env);
    if (!night) return fail(c, 409, 'closed', 'The bar is closed');
    await setEightySix(c.env, night.id, slug, body.out);
    const bar = await barState(c.env);
    defer(c, barEvent(c.env, bar));
    return ok(c, bar);
  });

  // ---- Owner stats ----

  app.get('/stats/nights', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    return ok(c, { nights: await nightsList(c.env) });
  });

  app.get('/stats/nights/:id', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const stats = await nightStats(c.env, c.req.param('id'));
    return stats ? ok(c, stats) : fail(c, 404, 'not_found', 'Night not found');
  });

  app.get('/stats/nights/:id/receipt', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const receipt = await buildPartyReceipt(c.env, c.req.param('id'));
    return receipt ? ok(c, receipt) : fail(c, 404, 'not_found', 'Night not found');
  });

  // One that is gone already is not an error: two devices, or a second try after the answer got lost.
  app.post('/stats/nights/delete', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const ids = (await jsonBody<any>(c))?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > NIGHTS_LISTED || !ids.every(id => typeof id === 'string' && id.length <= 40)) {
      return fail(c, 400, 'bad_request', `ids must name 1 to ${NIGHTS_LISTED} nights`);
    }
    const open = await currentNight(c.env);
    if (open && ids.includes(open.id)) return fail(c, 409, 'night_open', 'That night is still open. Close the bar first.');
    return ok(c, { deleted: await deleteNights(c.env, ids) });
  });

  app.get('/stats/export.csv', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const nightId = c.req.query('night');
    const csv = nightId
      ? await exportCsv(c.env, null, null, nightId)
      : await exportCsv(c.env, parseBound(c.req.query('from'), false), parseBound(c.req.query('to'), true));
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="streeters-drinks-${barToday()}.csv"`,
      'Cache-Control': 'no-store',
    });
  });
}

// ---------------------------------------------------------------------------
// Staff queue (GET /queue?v=2) and save-to-BA
// ---------------------------------------------------------------------------

export async function queueV2(env: Env) {
  const bar = await barState(env);
  if (!bar.night_id) return { bar, open: [], done: [], low: [] };
  // The queue must load whatever happens to the stock count.
  const low = await runningLow(env).catch(err => { console.error('Reading low stock failed', err); return []; });
  return { bar, ...await queueRounds(env, bar.night_id), low };
}

export const BA_CLAIM_TTL_MS = 2 * 60_000;

// Claims the item (ba_cocktail_slug = "pending:<ms>") so double clicks create one cocktail. A claim
// left behind by a crashed request expires after two minutes.
async function saveToBa(c: C, item: ItemRow) {
  const env = c.env;
  let slug = item.ba_cocktail_slug && !item.ba_cocktail_slug.startsWith('pending:') ? item.ba_cocktail_slug : null;
  if (!slug) {
    const claim = await env.DB.prepare(
      `UPDATE items SET ba_cocktail_slug = ? WHERE id = ? AND ba_cocktail_id IS NULL AND (ba_cocktail_slug IS NULL
         OR (ba_cocktail_slug LIKE 'pending:%' AND CAST(substr(ba_cocktail_slug, 9) AS INTEGER) < ?))`,
    ).bind(`pending:${Date.now()}`, item.id, Date.now() - BA_CLAIM_TTL_MS).run();
    if ((claim.meta?.changes ?? 0) !== 1) return fail(c, 409, 'save_in_progress', 'Already being saved, try again in a moment');
    const release = () => env.DB.prepare('UPDATE items SET ba_cocktail_slug = NULL WHERE id = ?').bind(item.id).run();
    let draft: ReturnType<typeof draftCocktail>;
    try {
      const tab = await getTab(env, item.tab_id);
      const messages = (await messagesFor(env, [item.id])).get(item.id) ?? [];
      draft = draftCocktail(item, messages, tab?.name ?? 'a guest');
    } catch (err) {
      await release();
      throw err;
    }
    // Taking over an expired claim: the earlier attempt may have created the cocktail after all.
    let found = item.ba_cocktail_slug?.startsWith('pending:') ? await findDraftByName(env, draft.name) : null;
    if (!found) {
      try {
        slug = await createDraft(env, draft);
      } catch (err) {
        if (!(err instanceof BaWriteError)) { await release(); throw err; }
        if (!err.ambiguous) { await release(); return fail(c, err.status, err.code, err.message); }
        // The POST may or may not have gone through: look for it before giving up. If it is not
        // there (yet), keep the claim so it expires in BA_CLAIM_TTL_MS instead of allowing a duplicate now.
        found = await findDraftByName(env, draft.name);
        if (!found) return fail(c, err.status, err.code, `${err.message}. It may still have been saved; try again in a couple of minutes.`);
      }
    }
    if (found) {
      await updateItemFields(env, item.id, { ba_cocktail_id: found.id, ba_cocktail_slug: found.slug });
      const adopted = (await getItem(env, item.id))!;
      defer(c, itemEvent(env, adopted));
      return ok(c, { item: await itemView(env, adopted) });
    }
    await env.DB.prepare('UPDATE items SET ba_cocktail_slug = ? WHERE id = ?').bind(slug, item.id).run();
  }
  const id = await draftId(env, slug!);
  if (!id) return fail(c, 502, 'ba_partial', `Saved in Bar Assistant as "${slug}" but could not read its id yet. Try again to finish.`);
  await updateItemFields(env, item.id, { ba_cocktail_id: id, ba_cocktail_slug: slug! });
  const updated = (await getItem(env, item.id))!;
  defer(c, itemEvent(env, updated));
  return ok(c, { item: await itemView(env, updated) });
}

