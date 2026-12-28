// Bar Assistant's ingredients and which are in stock, for linking bottles and for marking one in or out.
// Not baGet: its edge copy could bring back the old stock for two minutes after we changed it.
import { BA_TIMING, BarAssistantError, baHeaders } from './ba';
import type { Env } from './env';

export interface BaIngredient { id: number; name: string; in_stock: boolean }
export interface BaIngredients {
  list: BaIngredient[];
  checked: boolean; // false: Bar Assistant is down and this is the last copy, so in_stock can't be trusted
}

const KEY = 'bottles:ingredients';
const FRESH_MS = 60_000;
const KEEP_S = 7 * 24 * 3600;
const PAGE_SIZE = 100;
const MAX_PAGES = 15; // twice (all, in stock), so within the 50 subrequests of a free Worker

const base = (env: Env) => `${env.BA_URL.replace(/\/$/, '')}/api`;

async function readAll(env: Env, filter: string): Promise<{ id: number; name: string }[]> {
  const out: { id: number; name: string }[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    let r: Response;
    try {
      r = await fetch(`${base(env)}/ingredients?${filter}per_page=${PAGE_SIZE}&page=${page}`, {
        headers: baHeaders(env), redirect: 'manual', signal: AbortSignal.timeout(BA_TIMING.timeoutMs),
      });
    } catch {
      throw new BarAssistantError(502, 'Bar Assistant unreachable');
    }
    if (!r.ok) throw new BarAssistantError(502, `Bar Assistant answered ${r.status}`);
    const body = await r.json() as { data?: { id?: unknown; name?: unknown }[]; meta?: { last_page?: number } };
    for (const i of body.data ?? []) {
      if (Number.isInteger(Number(i.id)) && typeof i.name === 'string') out.push({ id: Number(i.id), name: i.name });
    }
    if (page >= Number(body.meta?.last_page ?? 1)) break;
  }
  return out;
}

const save = (env: Env, list: BaIngredient[]) =>
  env.CACHE.put(KEY, JSON.stringify({ at: Date.now(), list }), { expirationTtl: KEEP_S });

/** Null when Bar Assistant has never been reached. */
export async function baIngredients(env: Env): Promise<BaIngredients | null> {
  const raw = await env.CACHE.get(KEY);
  const copy = raw ? JSON.parse(raw) as { at: number; list: BaIngredient[] } : null;
  if (copy && Date.now() - copy.at < FRESH_MS) return { list: copy.list, checked: true };
  try {
    const [all, stocked] = await Promise.all([readAll(env, ''), readAll(env, 'filter[bar_shelf]=true&')]);
    const ids = new Set(stocked.map(i => i.id));
    const list = all.map(i => ({ ...i, in_stock: ids.has(i.id) }));
    // An empty library is a fault, not news: keep the last copy.
    if (!list.length) throw new BarAssistantError(502, 'No ingredients');
    await save(env, list);
    return { list, checked: true };
  } catch (err) {
    console.error('Reading ingredients failed', err);
    return copy ? { list: copy.list, checked: false } : null;
  }
}

export class ShelfWriteError extends Error {
  constructor(public code: 'not_configured' | 'ba_forbidden' | 'ba_unavailable', message: string) { super(message); }
}

/** Marks one ingredient in or out of the bar's stock. Only ever called because the owner tapped yes. */
export async function setInStock(env: Env, ingredientId: number, inStock: boolean): Promise<void> {
  if (!env.BA_SHELF_TOKEN) throw new ShelfWriteError('not_configured', "This site isn't allowed to change stock in Bar Assistant yet. Change it there.");
  let r: Response;
  try {
    r = await fetch(`${base(env)}/bars/${encodeURIComponent(env.BA_BAR)}/inventory/ingredients/batch-${inStock ? 'store' : 'delete'}`, {
      method: 'POST',
      headers: { ...baHeaders(env), Authorization: `Bearer ${env.BA_SHELF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ingredients: [ingredientId] }),
      redirect: 'manual',
    });
  } catch {
    throw new ShelfWriteError('ba_unavailable', "Can't reach Bar Assistant, so nothing was changed there.");
  }
  if (r.status === 401 || r.status === 403) throw new ShelfWriteError('ba_forbidden', 'Bar Assistant refused the change. Change it there.');
  if (!r.ok) throw new ShelfWriteError('ba_unavailable', `Bar Assistant answered ${r.status}, so nothing was changed there.`);

  const raw = await env.CACHE.get(KEY);
  if (raw) {
    const { list } = JSON.parse(raw) as { list: BaIngredient[] };
    await save(env, list.map(i => (i.id === ingredientId ? { ...i, in_stock: inStock } : i)));
  }
  await env.CACHE.delete('creator:shelf'); // the creator's in-stock list (src/creator.ts)
}
