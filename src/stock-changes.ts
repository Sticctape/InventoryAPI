// What was marked in or out on the site lately (D1 table `stock_changes`, migration 0019). Every saved copy of Bar Assistant's
// stock is minutes old, so whoever reads one lays this on top.
import type { Env } from './env';

/** Ingredient -> in stock or not, for changes made since `at` (ms). `at` is when the copy began to be read. */
export async function changesSince(env: Env, at: number): Promise<Map<number, boolean>> {
  const r = await env.DB.prepare('SELECT ingredient_id AS id, in_stock FROM stock_changes WHERE at >= ?').bind(new Date(at).toISOString())
    .all<{ id: number; in_stock: number }>();
  return new Map(r.results.map(x => [x.id, Boolean(x.in_stock)]));
}
