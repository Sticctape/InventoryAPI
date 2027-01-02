// Bar Assistant's ingredients and which are in stock: reading them, marking them in or out, adding one.
// Not baGet: its edge copy could bring back the old stock for two minutes after we changed it.
import { BA_TIMING, BarAssistantError, baHeaders } from './ba';
import { type Kind, isGeneral, kindOf } from './bottle-kind';
import type { Env } from './env';
import { newId } from './nights';
import { photoVersion } from './photos';
import { pourMl } from './stock';
import { changesSince } from './stock-changes';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface BaIngredient {
  id: number;
  name: string;
  in_stock: boolean;
  up: number[];                              // broader ingredients it is under, the broadest first
  abv: number | null;                        // null for 0, which is what Bar Assistant says when nobody filled it in
  kind: Kind | null;                         // null: not a bottle
  general: boolean;                          // "Orange Liqueur": what a recipe calls for, not what a label says
  image: { id: number; ver: string } | null; // versioned like the cocktail photos
  price?: number | null;                     // dollars per milliliter, by the prices saved in Bar Assistant. For the owner only. Missing in old copies.
}
export interface BaIngredients {
  list: BaIngredient[];
  checked: boolean; // false: Bar Assistant is down and this is the last copy, so in_stock can't be trusted
}
interface Copy { at: number; list: BaIngredient[] }

const KEY = 'stock:ingredients';
const KEEP_S = 7 * 24 * 3600;
const PAGE_SIZE = 500;
const MAX_PAGES = 10;
const GUEST_FRESH_MS = 5 * 60_000;
const GUEST_QUIET_MS = 15 * 60_000; // nobody asked for this long: worth a short wait, as in can-make.ts
// A turn lasts as long as a write and the look afterwards can take, and whoever waits outlasts one that was never given back.
export const STOCK_TIMING = { guestWaitMs: 2500, writeMs: 8000, turnMs: 15_000, turnRetryMs: 600, turnTries: 26 };

const HANGING_MS = 30_000;
let hangingUntil = 0; // per Worker instance, as in ba.ts: after a time-out nobody else waits for it this long
const GUEST_AGAIN_MS = 30_000;
let guestsAskAt = 0; // while one guest's read is on its way, the others get the copy
export const forgetHangingStock = () => { hangingUntil = 0; guestsAskAt = 0; }; // for tests

const base = (env: Env) => `${env.BA_URL.replace(/\/$/, '')}/api`;

/** The lowest of an ingredient's prices in Bar Assistant, whatever size each of them is for. */
function pricePerMl(prices: any): number | null {
  const each = (Array.isArray(prices) ? prices : []).map(p => (p?.price?.currency === 'USD' ? Number(p.price.price) / pourMl(Number(p.amount), p.units) : NaN))
    .filter(n => Number.isFinite(n) && n > 0);
  return each.length ? Math.min(...each) : null;
}

function compact(raw: any[]): BaIngredient[] {
  const names = new Map<number, string>(raw.map(i => [Number(i.id), String(i.name)]));
  return raw.map(i => {
    const id = Number(i.id);
    const up = (String(i.materialized_path ?? '').match(/\d+/g) ?? []).map(Number).filter(a => a !== id);
    const strength = Number(i.strength ?? 0) || 0;
    const image = (i.images ?? []).find((x: any) => Number.isInteger(x?.id));
    return {
      id, name: String(i.name), in_stock: Boolean(i.in_bar_shelf), up, abv: strength > 0 ? strength : null,
      kind: kindOf(String(i.name), up.map(a => names.get(a) ?? ''), strength), general: isGeneral(String(i.name)),
      image: image ? { id: image.id, ver: photoVersion(image) } : null, price: pricePerMl(i.prices),
    };
  });
}

/** Straight from Bar Assistant, and saved unless it is only for a look. Throws when it can't be reached. */
async function read(env: Env, save = true): Promise<Copy> {
  const at = Date.now(); // a change made while this reads must count as newer
  const raw: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    let r: Response;
    try {
      r = await fetch(`${base(env)}/ingredients?include=images,prices&per_page=${PAGE_SIZE}&page=${page}`, {
        headers: baHeaders(env), redirect: 'manual', signal: AbortSignal.timeout(BA_TIMING.timeoutMs),
      });
    } catch (err) {
      if ((err as Error)?.name === 'TimeoutError') hangingUntil = Date.now() + HANGING_MS;
      throw new BarAssistantError(502, 'Bar Assistant unreachable');
    }
    if (!r.ok) throw new BarAssistantError(502, `Bar Assistant answered ${r.status}`);
    const body = await r.json() as { data?: any[]; meta?: { last_page?: number } };
    raw.push(...(body.data ?? []).filter(i => Number.isInteger(Number(i?.id)) && typeof i.name === 'string'));
    if (page >= Number(body.meta?.last_page ?? 1)) break;
  }
  // An empty library is a fault, not news: keep the last copy.
  if (!raw.length) throw new BarAssistantError(502, 'No ingredients');
  const copy = { at, list: compact(raw) };
  if (!save) return copy;
  const before = await saved(env);
  await env.CACHE.put(KEY, JSON.stringify(copy), { expirationTtl: KEEP_S }).catch(err => console.error('Saving the ingredients failed', err));
  if (before) await noticeIn(env, before, copy).catch(err => console.error('Following Bar Assistant failed', err));
  return copy;
}

/** One we can't read is no copy at all. */
async function saved(env: Env): Promise<Copy | null> {
  try {
    const raw = await env.CACHE.get(KEY);
    return raw ? JSON.parse(raw) as Copy : null;
  } catch (err) {
    console.error('Reading the saved ingredients failed', err);
    return null;
  }
}

async function withChanges(env: Env, copy: Copy): Promise<BaIngredient[]> {
  const changed = await changesSince(env, copy.at);
  return changed.size ? copy.list.map(i => (changed.has(i.id) ? { ...i, in_stock: changed.get(i.id)! } : i)) : copy.list;
}

/** For the owner and staff: a copy up to `freshMs` old will do. Null when Bar Assistant has never been reached. */
export async function baIngredients(env: Env, freshMs = 60_000): Promise<BaIngredients | null> {
  const copy = await saved(env);
  if (copy && Date.now() - copy.at < freshMs) return { list: await withChanges(env, copy), checked: true };
  if (copy && Date.now() < hangingUntil) return { list: await withChanges(env, copy), checked: false };
  try {
    return { list: await withChanges(env, await read(env)), checked: true };
  } catch (err) {
    console.error('Reading ingredients failed', err);
    return copy ? { list: await withChanges(env, copy), checked: false } : null;
  }
}

/** As it is this second, for a look before or after a change. Not saved: KV takes one copy a second, and that has to be the one after it. */
export async function baNow(env: Env): Promise<BaIngredient[] | null> {
  try {
    return (await read(env, false)).list;
  } catch (err) {
    console.error('Looking at the ingredients failed', err);
    return null;
  }
}

/** For guests, who never wait for the homelab when there is a copy that is not from another day. `later` runs a job after the answer. */
export async function guestIngredients(env: Env, later: (job: Promise<unknown>) => void): Promise<BaIngredient[] | null> {
  const copy = await saved(env);
  const age = copy ? Date.now() - copy.at : Infinity;
  if (copy && (age < GUEST_FRESH_MS || Date.now() < Math.max(hangingUntil, guestsAskAt))) return withChanges(env, copy);
  guestsAskAt = Date.now() + GUEST_AGAIN_MS;
  const reading = read(env);
  later(reading);
  if (copy && age < GUEST_QUIET_MS) return withChanges(env, copy);
  const tooSlow = new Promise<null>(done => { setTimeout(done, copy ? STOCK_TIMING.guestWaitMs : BA_TIMING.timeoutMs, null); });
  const latest = await Promise.race([reading.catch(() => null), tooSlow]) ?? copy;
  return latest && withChanges(env, latest);
}

/** Whether this picture is one of an ingredient we know, so that the photo route can't be used to read anything else. */
export const knownImage = async (env: Env, id: number, ver: string) =>
  Boolean((await saved(env))?.list.some(i => i.image?.id === id && i.image.ver === ver));

// ---------------------------------------------------------------------------
// Changing it
// ---------------------------------------------------------------------------

export class ShelfWriteError extends Error {
  /** `unsure`: Bar Assistant may have done it all the same. */
  constructor(public code: 'not_configured' | 'ba_forbidden' | 'ba_unavailable' | 'unknown_ingredient', message: string, public unsure = false) { super(message); }
}

async function post(env: Env, path: string, body: object): Promise<Response> {
  if (!env.BA_SHELF_TOKEN) throw new ShelfWriteError('not_configured', "This site isn't allowed to change anything in Bar Assistant yet. Change it there.");
  let r: Response;
  try {
    r = await fetch(`${base(env)}${path}`, {
      method: 'POST',
      headers: { ...baHeaders(env), Authorization: `Bearer ${env.BA_SHELF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(STOCK_TIMING.writeMs),
    });
  } catch {
    throw new ShelfWriteError('ba_unavailable', "Can't reach Bar Assistant right now. Try again in a moment.", true);
  }
  if (r.status === 401 || r.status === 403) throw new ShelfWriteError('ba_forbidden', 'Bar Assistant refused the change. Change it there.');
  if (r.status === 422) throw new ShelfWriteError('unknown_ingredient', "Bar Assistant doesn't have that ingredient any more. Reload the page.");
  if (!r.ok) throw new ShelfWriteError('ba_unavailable', `Bar Assistant answered ${r.status}. Try again in a moment.`, r.status >= 500);
  return r;
}

// Bar Assistant reads its whole stock, changes it and writes all of it back, so of two changes at the same moment one is lost.
async function inTurn<T>(env: Env, work: () => Promise<T>): Promise<T> {
  const me = newId();
  for (let tries = 1; ; tries++) {
    const now = Date.now();
    const r = await env.DB.prepare('UPDATE stock_turn SET holder = ?, since = ? WHERE id = 1 AND (holder IS NULL OR since < ?)').bind(me, now, now - STOCK_TIMING.turnMs).run();
    if (r.meta.changes) break;
    if (tries >= STOCK_TIMING.turnTries) throw new ShelfWriteError('ba_unavailable', 'Someone else is changing the stock right now. Try again in a moment.');
    await new Promise(done => { setTimeout(done, STOCK_TIMING.turnRetryMs); });
  }
  try {
    return await work();
  } finally {
    await env.DB.prepare('UPDATE stock_turn SET holder = NULL WHERE holder = ?').bind(me).run().catch(err => console.error('Giving the turn back failed', err));
  }
}

export type Source = 'owner' | 'staff' | 'shopping';

/** Marks ingredients in or out in Bar Assistant. The first is what somebody marked, the others are general entries that go along. `before` is about the first. */
export async function setInStock(env: Env, ids: number[], inStock: boolean, source: Source, before: object | null = null): Promise<void> {
  await inTurn(env, () => post(env, `/bars/${encodeURIComponent(env.BA_BAR)}/inventory/ingredients/batch-${inStock ? 'store' : 'delete'}`, { ingredients: ids }).catch(async err => {
    if (!(err instanceof ShelfWriteError) || !err.unsure) throw err;
    const now = (await baNow(env))?.filter(i => ids.includes(i.id));
    if (now?.length !== ids.length || now.some(i => i.in_stock !== inStock)) throw err;
  }));
  const at = new Date().toISOString();
  // What was saved for an undo stays when an ingredient that is out already is marked out again.
  await env.DB.batch(ids.map((id, n) => env.DB.prepare(
    `INSERT INTO stock_changes (ingredient_id, in_stock, source, at, before) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (ingredient_id) DO UPDATE SET source = excluded.source, at = excluded.at,
       before = CASE WHEN excluded.in_stock = 0 AND in_stock = 0 THEN COALESCE(excluded.before, before) ELSE excluded.before END, in_stock = excluded.in_stock`,
  ).bind(id, inStock ? 1 : 0, source, at, n > 0 && !inStock ? '{"along":true}' : n === 0 && before ? JSON.stringify(before) : null)));
  await env.CACHE.delete('creator:shelf').catch(err => console.error('Clearing the creator shelf failed', err)); // its in-stock list (src/creator.ts)
}

export interface NewIngredient { name: string; abv: number | null; parentId: number | null; photo: string | null }

/** Adds an ingredient to Bar Assistant and gives its id. It starts out of stock. `photo` is a data: address of a picture that was looked at before. */
export async function createIngredient(env: Env, i: NewIngredient): Promise<{ id: number; photoSaved: boolean }> {
  let image: number | null = null;
  if (i.photo) {
    // An ingredient without its picture beats none.
    try {
      const up = await (await post(env, '/images', { images: [{ image: i.photo, sort: 1 }] })).json() as { data?: { id?: unknown }[] };
      image = Number(up.data?.[0]?.id) || null;
    } catch (err) {
      console.error('Saving the picture of a new ingredient failed', err);
    }
  }
  let failed: unknown = new ShelfWriteError('ba_unavailable', "Bar Assistant didn't say whether that worked. Reload the page to see if it is there.");
  try {
    const r = await post(env, '/ingredients', {
      name: i.name, strength: i.abv ?? 0, ...(i.parentId === null ? {} : { parent_ingredient_id: i.parentId }), ...(image === null ? {} : { images: [image] }),
    });
    // The answer has no body, only the address of the new ingredient.
    const id = Number(/\/ingredients\/(\d+)\/?$/.exec(r.headers.get('Location') ?? '')?.[1]);
    if (id) return { id, photoSaved: image !== null };
  } catch (err) {
    if (!(err instanceof ShelfWriteError) || !err.unsure) throw err;
    failed = err;
  }
  // There was none by that name a moment ago, so one that is there now is ours.
  const id = (await baNow(env))?.find(x => x.name === i.name)?.id;
  if (!id) throw failed;
  return { id, photoSaved: image !== null };
}

// ---------------------------------------------------------------------------
// Our own bottles
// ---------------------------------------------------------------------------

const WRONG_TAP_MS = 30 * 60_000;
const WITH_SPARES_MS = 24 * 3600_000; // nobody runs out with spares behind it: that was a wrong tap, however late somebody finds it

/** What stock_changes keeps for later, see migration 0019. */
export interface Before {
  bottles?: [id: string, level_ml: number | null, spares: number, counted_at: string | null][]; // marked out: what was in our bottles
  alone?: number[];                                                                             // marked in: the general entries that were in without it
  along?: true;                                                                                 // this is a general entry that went out with the last of its bottles
}

/** The ones of these that were marked out here not long ago, with what that did. */
export async function takenOut(env: Env, ids: number[]): Promise<Map<number, Before>> {
  const { results } = await env.DB.prepare(
    'SELECT ingredient_id AS id, at, before FROM stock_changes WHERE in_stock = 0 AND before IS NOT NULL AND at > ? AND ingredient_id IN (SELECT value FROM json_each(?))',
  ).bind(new Date(Date.now() - WITH_SPARES_MS).toISOString(), JSON.stringify(ids)).all<{ id: number; at: string; before: string }>();
  const lately = new Date(Date.now() - WRONG_TAP_MS).toISOString();
  return new Map(results.map(r => [r.id, JSON.parse(r.before) as Before, r.at] as const)
    .filter(([, was, at]) => at > lately || was.bottles?.some(([,, spares]) => spares > 0)).map(([id, was]) => [id, was]));
}

/** The ones of these that went out along with the last of their bottles, and that nobody marked since. */
export async function wentAlong(env: Env, ids: number[]): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "SELECT ingredient_id AS id FROM stock_changes WHERE in_stock = 0 AND json_extract(before, '$.along') IS NOT NULL AND ingredient_id IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify(ids)).all<{ id: number }>();
  return results.map(r => r.id);
}

/** General entries that were in stock on their own when this one was marked in a moment ago. */
export async function justAlone(env: Env, id: number): Promise<number[]> {
  const r = await env.DB.prepare('SELECT before FROM stock_changes WHERE ingredient_id = ? AND in_stock = 1 AND at > ?')
    .bind(id, new Date(Date.now() - WRONG_TAP_MS).toISOString()).first<{ before: string | null }>();
  return (r?.before && (JSON.parse(r.before) as Before).alone) || [];
}

/**
 * Back in stock while every bottle we keep of it is finished. After a mistake they are as they were (`before`, from takenOut),
 * else the one counted last is a full one again. True when something was put back as it was.
 */
export async function giveBack(env: Env, ids: number[], before: Map<number, Before>): Promise<boolean> {
  const at = new Date().toISOString();
  const back = [...before].flatMap(([id, was]) => (was.bottles ?? []).map(([bottle, level, spares, counted]) => env.DB.prepare(
    'UPDATE bottles SET level_ml = ?, spares = ?, counted_at = ?, updated_at = ? WHERE id = ? AND ingredient_id = ? AND level_ml IS 0 AND spares = 0')
    .bind(level, spares, counted, at, bottle, id)));
  // In this order: what was put back is not finished any more, so the second step leaves it alone.
  const done = await env.DB.batch([...back, refill(env, ids, at),
    env.DB.prepare('UPDATE stock_changes SET before = NULL WHERE in_stock = 0 AND ingredient_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids))]);
  return done.slice(0, back.length).some(r => r.meta.changes > 0);
}

const refill = (env: Env, ids: number[], at: string) => env.DB.prepare(
  `UPDATE bottles SET level_ml = size_ml, counted_at = ?, updated_at = ? WHERE id IN (
     SELECT id FROM (
       SELECT id, ROW_NUMBER() OVER (PARTITION BY ingredient_id ORDER BY counted_at DESC, created_at DESC, id) AS n FROM bottles b
       WHERE ingredient_id IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM bottles o WHERE o.ingredient_id = b.ingredient_id AND NOT (o.level_ml IS 0 AND o.spares = 0))
     ) WHERE n = 1)`,
).bind(at, at, JSON.stringify(ids));

/** Someone marked it in stock in Bar Assistant itself since the last copy. */
async function noticeIn(env: Env, was: Copy, now: Copy) {
  const old = new Map((await withChanges(env, was)).map(i => [i.id, i.in_stock]));
  const changed = await changesSince(env, now.at);
  const ids = now.list.filter(i => i.in_stock && old.get(i.id) === false && changed.get(i.id) !== false).map(i => i.id);
  if (ids.length) await giveBack(env, ids, await takenOut(env, ids));
}
