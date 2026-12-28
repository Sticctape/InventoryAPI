// The creator's shared pool for new guests.
//
// The creator service gives each requester a daily allowance, and a guest's requester is their tab. Tabs are
// free to start, so a new tab used to be a new allowance: one person could keep the creator's queue full and
// fill the owner's review board. A limit per address would not do: at a party every guest shares the house's
// one address, so one person could use up everybody's.
//
// What a guest cannot make up is the bar serving them (src/served.ts). So:
//   - a guest on a tab the bar has served keeps their own allowance, as before, and nothing other guests do
//     can use it up;
//   - guests on tabs the bar has not served yet share one pool. In any 10 minutes it holds 8 creations (a
//     find counts as half of one), so it cannot fill the creator's queue, which runs one job at a time. In
//     any 24 hours it holds 40 creations and 120 finds, counting only tabs that are still not served: once
//     the bar serves a guest, or bans the tab, the places it used are free again.
// Friends, staff and the owner are never pooled.
//
// Taking a place is one INSERT ... SELECT ... WHERE, so requests arriving together cannot take more than the
// pool holds. A request the creator refuses gives its place back. One that got no answer keeps it for the 10 minutes,
// because the creator may be working on it, but does not count toward the day: an outage must not use that up.
import type { Env } from './env';
import { servedSql } from './served';

export type CreatorKind = 'create' | 'find';

export const GUEST_POOL = {
  windowMs: 10 * 60_000, budget: 16, cost: { create: 2, find: 1 } satisfies Record<CreatorKind, number>,
  dayMs: 24 * 3600_000, dayMax: { create: 40, find: 120 } satisfies Record<CreatorKind, number>,
};

export const guestPoolOn = (env: Env) => (env.CREATOR_GUEST_POOL ?? '').trim().toLowerCase() !== 'off';

const DAY_COUNT = (kind: string, since: string) =>
  `(SELECT COUNT(*) FROM creator_uses u JOIN tabs t ON t.id = u.tab_id
     WHERE u.kind = ${kind} AND u.at > ${since} AND u.answered = 1 AND t.banned = 0 AND NOT ${servedSql('u.tab_id')})`;

export type PoolResult = { ok: true; use: number } | { ok: false; full: 'now' | 'day' };

/** Takes a place in the pool. `use` names it for giveBack() and noAnswer(). */
export async function takeFromPool(env: Env, tabId: string, kind: CreatorKind): Promise<PoolResult> {
  const P = GUEST_POOL;
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `INSERT INTO creator_uses (tab_id, kind, at)
     SELECT ?1, ?2, ?3
     WHERE (SELECT COALESCE(SUM(CASE kind WHEN 'find' THEN ?4 ELSE ?5 END), 0) FROM creator_uses WHERE at > ?6) + ?7 <= ?8
       AND ${DAY_COUNT('?2', '?9')} < ?10
     RETURNING id`,
  ).bind(tabId, kind, now, P.cost.find, P.cost.create, now - P.windowMs, P.cost[kind], P.budget,
    now - P.dayMs, P.dayMax[kind]).all<{ id: number }>();
  const use = results[0]?.id;
  if (use !== undefined) return { ok: true, use };
  const day = await env.DB.prepare(`SELECT ${DAY_COUNT('?1', '?2')} AS n`).bind(kind, now - P.dayMs).first<{ n: number }>();
  return { ok: false, full: (day?.n ?? 0) >= P.dayMax[kind] ? 'day' : 'now' };
}

export async function giveBack(env: Env, use: number): Promise<void> {
  await env.DB.prepare('DELETE FROM creator_uses WHERE id = ?').bind(use).run();
}

/** The creator did not answer in time: the place stays taken for the 10 minutes only. */
export async function noAnswer(env: Env, use: number): Promise<void> {
  await env.DB.prepare('UPDATE creator_uses SET answered = 0 WHERE id = ?').bind(use).run();
}

/** Cron: forget places older than the day window. */
export async function pruneCreatorPool(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM creator_uses WHERE at < ?').bind(Date.now() - GUEST_POOL.dayMs).run();
}
