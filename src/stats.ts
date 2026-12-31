// Owner stats per bar night and the CSV export.
import type { Env } from './env';

type NightSummary = { id: string; opened_at: string; closed_at: string | null; items_completed: number; tabs: number };
const NIGHT_SUMMARY = `SELECT b.id, b.opened_at, b.closed_at,
       (SELECT COUNT(*) FROM items i WHERE i.night_id = b.id AND i.status = 'completed') AS items_completed,
       (SELECT COUNT(DISTINCT r.tab_id) FROM rounds r WHERE r.night_id = b.id) AS tabs
     FROM bar_sessions b`;

export const NIGHTS_LISTED = 200;

export async function nightsList(env: Env) {
  // Nights closed as 'duplicate' (merged by migration 0004) are empty copies: leave them out.
  return (await env.DB.prepare(`${NIGHT_SUMMARY} WHERE b.closed_reason IS NOT 'duplicate' ORDER BY b.opened_at DESC LIMIT ${NIGHTS_LISTED}`).all<NightSummary>()).results;
}

const MADE = `COALESCE(NULLIF(i.made_name, ''), CASE WHEN i.type = 'custom' THEN 'Custom request' ELSE i.cocktail_name END)`;
const SERVED = `i.status NOT IN ('declined','cancelled')`;

export async function nightStats(env: Env, id: string) {
  // Same shape as a GET /stats/nights entry (the stats screen shows its tab count).
  const night = await env.DB.prepare(`${NIGHT_SUMMARY} WHERE b.id = ?`).bind(id).first<NightSummary>();
  if (!night) return null;
  const totals = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM rounds WHERE night_id = ?1) AS rounds,
       COUNT(*) AS items,
       COALESCE(SUM(status = 'completed'), 0) AS completed,
       COALESCE(SUM(status = 'declined'), 0) AS declined,
       COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
       COALESCE(SUM(type = 'custom'), 0) AS customs,
       AVG(CASE WHEN ready_at IS NOT NULL THEN (julianday(ready_at) - julianday(created_at)) * 86400 END) AS avg_make
     FROM items WHERE night_id = ?1`,
  ).bind(id).first<{ rounds: number; items: number; completed: number; declined: number; cancelled: number; customs: number; avg_make: number | null }>();
  const topDrinks = (await env.DB.prepare(
    `SELECT ${MADE} AS name, COUNT(*) AS count FROM items i WHERE i.night_id = ? AND ${SERVED}
     GROUP BY name ORDER BY count DESC, name LIMIT 10`,
  ).bind(id).all<{ name: string; count: number }>()).results;
  const topTabs = (await env.DB.prepare(
    `SELECT t.name, t.code, COUNT(*) AS count FROM items i JOIN tabs t ON t.id = i.tab_id
     WHERE i.night_id = ? AND ${SERVED} GROUP BY t.id ORDER BY count DESC, t.name LIMIT 10`,
  ).bind(id).all<{ name: string; code: string; count: number }>()).results;
  // Hour buckets as ISO strings of the hour's start (UTC), so the client can show them in local time.
  const byHour = (await env.DB.prepare(
    `SELECT substr(created_at, 1, 13) || ':00:00Z' AS hour, COUNT(*) AS count FROM items WHERE night_id = ?
     GROUP BY hour ORDER BY hour`,
  ).bind(id).all<{ hour: string; count: number }>()).results;
  const t = totals!;
  return {
    night,
    totals: { rounds: t.rounds, items: t.items, completed: t.completed, declined: t.declined, cancelled: t.cancelled, customs: t.customs },
    avg_make_seconds: t.avg_make == null ? null : Math.round(t.avg_make),
    top_drinks: topDrinks,
    top_tabs: topTabs,
    by_hour: byHour,
  };
}

export const CSV_COLUMNS = [
  'night_id', 'round_id', 'item_id', 'created_at', 'tab_name', 'tab_code', 'type', 'drink', 'for_name',
  'status', 'status_reason', 'ready_seconds', 'rating',
] as const;

// RFC 4180 quoting, plus a guard against formula injection: text cells that a spreadsheet would
// evaluate (= + - @, tab, CR) get a leading single quote. Numbers are written as they are.
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(',');
}

// Accepts YYYY-MM-DD (UTC) or a full ISO time such as the site's local midnight
// (2026-12-20T05:00:00.000Z or 2026-12-20T00:00:00-05:00); `to` as a bare date includes that whole day.
// An unencoded "+hh:mm" offset arrives as " hh:mm" (a '+' in a query string is a space) and is restored.
export function parseBound(v: string | undefined, end: boolean): string | null {
  if (!v) return null;
  v = v.trim().replace(/ (\d{2}:?\d{2})$/, '+$1');
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return end ? `${v}T23:59:59.999Z` : `${v}T00:00:00.000Z`;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// `night` (a bar night id) takes precedence over from/to.
export async function exportCsv(env: Env, from: string | null, to: string | null, night: string | null = null): Promise<string> {
  const rows = (await env.DB.prepare(
    `SELECT i.night_id, i.round_id, i.id AS item_id, i.created_at, t.name AS tab_name, t.code AS tab_code, i.type,
       ${MADE} AS drink, i.for_name, i.status, i.status_reason,
       CASE WHEN i.ready_at IS NOT NULL THEN CAST(ROUND((julianday(i.ready_at) - julianday(i.created_at)) * 86400) AS INTEGER) END AS ready_seconds,
       i.rating
     FROM items i LEFT JOIN tabs t ON t.id = i.tab_id
     WHERE (?1 IS NULL OR i.created_at >= ?1) AND (?2 IS NULL OR i.created_at <= ?2) AND (?3 IS NULL OR i.night_id = ?3)
     ORDER BY i.created_at, i.position LIMIT 50000`,
  ).bind(night ? null : from, night ? null : to, night).all<Record<string, unknown>>()).results;
  return [csvRow([...CSV_COLUMNS]), ...rows.map(r => csvRow(CSV_COLUMNS.map(c => r[c])))].join('\r\n') + '\r\n';
}
