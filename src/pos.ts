// POS v2 core: bar nights (pause, 86), rounds of items, the item status machine and the queue.
//
// Every status write is a conditional UPDATE (`WHERE id = ? AND status = ? AND version = ?`) inside a
// D1 batch (one transaction), with its audit row inserted under the same condition first. Whoever
// writes second changes nothing and is told so (stale / in_progress), so concurrent taps are safe.
import type { Env, Role } from './env';
import { type DrinkOptions, type OptionsView, optionsView, parseStored } from './item-options';
import { newId } from './nights';
import { type PartyInfo, tonightsPartyInfo } from './parties';
import { PIN_IP_WINDOW_MS, PIN_LOCK_WINDOW_MS, type TabRow, drinksTonight, getTab } from './tabs';

export type ItemStatus = 'received' | 'making' | 'needs_reply' | 'ready' | 'completed' | 'declined' | 'cancelled';
export type Actor = Role | 'guest' | 'system';

export const ITEM_STATUSES: ItemStatus[] = ['received', 'making', 'needs_reply', 'ready', 'completed', 'declined', 'cancelled'];
export const OPEN_STATUSES: ItemStatus[] = ['received', 'needs_reply', 'making', 'ready'];
export const OPEN_SQL = `('received','needs_reply','making','ready')`;

export const MAX_ITEMS_PER_ROUND = 6;
export const MAX_OPEN_ITEMS_PER_TAB = 8;
export const MAX_OPEN_CUSTOM_PER_TAB = 1;
export const UNDO_WINDOW_MS = 10 * 60_000;
export const IDEMPOTENCY_TTL_MS = 24 * 3600_000;
export const DONE_ROUNDS_IN_QUEUE = 30;
export const HISTORY_NIGHTS = 30;
export const MESSAGE_MAX = 200;
export const REASON_MAX = 120;
export const PAUSE_MESSAGE_MAX = 80;

// Staff transitions (the guest ones are cancel and reply, handled separately). needs_reply is only
// reachable through POST /items/:id/ask.
export const STAFF_TRANSITIONS: Record<ItemStatus, ItemStatus[]> = {
  received: ['making', 'ready', 'declined', 'cancelled'],
  needs_reply: ['received', 'making', 'declined', 'cancelled'],
  making: ['ready', 'received', 'declined', 'cancelled'],
  ready: ['completed', 'making', 'declined'],
  completed: ['ready'],
  declined: ['received'],
  cancelled: ['received'],
};

export const COMPLETION_REASONS = ['no_show'] as const; // staff may send these; 'auto'/'bar_closed' are system-only

export const isoNow = () => new Date().toISOString();
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

// ---------------------------------------------------------------------------
// Rows and shapes
// ---------------------------------------------------------------------------

export interface NightRow {
  id: string;
  opened_at: string;
  closed_at: string | null;
  opened_by: string;
  paused: number;
  pause_message: string | null;
  last_activity_at: string | null;
  closed_reason: string | null;
}

export interface RoundRow {
  id: string;
  night_id: string;
  tab_id: string;
  priority: number;
  idempotency_key: string | null;
  created_by_role: string;
  created_at: string;
}

export interface ItemRow {
  id: string;
  round_id: string;
  night_id: string;
  tab_id: string;
  position: number;
  type: 'menu' | 'custom';
  cocktail_slug: string | null;
  cocktail_name: string;
  custom: string | null;
  made_slug: string | null;
  made_name: string | null;
  for_name: string | null;
  notes: string;
  status: ItemStatus;
  status_reason: string | null;
  version: number;
  rating: number;
  ba_cocktail_id: number | null;
  ba_cocktail_slug: string | null;
  created_at: string;
  updated_at: string;
  status_at: string;
  ready_at: string | null;
  completed_at: string | null;
  poured: string | null; // what the bottles were counted down for (src/stock.ts); never sent to anyone
  options: string | null; // DrinkOptions as JSON (src/options.ts)
}

export interface CustomSpec {
  base: string | null;
  vibes: string[];
  strength: 'light' | 'normal' | 'strong' | null;
  avoid: string;
  description: string;
  bartenders_choice: boolean;
  no_alcohol: boolean;
}

export interface ItemMessage { from: 'bar' | 'guest'; body: string; at: string }

export interface Item {
  id: string;
  round_id: string;
  type: 'menu' | 'custom';
  cocktail_slug: string | null;
  cocktail_name: string;
  custom: CustomSpec | null;
  options: OptionsView;
  made_slug: string | null;
  made_name: string | null;
  for_name: string | null;
  notes: string;
  status: ItemStatus;
  status_reason: string | null;
  version: number;
  rating: -1 | 0 | 1;
  messages: ItemMessage[];
  ba_cocktail_id: number | null;
  created_at: string;
  updated_at: string;
  ready_at: string | null;
  completed_at: string | null;
}

export interface Round {
  id: string;
  night_id: string;
  tab: { id: string; name: string; code: string; drinks_tonight: number; kiosk: boolean };
  priority: boolean;
  created_at: string;
  items: Item[];
}

export interface BarState {
  open: boolean;
  night_id: string | null;
  opened_at: string | null;
  paused: boolean;
  pause_message: string | null;
  eighty_six: string[];
  party: PartyInfo | null; // the seasonal or party menu that is on tonight; null for Bar Assistant's own
  off_menu: boolean; // guests may also order what isn't on tonight's menu, as long as we can make it (src/can-make.ts)
}

// ---------------------------------------------------------------------------
// Nights, pause, 86
// ---------------------------------------------------------------------------

export async function currentNight(env: Env) {
  return env.DB.prepare('SELECT * FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC LIMIT 1').first<NightRow>();
}

export async function eightySix(env: Env, nightId: string): Promise<string[]> {
  return (await env.DB.prepare('SELECT slug FROM eighty_six WHERE night_id = ? ORDER BY slug').bind(nightId).all<{ slug: string }>())
    .results.map(r => r.slug);
}

// On only when the table says so: a read that fails must not stop the bar, only the extra drinks.
export const offMenuOn = (env: Env): Promise<boolean> =>
  env.DB.prepare("SELECT value FROM settings WHERE key = 'off_menu'").first<{ value: string }>()
    .then(r => r?.value === 'on', err => { console.error('Reading the off-menu switch failed', err); return false; });

/** One of the switches that stay as they are from one night to the next. */
export async function saveSetting(env: Env, key: string, value: string) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, isoNow()).run();
}

export const setOffMenu = (env: Env, on: boolean) => saveSetting(env, 'off_menu', on ? 'on' : 'off');

export async function barState(env: Env, night?: NightRow | null): Promise<BarState> {
  const n = night === undefined ? await currentNight(env) : night;
  const [party, off_menu] = await Promise.all([tonightsPartyInfo(env), offMenuOn(env)]);
  if (!n) return { open: false, night_id: null, opened_at: null, paused: false, pause_message: null, eighty_six: [], party, off_menu };
  return {
    open: true,
    night_id: n.id,
    opened_at: n.opened_at,
    paused: !!n.paused,
    pause_message: n.paused ? n.pause_message : null,
    eighty_six: await eightySix(env, n.id),
    party,
    off_menu,
  };
}

export async function touchNight(env: Env, nightId: string) {
  await env.DB.prepare('UPDATE bar_sessions SET last_activity_at = ? WHERE id = ?').bind(isoNow(), nightId).run();
}

export async function setPaused(env: Env, nightId: string, paused: boolean, message: string | null) {
  await env.DB.prepare('UPDATE bar_sessions SET paused = ?, pause_message = ?, last_activity_at = ? WHERE id = ?')
    .bind(paused ? 1 : 0, paused ? message : null, isoNow(), nightId).run();
}

export async function setEightySix(env: Env, nightId: string, slug: string, out: boolean) {
  const at = isoNow();
  await env.DB.batch([
    out
      ? env.DB.prepare('INSERT OR IGNORE INTO eighty_six (night_id, slug, created_at) VALUES (?, ?, ?)').bind(nightId, slug, at)
      : env.DB.prepare('DELETE FROM eighty_six WHERE night_id = ? AND slug = ?').bind(nightId, slug),
    env.DB.prepare('UPDATE bar_sessions SET last_activity_at = ? WHERE id = ?').bind(at, nightId),
  ]);
}

const OPEN_NIGHTS = 'SELECT id FROM bar_sessions WHERE closed_at IS NULL';

export async function countOpenItemsTonight(env: Env): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items WHERE night_id IN (${OPEN_NIGHTS}) AND status IN ${OPEN_SQL}`)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

// Closes every open night. Open items are cancelled ("Bar closed") or completed ("bar_closed").
// Returns how many items changed. Items, their audit rows and the night close are one transaction, so
// this is the only place a night is closed.
export async function closeNight(env: Env, mode: 'cancel' | 'complete', by: Actor, closedReason: string | null = null) {
  const at = isoNow();
  const to: ItemStatus = mode === 'cancel' ? 'cancelled' : 'completed';
  const reason = mode === 'cancel' ? 'Bar closed' : 'bar_closed';
  const where = `night_id IN (${OPEN_NIGHTS}) AND status IN ${OPEN_SQL}`;
  const res = await env.DB.batch([
    env.DB.prepare(`SELECT id, round_id, tab_id FROM items WHERE ${where}`),
    env.DB.prepare(
      `INSERT INTO item_events (item_id, from_status, to_status, by_role, reason, at) SELECT id, status, ?, ?, ?, ? FROM items WHERE ${where}`,
    ).bind(to, by, reason, at),
    env.DB.prepare(
      `UPDATE items SET status = ?, status_reason = ?, version = version + 1, updated_at = ?, status_at = ?,
         completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END WHERE ${where}`,
    ).bind(to, reason, at, at, to, at),
    env.DB.prepare('UPDATE bar_sessions SET closed_at = ?, closed_reason = ? WHERE closed_at IS NULL').bind(at, closedReason),
  ]);
  const changed = (res[0]?.results ?? []) as { id: string; round_id: string; tab_id: string }[];
  return { affected: changed.length, mode, items: changed, roundIds: [...new Set(changed.map(r => r.round_id))] };
}

// ---------------------------------------------------------------------------
// Items and rounds: reads
// ---------------------------------------------------------------------------

export async function getItem(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first<ItemRow>();
}

export async function getRound(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM rounds WHERE id = ?').bind(id).first<RoundRow>();
}

async function inChunks<T>(ids: string[], fetch: (chunk: string[], marks: string) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 90) {
    const chunk = unique.slice(i, i + 90);
    out.push(...await fetch(chunk, chunk.map(() => '?').join(',')));
  }
  return out;
}

export async function messagesFor(env: Env, itemIds: string[]): Promise<Map<string, ItemMessage[]>> {
  const rows = await inChunks(itemIds, async (chunk, marks) => (await env.DB.prepare(
    `SELECT item_id, from_side, body, at FROM item_messages WHERE item_id IN (${marks}) ORDER BY item_id, id`,
  ).bind(...chunk).all<{ item_id: string; from_side: 'bar' | 'guest'; body: string; at: string }>()).results);
  const out = new Map<string, ItemMessage[]>();
  for (const r of rows) {
    const list = out.get(r.item_id) ?? [];
    list.push({ from: r.from_side, body: r.body, at: r.at });
    out.set(r.item_id, list);
  }
  return out;
}

export function parseCustom(json: string | null): CustomSpec | null {
  if (!json) return null;
  try { return JSON.parse(json) as CustomSpec; } catch { return null; }
}

export function serializeItem(r: ItemRow, messages: ItemMessage[] = []): Item {
  return {
    id: r.id,
    round_id: r.round_id,
    type: r.type,
    cocktail_slug: r.cocktail_slug,
    cocktail_name: r.cocktail_name,
    custom: parseCustom(r.custom),
    options: optionsView(parseStored(r.options)),
    made_slug: r.made_slug,
    made_name: r.made_name,
    for_name: r.for_name,
    notes: r.notes,
    status: r.status,
    status_reason: r.status_reason,
    version: r.version,
    rating: (r.rating === 1 || r.rating === -1 ? r.rating : 0) as -1 | 0 | 1,
    messages,
    ba_cocktail_id: r.ba_cocktail_id,
    created_at: r.created_at,
    updated_at: r.updated_at,
    ready_at: r.ready_at,
    completed_at: r.completed_at,
  };
}

export async function itemView(env: Env, r: ItemRow): Promise<Item> {
  return serializeItem(r, (await messagesFor(env, [r.id])).get(r.id) ?? []);
}

// Rounds with their items, messages and tab summary, in the order given. `counted`: tonight's drinks per tab, when known.
export async function hydrateRounds(env: Env, rounds: RoundRow[], counted?: Map<string, number>): Promise<Round[]> {
  if (!rounds.length) return [];
  const items = await inChunks(rounds.map(r => r.id), async (chunk, marks) => (await env.DB.prepare(
    `SELECT * FROM items WHERE round_id IN (${marks}) ORDER BY round_id, position`,
  ).bind(...chunk).all<ItemRow>()).results);
  const tabs = await inChunks(rounds.map(r => r.tab_id), async (chunk, marks) => (await env.DB.prepare(
    `SELECT * FROM tabs WHERE id IN (${marks})`,
  ).bind(...chunk).all<TabRow>()).results);
  const messages = await messagesFor(env, items.map(i => i.id));
  const drinks = counted ?? await drinksTonight(env, tabs.map(t => t.id));
  const tabById = new Map(tabs.map(t => [t.id, t]));
  const byRound = new Map<string, Item[]>();
  for (const i of items) {
    const list = byRound.get(i.round_id) ?? [];
    list.push(serializeItem(i, messages.get(i.id) ?? []));
    byRound.set(i.round_id, list);
  }
  return rounds.map(r => {
    const t = tabById.get(r.tab_id);
    return {
      id: r.id,
      night_id: r.night_id,
      tab: { id: r.tab_id, name: t?.name ?? '', code: t?.code ?? '', drinks_tonight: drinks.get(r.tab_id) ?? 0, kiosk: !!t?.kiosk },
      priority: !!r.priority,
      created_at: r.created_at,
      items: byRound.get(r.id) ?? [],
    };
  });
}

export async function roundView(env: Env, id: string): Promise<Round | null> {
  const r = await getRound(env, id);
  return r ? (await hydrateRounds(env, [r]))[0]! : null;
}

const HAS_OPEN = `EXISTS (SELECT 1 FROM items i WHERE i.round_id = r.id AND i.status IN ${OPEN_SQL})`;
// A guest's "on the way" round: still has an open item and belongs to the night that is open now.
const IS_LIVE = `(${HAS_OPEN} AND r.night_id IN (${OPEN_NIGHTS}))`;

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Staff queue: open rounds (priority first, then oldest) and the last finished rounds of the night.
// Every order and status change makes each queue screen ask again, and D1 bills every row it reads or sorts. So
// this reads the night's items once and groups them here, instead of asking SQL to look into every round.
export async function queueRounds(env: Env, nightId: string) {
  const items = (await env.DB.prepare('SELECT round_id, tab_id, status, status_at, created_at FROM items WHERE night_id = ?')
    .bind(nightId).all<Pick<ItemRow, 'round_id' | 'tab_id' | 'status' | 'status_at' | 'created_at'>>()).results;
  const rounds = new Map<string, { open: boolean; last: string; at: string }>();
  const drinks = new Map<string, number>();
  for (const i of items) {
    const r = rounds.get(i.round_id) ?? { open: false, last: '', at: i.created_at };
    r.open ||= OPEN_STATUSES.includes(i.status);
    if (i.status_at > r.last) r.last = i.status_at;
    rounds.set(i.round_id, r);
    if (i.status !== 'declined' && i.status !== 'cancelled') drinks.set(i.tab_id, (drinks.get(i.tab_id) ?? 0) + 1);
  }
  const open = [...rounds].filter(([, r]) => r.open).map(([id]) => id);
  const done = [...rounds].filter(([, r]) => !r.open)
    .sort(([x, a], [y, b]) => compare(b.last, a.last) || compare(a.at, b.at) || compare(x, y))
    .slice(0, DONE_ROUNDS_IN_QUEUE).map(([id]) => id);
  const rows = new Map((await inChunks([...open, ...done], async (chunk, marks) => (await env.DB.prepare(
    `SELECT * FROM rounds WHERE id IN (${marks})`,
  ).bind(...chunk).all<RoundRow>()).results)).map(r => [r.id, r]));
  const pick = (ids: string[]) => ids.flatMap(id => rows.get(id) ?? []); // a tab deleted meanwhile takes its rounds along
  const first = pick(open).sort((a, b) => b.priority - a.priority || compare(a.created_at, b.created_at) || compare(a.id, b.id));
  const all = await hydrateRounds(env, [...first, ...pick(done)], drinks);
  return { open: all.slice(0, first.length), done: all.slice(first.length) };
}

// A guest's rounds: live ones (open item, current open night; oldest first) and everything else
// grouped by night (newest first).
export async function roundsForTab(env: Env, tabId: string) {
  const open = (await env.DB.prepare(
    `SELECT r.* FROM rounds r WHERE r.tab_id = ? AND ${IS_LIVE} ORDER BY r.created_at ASC`,
  ).bind(tabId).all<RoundRow>()).results;
  const nights = (await env.DB.prepare(
    `SELECT b.id AS night_id, b.opened_at FROM bar_sessions b
     WHERE b.id IN (SELECT r.night_id FROM rounds r WHERE r.tab_id = ? AND NOT ${IS_LIVE})
     ORDER BY b.opened_at DESC LIMIT ?`,
  ).bind(tabId, HISTORY_NIGHTS).all<{ night_id: string; opened_at: string }>()).results;
  const done = await inChunks(nights.map(n => n.night_id), async (chunk, marks) => (await env.DB.prepare(
    `SELECT r.* FROM rounds r WHERE r.tab_id = ? AND r.night_id IN (${marks}) AND NOT ${IS_LIVE} ORDER BY r.created_at DESC`,
  ).bind(tabId, ...chunk).all<RoundRow>()).results);
  const all = await hydrateRounds(env, [...open, ...done]);
  const past = all.slice(open.length);
  return {
    open: all.slice(0, open.length),
    history: nights.map(n => ({ night_id: n.night_id, opened_at: n.opened_at, rounds: past.filter(r => r.night_id === n.night_id) })),
  };
}

// ---------------------------------------------------------------------------
// Rounds: create
// ---------------------------------------------------------------------------

export interface NewItem {
  type: 'menu' | 'custom';
  cocktail_slug: string | null;
  cocktail_name: string;
  custom: CustomSpec | null;
  options: DrinkOptions | null;
  for_name: string | null;
  notes: string;
}

export type CreateRoundResult =
  | { ok: true; created: boolean; round: RoundRow }
  | { ok: false; code: 'closed' | 'paused' | 'unavailable' | 'custom_limit' | 'conflict' | 'tab_gone' }
  | { ok: false; code: 'too_many_open'; open: number };

export async function roundByKey(env: Env, tabId: string, key: string) {
  return env.DB.prepare('SELECT * FROM rounds WHERE tab_id = ? AND idempotency_key = ?').bind(tabId, key).first<RoundRow>();
}

// Open items of the tab in the open night only: a stray open item left in a closed night never blocks a tab.
export async function openCounts(env: Env, tabId: string) {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS items, COALESCE(SUM(type = 'custom'), 0) AS customs FROM items
     WHERE tab_id = ? AND status IN ${OPEN_SQL} AND night_id IN (${OPEN_NIGHTS})`,
  ).bind(tabId).first<{ items: number; customs: number }>();
  return { items: r?.items ?? 0, customs: r?.customs ?? 0 };
}

// Inserts the round and its items in one transaction. The insert itself re-checks that the night is
// open and not paused, that no slug got 86'd, and the per-tab limits, so a race between the checks in
// the route and this write cannot slip past them. A duplicate idempotency key returns the original.
// tab_gone: the owner deleted the tab, or merged it into another one, after it was read.
export async function createRound(env: Env, o: {
  night: NightRow; tabId: string; role: Role; key: string; items: NewItem[]; exemptFromCap: boolean;
}): Promise<CreateRoundResult> {
  const id = newId();
  const at = isoNow();
  const customs = o.items.filter(i => i.type === 'custom').length;
  const slugs = JSON.stringify(o.items.filter(i => i.cocktail_slug).map(i => i.cocktail_slug));
  const stmts = [
    env.DB.prepare(
      `INSERT INTO rounds (id, night_id, tab_id, priority, idempotency_key, created_by_role, created_at)
       SELECT ?1, ?2, ?3, 0, ?4, ?5, ?6
       WHERE EXISTS (SELECT 1 FROM bar_sessions WHERE id = ?2 AND closed_at IS NULL AND paused = 0)
         AND NOT EXISTS (SELECT 1 FROM eighty_six WHERE night_id = ?2 AND slug IN (SELECT value FROM json_each(?7)))
         AND (SELECT COUNT(*) FROM items WHERE tab_id = ?3 AND type = 'custom' AND status IN ${OPEN_SQL}
              AND night_id IN (${OPEN_NIGHTS})) + ?8 <= ?9
         AND (?10 OR (SELECT COUNT(*) FROM items WHERE tab_id = ?3 AND status IN ${OPEN_SQL}
              AND night_id IN (${OPEN_NIGHTS})) + ?11 <= ?12)`,
    ).bind(id, o.night.id, o.tabId, o.key, o.role, at, slugs, customs, MAX_OPEN_CUSTOM_PER_TAB,
      o.exemptFromCap ? 1 : 0, o.items.length, MAX_OPEN_ITEMS_PER_TAB),
  ];
  o.items.forEach((item, position) => {
    const itemId = newId();
    stmts.push(env.DB.prepare(
      `INSERT INTO items (id, round_id, night_id, tab_id, position, type, cocktail_slug, cocktail_name, custom, options,
         for_name, notes, status, version, created_at, updated_at, status_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM rounds WHERE id = ?)`,
    ).bind(itemId, id, o.night.id, o.tabId, position, item.type, item.cocktail_slug, item.cocktail_name,
      item.custom ? JSON.stringify(item.custom) : null, item.options ? JSON.stringify(item.options) : null, item.for_name, item.notes, at, at, at, id));
    stmts.push(env.DB.prepare(
      `INSERT INTO item_events (item_id, from_status, to_status, by_role, reason, at)
       SELECT ?, NULL, 'received', ?, NULL, ? WHERE EXISTS (SELECT 1 FROM rounds WHERE id = ?)`,
    ).bind(itemId, o.role, at, id));
  });
  try {
    const res = await env.DB.batch(stmts);
    if ((res[0]?.meta.changes ?? 0) === 1) {
      const round = await getRound(env, id);
      return round ? { ok: true, created: true, round } : { ok: false, code: 'tab_gone' };
    }
  } catch (err) {
    // The database can save the round and lose the answer. It counts as made here, or nobody would announce it: the phone's retry finds it and stays quiet.
    const saved = await getRound(env, id).catch(() => null);
    if (saved) return { ok: true, created: true, round: saved };
    if (/FOREIGN KEY/i.test(String(err)) && !(await getTab(env, o.tabId))) return { ok: false, code: 'tab_gone' };
    if (!/UNIQUE/i.test(String(err))) throw err;
    const existing = await roundByKey(env, o.tabId, o.key);
    if (existing) return { ok: true, created: false, round: existing };
    throw err;
  }
  // The guarded insert refused: work out why.
  const night = await currentNight(env);
  if (!night || night.id !== o.night.id) return { ok: false, code: 'closed' };
  if (night.paused) return { ok: false, code: 'paused' };
  const out = new Set(await eightySix(env, night.id));
  if (o.items.some(i => i.cocktail_slug && out.has(i.cocktail_slug))) return { ok: false, code: 'unavailable' };
  const counts = await openCounts(env, o.tabId);
  if (counts.customs + customs > MAX_OPEN_CUSTOM_PER_TAB) return { ok: false, code: 'custom_limit' };
  if (!o.exemptFromCap && counts.items + o.items.length > MAX_OPEN_ITEMS_PER_TAB) return { ok: false, code: 'too_many_open', open: counts.items };
  return { ok: false, code: 'conflict' };
}

// Frees idempotency keys older than 24 h so a (very late) retry with the same key makes a new round.
export async function expireIdempotencyKeys(env: Env, tabId?: string) {
  const cutoff = isoAgo(IDEMPOTENCY_TTL_MS);
  if (tabId) {
    await env.DB.prepare('UPDATE rounds SET idempotency_key = NULL WHERE tab_id = ? AND idempotency_key IS NOT NULL AND created_at < ?')
      .bind(tabId, cutoff).run();
  } else {
    await env.DB.prepare('UPDATE rounds SET idempotency_key = NULL WHERE idempotency_key IS NOT NULL AND created_at < ?').bind(cutoff).run();
  }
}

export async function setPriority(env: Env, roundId: string, priority: boolean) {
  const r = await env.DB.prepare('UPDATE rounds SET priority = ? WHERE id = ?').bind(priority ? 1 : 0, roundId).run();
  return (r.meta?.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Items: status changes
// ---------------------------------------------------------------------------

export type TransitionError = 'bad_transition' | 'undo_expired' | 'night_closed';

// Checks a staff transition, including the undo windows. Does not touch the database.
export async function staffTransitionError(env: Env, item: ItemRow, to: ItemStatus): Promise<TransitionError | null> {
  if (!STAFF_TRANSITIONS[item.status]?.includes(to)) return 'bad_transition';
  const age = Date.now() - Date.parse(item.status_at);
  const nightClosed = async () => {
    const night = await env.DB.prepare('SELECT closed_at FROM bar_sessions WHERE id = ?').bind(item.night_id).first<{ closed_at: string | null }>();
    return !night || !!night.closed_at;
  };
  if (item.status === 'completed' && to === 'ready') {
    const since = Date.now() - Date.parse(item.completed_at ?? item.status_at);
    if (since > UNDO_WINDOW_MS) return 'undo_expired';
    if (await nightClosed()) return 'night_closed';
  }
  if ((item.status === 'declined' || item.status === 'cancelled') && to === 'received') {
    if (age > UNDO_WINDOW_MS) return 'undo_expired';
    if (await nightClosed()) return 'night_closed';
  }
  return null;
}

function timestampsFor(item: ItemRow, to: ItemStatus, at: string) {
  let readyAt = item.ready_at;
  if (to === 'ready' && item.status !== 'completed') readyAt = at;
  if (to === 'received' || to === 'making' || to === 'needs_reply') readyAt = null;
  const completedAt = to === 'completed' ? at : null;
  return { readyAt, completedAt };
}

// Undo moves (back to received, or completed -> ready) reopen a drink, so they only apply while its
// night is still open. Checked again inside the write: a bar close between the check in
// staffTransitionError and this write cannot leave an open item in a closed night.
export function reopens(from: ItemStatus, to: ItemStatus) {
  return to === 'received' || (from === 'completed' && to === 'ready');
}

// Moves `item` (as loaded, at its current version) to `to`. Returns the new row, or null if the item
// changed in between, or the move reopens it and its night closed meanwhile (nothing was written).
export async function applyStatus(env: Env, item: ItemRow, to: ItemStatus, by: Actor, reason: string | null) {
  const at = isoNow();
  const { readyAt, completedAt } = timestampsFor(item, to, at);
  const cond = `id = ? AND status = ? AND version = ?${reopens(item.status, to)
    ? ' AND EXISTS (SELECT 1 FROM bar_sessions b WHERE b.id = items.night_id AND b.closed_at IS NULL)' : ''}`;
  const res = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO item_events (item_id, from_status, to_status, by_role, reason, at)
       SELECT id, status, ?, ?, ?, ? FROM items WHERE ${cond}`,
    ).bind(to, by, reason, at, item.id, item.status, item.version),
    env.DB.prepare(
      `UPDATE items SET status = ?, status_reason = ?, version = version + 1, updated_at = ?, status_at = ?,
         ready_at = ?, completed_at = ? WHERE ${cond}`,
    ).bind(to, reason, at, at, readyAt, completedAt, item.id, item.status, item.version),
  ]);
  if ((res[1]?.meta.changes ?? 0) !== 1) return null;
  return getItem(env, item.id);
}

// Staff question on a custom item (received or making -> needs_reply), with the message.
export async function askGuest(env: Env, item: ItemRow, message: string, by: Actor) {
  const at = isoNow();
  const cond = `id = ? AND version = ? AND type = 'custom' AND status IN ('received','making')`;
  const res = await env.DB.batch([
    env.DB.prepare(`INSERT INTO item_messages (item_id, from_side, body, at) SELECT id, 'bar', ?, ? FROM items WHERE ${cond}`)
      .bind(message, at, item.id, item.version),
    env.DB.prepare(
      `INSERT INTO item_events (item_id, from_status, to_status, by_role, reason, at)
       SELECT id, status, 'needs_reply', ?, NULL, ? FROM items WHERE ${cond}`,
    ).bind(by, at, item.id, item.version),
    env.DB.prepare(
      `UPDATE items SET status = 'needs_reply', status_reason = NULL, version = version + 1, updated_at = ?, status_at = ?,
         ready_at = NULL WHERE ${cond}`,
    ).bind(at, at, item.id, item.version),
  ]);
  if ((res[2]?.meta.changes ?? 0) !== 1) return null;
  return getItem(env, item.id);
}

// Guest answer: appends the message and moves needs_reply -> received.
export async function guestReply(env: Env, item: ItemRow, message: string) {
  const at = isoNow();
  const cond = `id = ? AND tab_id = ? AND version = ? AND status = 'needs_reply'`;
  const args = [item.id, item.tab_id, item.version];
  const res = await env.DB.batch([
    env.DB.prepare(`INSERT INTO item_messages (item_id, from_side, body, at) SELECT id, 'guest', ?, ? FROM items WHERE ${cond}`)
      .bind(message, at, ...args),
    env.DB.prepare(
      `INSERT INTO item_events (item_id, from_status, to_status, by_role, reason, at)
       SELECT id, status, 'received', 'guest', 'reply', ? FROM items WHERE ${cond}`,
    ).bind(at, ...args),
    env.DB.prepare(`UPDATE items SET status = 'received', version = version + 1, updated_at = ?, status_at = ? WHERE ${cond}`)
      .bind(at, at, ...args),
  ]);
  if ((res[2]?.meta.changes ?? 0) !== 1) return null;
  return getItem(env, item.id);
}

// Field updates that are not status changes (made, rating). Still bump the version.
export async function updateItemFields(env: Env, id: string, fields: Partial<Pick<ItemRow, 'made_slug' | 'made_name' | 'rating' | 'ba_cocktail_id' | 'ba_cocktail_slug'>>, where = '') {
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  const sets = keys.map(k => `${k} = ?`).join(', ');
  const r = await env.DB.prepare(`UPDATE items SET ${sets}, version = version + 1, updated_at = ? WHERE id = ? ${where}`)
    .bind(...keys.map(k => fields[k] ?? null), isoNow(), id).run();
  return (r.meta?.changes ?? 0) === 1;
}

// ---------------------------------------------------------------------------
// Cron jobs
// ---------------------------------------------------------------------------

export const AUTO_COMPLETE_AFTER_MS = 30 * 60_000;
export const AUTO_CLOSE_IDLE_MS = 4 * 3600_000;

// Ready items nobody marked as picked up are completed with reason "auto" after 30 minutes.
// status_at is checked too, so an item put back to Ready (undo) gets a fresh 30 minutes.
export async function autoCompleteReady(env: Env) {
  const cutoff = isoAgo(AUTO_COMPLETE_AFTER_MS);
  const at = isoNow();
  const where = `status = 'ready' AND ready_at < ? AND status_at < ?`;
  const res = await env.DB.batch([
    env.DB.prepare(`SELECT id, round_id FROM items WHERE ${where}`).bind(cutoff, cutoff),
    env.DB.prepare(
      `INSERT INTO item_events (item_id, from_status, to_status, by_role, reason, at)
       SELECT id, status, 'completed', 'system', 'auto', ? FROM items WHERE ${where}`,
    ).bind(at, cutoff, cutoff),
    env.DB.prepare(
      `UPDATE items SET status = 'completed', status_reason = 'auto', version = version + 1, updated_at = ?, status_at = ?,
         completed_at = ? WHERE ${where}`,
    ).bind(at, at, at, cutoff, cutoff),
  ]);
  return (res[0]?.results ?? []) as { id: string; round_id: string }[];
}

// A night is idle when it was opened 4+ h ago and nothing happened since: no round, no item status
// change and no open/pause/86 action. Idle nights are closed and leftovers cancelled ("Bar closed").
export async function isIdle(env: Env, night: NightRow): Promise<boolean> {
  const cutoff = isoAgo(AUTO_CLOSE_IDLE_MS);
  if (night.opened_at > cutoff) return false;
  if (night.last_activity_at && night.last_activity_at > cutoff) return false;
  const busy = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM rounds WHERE night_id = ?1 AND created_at > ?2)
         OR EXISTS (SELECT 1 FROM items WHERE night_id = ?1 AND status_at > ?2) AS busy`,
  ).bind(night.id, cutoff).first<{ busy: number }>();
  return !busy?.busy;
}

export async function pruneOld(env: Env) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pin_failures WHERE at < ?').bind(Date.now() - PIN_LOCK_WINDOW_MS),
    env.DB.prepare('DELETE FROM pin_ip_failures WHERE at < ?').bind(Date.now() - PIN_IP_WINDOW_MS),
    env.DB.prepare('DELETE FROM kiosks WHERE expires_at <= ?').bind(Date.now()),
  ]);
  await expireIdempotencyKeys(env);
}
