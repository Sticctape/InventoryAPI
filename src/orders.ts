import type { Env, Role } from './env';

export const OPEN_STATUSES = ['Received', 'Making', 'Ready'] as const;
export const STAFF_STATUSES = ['Received', 'Making', 'Ready', 'Picked Up', 'Declined'] as const;
export const MAX_OPEN_PER_GUEST = 3;

export interface OrderRow {
  id: string;
  bar_session_id: string;
  session_hash: string;
  guest_name: string;
  cocktail_slug: string;
  cocktail_name: string;
  qty: number;
  notes: string;
  status: string;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
}

export function publicOrder(o: OrderRow) {
  const { session_hash: _h, bar_session_id: _b, ...rest } = o;
  return rest;
}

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
    await env.DB.prepare('INSERT INTO bar_sessions (id, opened_by) VALUES (?, ?)').bind(id, by).run();
  } catch (err) {
    if (!/UNIQUE/i.test(String(err))) throw err;
  }
  return openBarSession(env);
}

export async function getOrder(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<OrderRow>();
}

export async function countOpenForGuest(env: Env, sessionHash: string) {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM orders WHERE session_hash = ? AND status IN ('Received','Making','Ready')`,
  ).bind(sessionHash).first<{ n: number }>();
  return r?.n ?? 0;
}

export async function createOrder(env: Env, o: Omit<OrderRow, 'id' | 'status' | 'status_reason' | 'created_at' | 'updated_at'>, by: Role) {
  const id = newId();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO orders (id, bar_session_id, session_hash, guest_name, cocktail_slug, cocktail_name, qty, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Received')`,
    ).bind(id, o.bar_session_id, o.session_hash, o.guest_name, o.cocktail_slug, o.cocktail_name, o.qty, o.notes),
    env.DB.prepare('INSERT INTO order_events (order_id, from_status, to_status, by_role) VALUES (?, NULL, ?, ?)')
      .bind(id, 'Received', by),
  ]);
  return getOrder(env, id);
}

export async function setStatus(env: Env, order: OrderRow, status: string, by: Role, reason: string | null = null) {
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE orders SET status = ?, status_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
    ).bind(status, reason, order.id),
    env.DB.prepare('INSERT INTO order_events (order_id, from_status, to_status, by_role) VALUES (?, ?, ?, ?)')
      .bind(order.id, order.status, status, by),
  ]);
  return getOrder(env, order.id);
}

export async function ordersForGuest(env: Env, sessionHash: string) {
  const r = await env.DB.prepare('SELECT * FROM orders WHERE session_hash = ? ORDER BY created_at DESC LIMIT 20')
    .bind(sessionHash).all<OrderRow>();
  return r.results;
}

// The bar-side queue: open orders oldest first, plus the last 20 finished ones of this bar session.
export async function queue(env: Env, barSessionId: string) {
  const open = await env.DB.prepare(
    `SELECT * FROM orders WHERE bar_session_id = ? AND status IN ('Received','Making','Ready') ORDER BY created_at ASC`,
  ).bind(barSessionId).all<OrderRow>();
  const done = await env.DB.prepare(
    `SELECT * FROM orders WHERE bar_session_id = ? AND status NOT IN ('Received','Making','Ready') ORDER BY updated_at DESC LIMIT 20`,
  ).bind(barSessionId).all<OrderRow>();
  return { open: open.results, done: done.results };
}
