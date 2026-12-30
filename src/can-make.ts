// What the bar can make right now, on tonight's menu or not. Bar Assistant knows which drinks its shelf covers, and our own
// bottle count (src/bottles.ts) knows when a bottle is finished that Bar Assistant still has in stock.
import type { Context } from 'hono';
import { patient } from './ba';
import { isGeneral, kindOf } from './bottle-kind';
import type { AppEnv, Env } from './env';
import { defer } from './http';
import { buildShelf, finished, usedUp, type Shelved } from './options';
import { changesSince } from './stock-changes';
import { cocktailPages, ingredientPages } from './unlocks';

/* eslint-disable @typescript-eslint/no-explicit-any */

const KEY = 'can-make';
const FRESH_MS = 5 * 60_000;
const QUIET_MS = 15 * 60_000; // nobody asked for this long, so the copy may be from another day: worth a short wait
export const CAN_MAKE_TIMING = { waitMs: 2500 };
const KEEP_S = 7 * 24 * 3600;
const ASK_AGAIN_MS = 30_000; // so a full house asks once while there is a copy, also when Bar Assistant is down
let askAgainAt = 0;          // per Worker instance, like hangingUntil in ba.ts
export const forgetAsked = () => { askAgainAt = 0; }; // for tests

/**
 * A drink Bar Assistant says we can make. `lines` has every ingredient it can't go without, and each of those the ways the shelf
 * covers it: any one way will do, and a way takes all of its ingredients (more than one when we make it ourselves).
 */
export interface Drink { id: string; slug: string; name: string; lines: number[][][] }

/** Every broader ingredient above this one. */
const above = (i: any) => (String(i.materialized_path ?? '').match(/\d+/g) ?? []).map(Number).filter(id => id !== Number(i.id));

/** Something in stock that has more specific ones below it: "Gin" with "Tanqueray". The narrowest come first. */
interface Category { id: number; below: number[]; inStock: number[] }

function categoriesOf(ingredients: any[]): Category[] {
  // Only what a recipe calls for: "Gin" goes with the last gin. Green Chartreuse is a bottle of its own, whatever stands under it.
  const names = new Map<number, string>(ingredients.map(i => [Number(i.id), String(i.name)]));
  const general = new Set(ingredients.filter(i => isGeneral(String(i.name)) && kindOf(String(i.name), above(i).map(a => names.get(a) ?? ''), Number(i.strength) || 0)).map(i => Number(i.id)));
  const inStock = new Set<number>(ingredients.filter(i => i.in_bar_shelf).map(i => Number(i.id)));
  const below = new Map<number, number[]>([...inStock].filter(id => general.has(id)).map(id => [id, []]));
  for (const i of ingredients) for (const up of above(i)) below.get(up)?.push(Number(i.id));
  return [...below].filter(([, ids]) => ids.length).map(([id, ids]) => ({ id, below: ids, inStock: ids.filter(b => inStock.has(b)) }))
    .sort((a, b) => a.below.length - b.below.length);
}

/** Bar Assistant's own rules, see unlock-engine.ts. */
export function coveredDrinks(cocktails: any[], ingredients: any[]): Drink[] {
  const stock = new Set<number>(ingredients.filter(i => i.in_bar_shelf).map(i => Number(i.id)));
  const parts = new Map<number, number[]>();
  const below = new Map<number, number[]>(); // ingredient -> everything more specific
  for (const i of ingredients) {
    const id = Number(i.id);
    parts.set(id, (i.ingredient_parts ?? []).map((p: any) => Number(p?.ingredient?.id ?? p?.id)).filter((n: number) => n > 0));
    for (const up of above(i)) below.set(up, [...(below.get(up) ?? []), id]);
  }
  const waysFor = (id: number) => {
    const made = parts.get(id) ?? [];
    return [...(stock.has(id) ? [[id]] : []), ...(made.length && made.every(p => stock.has(p)) ? [made] : [])];
  };
  return cocktails.filter(c => c.in_bar_shelf).map(c => ({
    id: String(c.id), slug: String(c.slug), name: String(c.name ?? ''),
    lines: (c.ingredients ?? []).filter((i: any) => !i.optional && i.ingredient?.id).map((i: any) => {
      const id = Number(i.ingredient.id);
      return [id, ...(i.is_specified ? [] : below.get(id) ?? [])].flatMap(waysFor);
      // No way at all: it is covered by a substitute, which the list of cocktails doesn't name. Bar Assistant's word is all there is.
    }).filter((ways: number[][]) => ways.length),
  }));
}

interface Saved {
  at: number;
  drinks: Drink[];
  categories: Category[];
  shelf: Shelved[];
}

/** One we can't read is no copy at all. */
async function saved(env: Env): Promise<Saved | null> {
  try {
    const raw = await env.CACHE.get(KEY);
    return raw ? JSON.parse(raw) as Saved : null;
  } catch (err) {
    console.error('Reading the saved list of what we can make failed', err);
    return null;
  }
}

async function read(env: Env): Promise<Saved> {
  const at = Date.now(); // a change made while this reads must count as newer
  // Straight from Bar Assistant or not at all, because an older page would replace a newer list. One time limit for all pages.
  const opts = { edge: false, copy: false, signal: patient() } as const;
  const [cocktails, ingredients] = await Promise.all([cocktailPages(env, opts), ingredientPages(env, opts)]);
  // An empty library is a fault, not news: keep the last copy.
  if (!cocktails.length || !ingredients.length) throw new Error('Bar Assistant sent an empty library');
  const list = { at, drinks: coveredDrinks(cocktails, ingredients), categories: categoriesOf(ingredients), shelf: buildShelf(ingredients) };
  await env.CACHE.put(KEY, JSON.stringify(list), { expirationTtl: KEEP_S }).catch(err => console.error('Saving what we can make failed', err));
  return list;
}

/** On a busy night nobody waits: a copy that got old is replaced after the answer, for the next one who asks. Only the first after a quiet time waits. */
async function covered(c: Context<AppEnv>): Promise<Saved> {
  const copy = await saved(c.env);
  if (!copy) return read(c.env);
  const age = Date.now() - copy.at;
  // What was marked in on the site makes drinks possible that this copy doesn't know: worth a short wait too. What was marked out is
  // taken off below, all but the drinks that a substitute had covered: worth a new list, not a wait.
  const marked = [...(await changesSince(c.env, copy.at)).values()];
  const more = marked.some(Boolean);
  if ((age < FRESH_MS && !marked.length) || Date.now() < askAgainAt) return copy;
  askAgainAt = Date.now() + ASK_AGAIN_MS;
  const reading = read(c.env);
  defer(c, reading);
  if (age < QUIET_MS && !more) return copy;
  const tooSlow = new Promise<null>(done => { setTimeout(done, CAN_MAKE_TIMING.waitMs, null); });
  return await Promise.race([reading.catch(() => null), tooSlow]) ?? copy;
}

/** Every drink we can make, by slug. Never throws: null when nobody can say. */
export async function canMake(c: Context<AppEnv>): Promise<Map<string, Drink> | null> {
  try {
    const [list, counted] = await Promise.all([covered(c), finished(c.env)]);
    const gone = usedUp(list.shelf, counted);
    // Marked on the site after that list was read.
    const marked = await changesSince(c.env, list.at);
    for (const [id, inStock] of marked) if (!inStock) gone.add(id);
    // A category goes with the last of its bottles, also once Bar Assistant has that one as out. Unless we count a bottle under its own name.
    for (const k of list.categories) {
      const bottles = [...k.inStock, ...k.below.filter(id => counted.has(id))];
      if (k.below.some(id => marked.get(id) && !gone.has(id))) continue; // a new one, which that list doesn't have
      if (!counted.has(k.id) && bottles.length && bottles.every(id => gone.has(id))) gone.add(k.id);
    }
    return new Map(list.drinks.filter(d => d.lines.every(ways => ways.some(w => !w.some(id => gone.has(id))))).map(d => [d.slug, d]));
  } catch (err) {
    console.error('Working out what we can make failed', err);
    return null;
  }
}
