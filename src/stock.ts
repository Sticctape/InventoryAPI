// Stock that counts itself down: a drink marked Ready takes its recipe's amounts from the bottles it pours from, and
// taking Ready back returns them. This always runs after the status change was saved and answered, so a slow homelab
// or a wrong level can never hold up an order.
//
// syncStock() compares what a drink should have taken with what is on record (items.poured) and writes the difference
// in one transaction, guarded by the item's version and by items.poured itself. Double taps, retries, two bartenders
// and the cron catching up therefore all end with exactly one pour per drink.
import { BarAssistantError, baGet } from './ba';
import type { BottleRow } from './bottles';
import type { Env } from './env';
import { type DrinkOptions, parseStored } from './item-options';
import type { ItemRow } from './pos';
import { emit } from './pos-notify';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const LAST_POUR_ML = 60;                 // one 2 oz pour
export const CATCH_UP_MS = 24 * 3600_000;       // drinks the cron still counts, e.g. after the homelab was down
const CATCH_UP_PER_RUN = 3;                     // keeps the cron inside a free Worker's query limit
const ML_PER_OZ = 30;                           // as Bar Assistant and the site's batch calculator convert

const UNIT_ML: Record<string, number> = {
  ml: 1, cl: 10, dl: 100, l: 1000, liter: 1000, litre: 1000, oz: ML_PER_OZ, ounce: ML_PER_OZ, 'fl oz': ML_PER_OZ,
  tsp: 5, teaspoon: 5, barspoon: 5, 'bar spoon': 5, bsp: 5, tbsp: 15, tablespoon: 15, cup: 240, shot: 45, jigger: 45,
};

/** Whole milliliters, or 0 for what isn't worth counting: dashes, drops, leaves, slices, "top up". */
export function pourMl(amount: unknown, units: unknown): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return 0;
  const u = String(units ?? '').trim().toLowerCase().replace(/\./g, '');
  return Math.round(amount * (UNIT_ML[u] ?? UNIT_ML[u.replace(/s$/, '')] ?? 0));
}

/** What a drink should have on record. undefined: leave it alone. */
export function wantedPour(item: Pick<ItemRow, 'status' | 'cocktail_slug' | 'made_slug' | 'made_name' | 'ready_at' | 'poured'>): string | null | undefined {
  // A name without a recipe means something else was made, and nobody knows what went into it.
  const recipe = item.made_slug ?? (item.made_name ? '' : item.cocktail_slug ?? '');
  // Declined or cancelled after Ready: the drink was still made, so its pours stay gone, or are counted now if that never happened.
  if (item.status === 'declined' || item.status === 'cancelled') return item.ready_at && item.poured === null ? recipe : undefined;
  if (item.status !== 'ready' && item.status !== 'completed') return null;
  return recipe;
}

// Drinks where wantedPour() differs from what is on record. Must say exactly the same as wantedPour(): a drink picked
// here that syncStock() then leaves alone is picked on every run, and a few of those keep all others from being counted.
// The "+" keeps SQLite on the index of recent drinks: by status it would read every drink ever served, every 5 minutes.
const UNCOUNTED = `((+status IN ('ready','completed')
    AND poured IS NOT COALESCE(made_slug, CASE WHEN made_name <> '' THEN '' END, cocktail_slug, ''))
  OR (+status IN ('declined','cancelled') AND ready_at <> '' AND poured IS NULL)
  OR (+status IN ('received','making','needs_reply') AND poured IS NOT NULL))`;

type Stocked = Pick<BottleRow, 'id' | 'ingredient_id' | 'size_ml' | 'level_ml' | 'spares'>;
const left = (b: Stocked) => (b.level_ml ?? 0) + b.spares * b.size_ml;

/**
 * Which bottles a Bar Assistant recipe pours from. For each line: a bottle of that very ingredient, else of a listed
 * substitute, else of something more specific that is in stock (a London dry for "gin"). Between bottles of one
 * ingredient it's the emptiest that still covers the pour, because that is the open one. Uncounted bottles are skipped.
 * A swapped base pours only from the bottle the guest picked, never from the one it replaced.
 */
export function planPours(recipe: any, bottles: Stocked[], swap: DrinkOptions['swap'] = null): { bottle_id: string; ml: number }[] {
  const pours = new Map<string, number>();
  for (const line of recipe?.ingredients ?? []) {
    if (line.optional) continue;
    const ml = pourMl(line.amount, line.units);
    const ways = swap && line.ingredient?.name === swap.from ? [{ id: swap.id, ml }] : [
      { id: line.ingredient?.id, ml },
      ...(line.substitutes ?? []).map((s: any) => ({ id: s?.ingredient?.id, ml: pourMl(s?.amount, s?.units) || ml })),
      ...(line.is_specified ? [] : line.variants_in_shelf ?? []).map((v: any) => ({ id: v?.id, ml })),
    ];
    for (const way of ways) {
      if (!way.ml) continue;
      const open = bottles
        .filter(b => b.level_ml !== null && b.ingredient_id === Number(way.id) && left(b) > 0)
        .sort((a, b) => Number(left(a) < way.ml) - Number(left(b) < way.ml) || left(a) - left(b) || a.id.localeCompare(b.id));
      if (!open[0]) continue;
      pours.set(open[0].id, (pours.get(open[0].id) ?? 0) + way.ml);
      break;
    }
  }
  return [...pours].map(([bottle_id, ml]) => ({ bottle_id, ml }));
}

async function recipePours(env: Env, slug: string, swap: DrinkOptions['swap']) {
  let recipe: any;
  try {
    // The detail route: only it has substitutes and variants. The slug was checked against our bar when it was ordered.
    const r = await baGet<any>(env, `/cocktails/${encodeURIComponent(slug)}`, { snapshot: true });
    recipe = r.data ?? r;
  } catch (err) {
    if (err instanceof BarAssistantError && err.status === 404) return []; // deleted since
    throw err; // homelab down and no copy: stays uncounted, so the cron tries again
  }
  const bottles = await env.DB.prepare('SELECT id, ingredient_id, size_ml, level_ml, spares FROM bottles WHERE level_ml IS NOT NULL AND ingredient_id IS NOT NULL').all<Stocked>();
  return planPours(recipe, bottles.results, swap);
}

/** Makes the bottles match one drink's current state. Safe to run any number of times. True when a bottle changed. */
export async function syncStock(env: Env, itemId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first<ItemRow>();
    if (!item) return false;
    const want = wantedPour(item);
    if (want === undefined || want === item.poured) return false;
    // Options belong to the drink that was ordered, not to another recipe the bartender made instead.
    const swap = want === item.cocktail_slug ? parseStored(item.options)?.swap ?? null : null;
    const pours = want ? await recipePours(env, want, swap) : [];
    const at = item.ready_at ?? item.status_at;

    const still = 'EXISTS (SELECT 1 FROM items WHERE id = ? AND version = ? AND poured IS ?)';
    const guard = [item.id, item.version, item.poured];
    const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args);
    const res = await env.DB.batch([
      // Give back what is on record. A bottle counted since then already showed what was in it, so that one is left alone.
      // More than a full bottle means the pour had opened a spare: close it again.
      run(`UPDATE bottles SET spares = spares + (level_ml + m.ml - 1) / size_ml, level_ml = level_ml + m.ml - (level_ml + m.ml - 1) / size_ml * size_ml
           FROM stock_moves m WHERE m.item_id = ? AND m.bottle_id = bottles.id AND level_ml IS NOT NULL AND counted_at <= m.at AND ${still}`, item.id, ...guard),
      run(`DELETE FROM stock_moves WHERE item_id = ? AND ${still}`, item.id, ...guard),
      ...pours.map(p => run(
        `INSERT INTO stock_moves (item_id, bottle_id, ml, at) SELECT ?, id, MIN(?, level_ml + spares * size_ml), ? FROM bottles
         WHERE id = ? AND level_ml + spares * size_ml > 0 AND counted_at <= ? AND ${still}`, item.id, p.ml, at, p.bottle_id, at, ...guard)),
      // Runs dry mid-pour: the next spare is opened.
      run(`UPDATE bottles SET spares = spares - (MAX(m.ml - level_ml, 0) + size_ml - 1) / size_ml, level_ml = level_ml + (MAX(m.ml - level_ml, 0) + size_ml - 1) / size_ml * size_ml - m.ml
           FROM stock_moves m WHERE m.item_id = ? AND m.bottle_id = bottles.id AND ${still}`, item.id, ...guard),
      run('UPDATE items SET poured = ? WHERE id = ? AND version = ? AND poured IS ?', want, ...guard),
    ]);
    if (res[res.length - 1]!.meta.changes === 1) return res.some((r, i) => i < res.length - 1 && r.meta.changes > 0);
    // Someone changed the drink meanwhile: look again.
  }
  return false;
}

/** After a drink changed: count it, then tell the queue screens what is running low. Never throws. */
export async function stockChanged(env: Env, itemId: string): Promise<void> {
  try {
    if (await syncStock(env, itemId)) await emit(env, 'stock.updated', { low: await runningLow(env) });
  } catch (err) {
    console.error('Counting stock failed', itemId, err);
  }
}

/** Drinks not counted yet, or for the wrong recipe: the homelab was down, the Worker was stopped early, or closing the bar completed them. */
export async function catchUpStock(env: Env): Promise<number> {
  const rows = (await env.DB.prepare(
    `SELECT id FROM items WHERE created_at > ? AND ${UNCOUNTED} ORDER BY status_at LIMIT ?`,
  ).bind(new Date(Date.now() - CATCH_UP_MS).toISOString(), CATCH_UP_PER_RUN).all<{ id: string }>()).results;
  for (const { id } of rows) await stockChanged(env, id);
  return rows.length;
}

export interface LowStock { name: string; empty: boolean }

/** Ingredients poured tonight with one pour or less left over all their bottles. Staff only: never in a guest's answer. */
export async function runningLow(env: Env): Promise<LowStock[]> {
  const r = await env.DB.prepare(
    `SELECT MAX(ingredient_name) AS name, SUM(level_ml + spares * size_ml) AS ml FROM bottles
     WHERE ingredient_id IN (SELECT b.ingredient_id FROM bottles b WHERE EXISTS (SELECT 1 FROM stock_moves m WHERE m.bottle_id = b.id
       AND m.at >= (SELECT MIN(opened_at) FROM bar_sessions WHERE closed_at IS NULL)))
     GROUP BY ingredient_id HAVING COUNT(level_ml) = COUNT(*) AND ml <= ? ORDER BY name`,
  ).bind(LAST_POUR_ML).all<{ name: string | null; ml: number }>();
  return r.results.filter(x => x.name).map(x => ({ name: x.name!, empty: x.ml === 0 }));
}

/** Pours per bottle since a person last counted it. */
export async function poursSinceCount(env: Env): Promise<Map<string, number>> {
  const r = await env.DB.prepare(
    'SELECT m.bottle_id AS id, COUNT(*) AS n FROM stock_moves m JOIN bottles b ON b.id = m.bottle_id WHERE b.counted_at <= m.at GROUP BY m.bottle_id',
  ).all<{ id: string; n: number }>();
  return new Map(r.results.map(x => [x.id, x.n]));
}
