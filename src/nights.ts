// Bar nights: ordering is only possible while one is open. Also the shared random id.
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
