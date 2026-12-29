// The bottles behind the bar: size, level, spares, photo (D1 table `bottles`, migration 0006).
// Bar Assistant decides which ingredients are in stock. A bottle only knows which ingredient it pours as,
// and the owner is offered to mark that in or out when the two disagree. Routes are in src/bottle-routes.ts.
import { type BaIngredient, type BaIngredients, baIngredients } from './ba-shelf';
import { suggestIngredient } from './bottle-match';
import { bottlePhotoPath, photoPass } from './bottle-photos';
import type { Env } from './env';
import { newId } from './nights';
import { poursSinceCount } from './stock';
import { cleanOptional, cleanText } from './text';

/* eslint-disable @typescript-eslint/no-explicit-any */

// In shelf order. The site has the labels (src/lib/bottles.ts there).
export const KINDS = [
  'bourbon', 'rye', 'scotch', 'whiskey', 'gin', 'vodka', 'rum', 'tequila', 'mezcal', 'brandy',
  'liqueur', 'amaro', 'fortified', 'bitters', 'other',
] as const;
export const BRAND_MAX = 60;
export const NAME_MAX = 80;
export const STYLE_MAX = 40;
export const NOTES_MAX = 1000;
export const MAX_SIZE_ML = 20_000;
export const MAX_SPARES = 99;
export const MAX_TARGET = 24;
export const MAX_BOTTLES = 1000;

export interface BottleRow {
  id: string;
  brand: string;
  name: string;
  kind: string;
  style: string | null;
  abv: number | null;
  size_ml: number;
  level_ml: number | null;
  spares: number;
  counted_at: string | null;
  listed: number;
  ingredient_id: number | null;
  ingredient_name: string | null;
  photo: string | null;
  price_cents: number | null;
  bought_on: string | null;
  upc: string | null;
  notes: string | null;
  legacy_id: string | null;
  target: number | null;
  version: number;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export const byShelf = (a: { kind: string; brand: string; name: string }, b: { kind: string; brand: string; name: string }) =>
  KINDS.indexOf(a.kind as never) - KINDS.indexOf(b.kind as never)
  || a.brand.localeCompare(b.brand, 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });

// Everything a guest may know about a bottle. No price, level, spares, notes, or Bar Assistant ids.
// `pass` is photoPass() of src/bottle-photos.ts.
export const guestBottle = (b: BottleRow, pass: string) => ({
  brand: b.brand, name: b.name, kind: b.kind, style: b.style, abv: b.abv,
  photo: b.photo ? bottlePhotoPath(b.id, b.photo, pass) : null,
});

/** The /shelf/ page. A finished bottle is not on the shelf; one nobody has counted yet is. */
export async function guestShelf(env: Env) {
  const pass = await photoPass(env);
  const r = await env.DB.prepare('SELECT * FROM bottles WHERE listed = 1 AND (level_ml IS NULL OR level_ml > 0 OR spares > 0)').all<BottleRow>();
  return r.results.sort(byShelf).map(b => guestBottle(b, pass));
}

/** "Campari" by "Campari" is one Campari. */
export const bottleTitle = (b: Pick<BottleRow, 'brand' | 'name'>) =>
  (b.name.toLowerCase().includes(b.brand.toLowerCase()) ? b.name : `${b.brand} ${b.name}`);

/** Bottles on hand. The open one counts until it is down to a quarter; one nobody has counted is taken to be there. */
export const onHand = (b: Pick<BottleRow, 'size_ml' | 'level_ml' | 'spares'>) =>
  b.spares + (b.level_ml === null || b.level_ml > Math.ceil(b.size_ml / 4) ? 1 : 0);

/** How many to buy to be back at the target. */
export const shortBy = (b: Pick<BottleRow, 'size_ml' | 'level_ml' | 'spares' | 'target'>) => Math.max(0, (b.target ?? 0) - onHand(b));

const finished = (b: Pick<BottleRow, 'level_ml' | 'spares'>) => b.level_ml === 0 && b.spares === 0;

// `offer` is the change to Bar Assistant's stock worth asking the owner about: 'out' when this was the last
// bottle of an ingredient it still lists, 'in' when there is a bottle of one it lists as out. A bottle that was
// never counted says nothing about "in", but it does keep its ingredient from being called finished.
function ownerBottle(b: BottleRow, all: BottleRow[], ba: BaIngredients | null, pours: Map<string, number>, pass: string) {
  const link: BaIngredient | null = (b.ingredient_id !== null && ba?.list.find(i => i.id === b.ingredient_id)) || null;
  let offer: 'in' | 'out' | null = null;
  if (link && ba?.checked) {
    if (!link.in_stock && !finished(b) && (b.level_ml !== null || b.spares > 0)) offer = 'in';
    if (link.in_stock && finished(b) && all.every(o => o.ingredient_id !== b.ingredient_id || finished(o))) offer = 'out';
  }
  const guess = b.ingredient_id === null && ba ? suggestIngredient(b, ba.list) : null;
  return {
    id: b.id, ...guestBottle(b, pass),
    size_ml: b.size_ml, level_ml: b.level_ml, spares: b.spares, counted_at: b.counted_at, listed: !!b.listed,
    pours: pours.get(b.id) ?? 0, // since counted_at; above 0 the level is the countdown's estimate
    ingredient: b.ingredient_id === null ? null : {
      id: b.ingredient_id, name: link?.name ?? b.ingredient_name ?? '',
      in_stock: link && ba?.checked ? link.in_stock : null,
      missing: !!ba?.checked && !link, // deleted in Bar Assistant
    },
    suggestion: guess && { id: guess.id, name: guess.name },
    offer, target: b.target,
    price_cents: b.price_cents, bought_on: b.bought_on, upc: b.upc, notes: b.notes,
    legacy_id: b.legacy_id, version: b.version, updated_at: b.updated_at,
  };
}

export const allBottles = async (env: Env) => (await env.DB.prepare('SELECT * FROM bottles').all<BottleRow>()).results;

export async function ownerShelf(env: Env) {
  const [all, ba, pours, pass] = await Promise.all([allBottles(env), baIngredients(env), poursSinceCount(env), photoPass(env)]);
  return {
    bottles: [...all].sort(byShelf).map(b => ownerBottle(b, all, ba, pours, pass)),
    stock_checked: !!ba?.checked,
    can_mark: !!env.BA_SHELF_TOKEN, // else the page links to Bar Assistant instead
    ba_url: env.BA_UI_URL ?? null,
  };
}

export async function ownerView(env: Env, id: string) {
  const [all, ba, pours, pass] = await Promise.all([allBottles(env), baIngredients(env), poursSinceCount(env), photoPass(env)]);
  const b = all.find(x => x.id === id);
  return b ? ownerBottle(b, all, ba, pours, pass) : null;
}

export const getBottle = (env: Env, id: string) =>
  env.DB.prepare('SELECT * FROM bottles WHERE id = ?').bind(id).first<BottleRow>();

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface BottleInput {
  brand?: string;
  name?: string;
  kind?: string;
  style?: string | null;
  abv?: number | null;
  size_ml?: number;
  spares?: number;
  target?: number | null;
  listed?: boolean;
  ingredient_id?: number | null;
  price_cents?: number | null;
  bought_on?: string | null;
  upc?: string | null;
  notes?: string | null;
}

function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}
const isWhole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

// Only the fields present in the body. Returns a message when something is invalid.
export function parseBottleInput(body: any): BottleInput | string {
  if (!body) return 'Invalid JSON';
  const out: BottleInput = {};
  if (body.brand !== undefined && !(out.brand = cleanText(body.brand, BRAND_MAX))) return 'Give the bottle a brand';
  if (body.name !== undefined && !(out.name = cleanText(body.name, NAME_MAX))) return 'Give the bottle a name';
  if (body.kind !== undefined) {
    if (!KINDS.includes(body.kind)) return 'Pick a kind from the list';
    out.kind = body.kind;
  }
  if (body.style !== undefined) out.style = cleanOptional(body.style, STYLE_MAX);
  if (body.notes !== undefined) out.notes = cleanOptional(body.notes, NOTES_MAX);
  if (body.abv !== undefined) {
    if (body.abv !== null && !(typeof body.abv === 'number' && body.abv >= 0 && body.abv <= 100)) return 'ABV is a number from 0 to 100';
    out.abv = body.abv;
  }
  if (body.size_ml !== undefined) {
    if (!isWhole(body.size_ml, 1, MAX_SIZE_ML)) return `Size is in whole milliliters, up to ${MAX_SIZE_ML}`;
    out.size_ml = body.size_ml;
  }
  if (body.spares !== undefined) {
    if (!isWhole(body.spares, 0, MAX_SPARES)) return `Spares is a whole number up to ${MAX_SPARES}`;
    out.spares = body.spares;
  }
  if (body.target !== undefined) {
    if (body.target !== null && !isWhole(body.target, 0, MAX_TARGET)) return `Keep on hand is a whole number up to ${MAX_TARGET}`;
    out.target = body.target;
  }
  if (body.listed !== undefined) {
    if (typeof body.listed !== 'boolean') return 'listed must be true or false';
    out.listed = body.listed;
  }
  if (body.ingredient_id !== undefined) {
    if (body.ingredient_id !== null && !isWhole(body.ingredient_id, 1, 2 ** 31)) return 'Unknown ingredient';
    out.ingredient_id = body.ingredient_id;
  }
  if (body.price_cents !== undefined) {
    if (body.price_cents !== null && !isWhole(body.price_cents, 0, 10_000_000)) return 'Price is not valid';
    out.price_cents = body.price_cents;
  }
  if (body.bought_on !== undefined) {
    if (body.bought_on !== null && !isDate(body.bought_on)) return 'Dates must be YYYY-MM-DD';
    out.bought_on = body.bought_on;
  }
  if (body.upc !== undefined) {
    if (body.upc !== null && !(typeof body.upc === 'string' && /^\d{6,14}$/.test(body.upc))) return 'A barcode is 6 to 14 digits';
    out.upc = body.upc;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type LinkError = 'unknown_ingredient' | 'library_unavailable';

/** Name of the ingredient to link. The last copy is good enough when Bar Assistant is down. */
export async function ingredientName(env: Env, id: number): Promise<{ name: string } | { error: LinkError }> {
  const ba = await baIngredients(env);
  if (!ba) return { error: 'library_unavailable' };
  const hit = ba.list.find(i => i.id === id);
  return hit ? { name: hit.name } : { error: ba.checked ? 'unknown_ingredient' : 'library_unavailable' };
}

export type NewBottle = BottleInput & { brand: string; name: string; kind: string; size_ml: number };

/** `level`: quarters, or null for "not counted yet". Null when the shelf is full. */
export async function createBottle(env: Env, input: NewBottle, ingredient: string | null, level: number | null, legacyId: string | null) {
  const id = newId();
  const at = new Date().toISOString();
  const r = await env.DB.prepare(
    `INSERT INTO bottles (id, brand, name, kind, style, abv, size_ml, level_ml, spares, counted_at, listed, ingredient_id, ingredient_name,
       price_cents, bought_on, upc, notes, legacy_id, target, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM bottles) < ?`,
  ).bind(id, input.brand, input.name, input.kind, input.style ?? null, input.abv ?? null, input.size_ml,
    level === null ? null : Math.round(input.size_ml * level / 4), input.spares ?? 0, level === null ? null : at, input.listed === false ? 0 : 1,
    input.ingredient_id ?? null, ingredient, input.price_cents ?? null, input.bought_on ?? null, input.upc ?? null, input.notes ?? null,
    legacyId, input.target ?? null, at, at, MAX_BOTTLES).run();
  return (r.meta?.changes ?? 0) === 1 ? id : null;
}

/** False when `version` is not the current one. `ingredient` is the new link's name when the link changes. */
export async function updateBottle(env: Env, id: string, version: number, input: BottleInput, ingredient: string | null): Promise<boolean> {
  const sets: string[] = [];
  const args: unknown[] = [];
  for (const [k, v] of Object.entries(input)) {
    // Keys come from parseBottleInput, never from the request.
    sets.push(`${k} = ?`);
    args.push(typeof v === 'boolean' ? Number(v) : v);
  }
  if (input.ingredient_id !== undefined) { sets.push('ingredient_name = ?'); args.push(ingredient); }
  const at = new Date().toISOString();
  const first = [];
  if (input.size_ml !== undefined) {
    // Correcting the size keeps the bottle as full as it looked. The pours taken from it shrink or grow along, or an undo
    // would put back more than fits and make a spare that never existed. One that comes to less than 1 ml is dropped for the same reason.
    // These read the old size, so they go first.
    sets.push('level_ml = CAST(ROUND(level_ml * 1.0 * ? / size_ml) AS INTEGER)');
    args.push(input.size_ml);
    first.push(
      env.DB.prepare('DELETE FROM stock_moves WHERE bottle_id = ? AND ml * 1.0 * ? < (SELECT size_ml FROM bottles WHERE id = ? AND version = ?)')
        .bind(id, input.size_ml, id, version),
      env.DB.prepare(
        `UPDATE stock_moves SET ml = CAST(ml * 1.0 * ? / b.size_ml AS INTEGER) FROM bottles b
         WHERE b.id = stock_moves.bottle_id AND b.id = ? AND b.version = ? AND b.size_ml <> ?`,
      ).bind(input.size_ml, id, version, input.size_ml));
  }
  const res = await env.DB.batch([...first,
    env.DB.prepare(`UPDATE bottles SET ${[...sets, 'version = version + 1', 'updated_at = ?'].join(', ')} WHERE id = ? AND version = ?`)
      .bind(...args, at, id, version)]);
  return (res.at(-1)?.meta?.changes ?? 0) === 1;
}

/** Level in quarters of the bottle, 0 to 4. */
export async function setLevel(env: Env, id: string, quarters: number) {
  const at = new Date().toISOString();
  await env.DB.prepare('UPDATE bottles SET level_ml = CAST(ROUND(size_ml * ? / 4.0) AS INTEGER), counted_at = ?, updated_at = ? WHERE id = ?')
    .bind(quarters, at, at, id).run();
}

/** "Looks right": the owner checked the bottle and agrees with the countdown. False for one that was never counted. */
export async function confirmLevel(env: Env, id: string): Promise<boolean> {
  const at = new Date().toISOString();
  const r = await env.DB.prepare('UPDATE bottles SET counted_at = ?, updated_at = ? WHERE id = ? AND level_ml IS NOT NULL').bind(at, at, id).run();
  return (r.meta?.changes ?? 0) === 1;
}

/** Swaps an empty bottle for a spare. Only from empty, so a double tap can't open two. */
export async function openSpare(env: Env, id: string): Promise<boolean> {
  const at = new Date().toISOString();
  const r = await env.DB.prepare('UPDATE bottles SET spares = spares - 1, level_ml = size_ml, counted_at = ?, updated_at = ? WHERE id = ? AND spares > 0 AND level_ml = 0')
    .bind(at, at, id).run();
  return (r.meta?.changes ?? 0) === 1;
}

export const deleteBottle = (env: Env, id: string) => env.DB.prepare('DELETE FROM bottles WHERE id = ?').bind(id).run();

export const setPhoto = (env: Env, id: string, photo: string | null) =>
  env.DB.prepare('UPDATE bottles SET photo = ?, updated_at = ? WHERE id = ?').bind(photo, new Date().toISOString(), id).run();
