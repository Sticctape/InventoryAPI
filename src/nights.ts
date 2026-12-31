// Bar nights: ordering is only possible while one is open. Also the shared random id, and deleting nights that are over.
import type { Env, Role } from './env';

export function newId(bytes = 5): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export async function openBarSession(env: Env) {
  return env.DB.prepare('SELECT id, opened_at FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC LIMIT 1')
    .first<{ id: string; opened_at: string }>();
}

// Idempotent: returns the open night, creating one if needed. The one_open_night index (migration
// 0004) refuses a second open night, so when two "Open bar" taps race, the loser gets the winner's night.
export async function openBar(env: Env, by: Role) {
  const existing = await openBarSession(env);
  if (existing) return existing;
  const id = newId(8);
  try {
    // The Worker's clock, not the database's: tonight's pours are told by it (runningLow in src/stock.ts).
    await env.DB.prepare('INSERT INTO bar_sessions (id, opened_at, opened_by) VALUES (?, ?, ?)').bind(id, new Date().toISOString(), by).run();
  } catch (err) {
    if (!/UNIQUE/i.test(String(err))) throw err;
  }
  return openBarSession(env);
}

/**
 * Deletes closed nights with everything that was ordered in them, all or nothing. A night never opens again once it is
 * closed, and every statement leaves out one that is open, so an evening in progress can't lose its drinks.
 * Stays as it is: the guests' tabs, and what the drinks already took from the bottles (stock_moves), because that was poured.
 * A tab whose only drinks were on those nights is no longer "served" (src/served.ts), until the bar serves it again.
 * One statement per table however many nights, because D1 allows a free Worker 50 per request.
 */
export async function deleteNights(env: Env, ids: string[]): Promise<string[]> {
  const nights = 'SELECT b.id FROM json_each(?1) j JOIN bar_sessions b ON b.id = j.value WHERE b.closed_at IS NOT NULL';
  const items = `SELECT id FROM items WHERE night_id IN (${nights})`;
  const res = await env.DB.batch([
    `DELETE FROM item_messages WHERE item_id IN (${items})`,
    `DELETE FROM item_events WHERE item_id IN (${items})`,
    `DELETE FROM items WHERE night_id IN (${nights})`,
    `DELETE FROM rounds WHERE night_id IN (${nights})`,
    `DELETE FROM eighty_six WHERE night_id IN (${nights})`,
    // Orders from before tabs (migration 0001). Nothing reads them any more, but a night they point to can't be deleted.
    `DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE bar_session_id IN (${nights}))`,
    `DELETE FROM orders WHERE bar_session_id IN (${nights})`,
    `DELETE FROM bar_sessions WHERE id IN (${nights}) RETURNING id`,
  ].map(sql => env.DB.prepare(sql).bind(JSON.stringify(ids))));
  return (res[res.length - 1]!.results as { id: string }[]).map(r => r.id);
}
