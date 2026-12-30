// Drink options: a guest can ask for a menu drink less sweet, stronger or lighter, or with another base spirit.
//
// What a drink offers is worked out here from its recipe and the bar's shelf, sent along with GET /menu (names only),
// and worked out again when a round comes in: anything that isn't offered at that moment is refused.
import { NO_ALCOHOL, typeOf } from './bottle-kind';
import type { Env, Role } from './env';
import type { DrinkOptions } from './item-options';
import { type Menu, type MenuItem, menu } from './menu';
import { pourMl } from './stock';
import { changesSince } from './stock-changes';
import { cleanText } from './text';
import type { BottleType } from './unlock-engine';
import { plain } from './unlock-engine';
import { ingredientPages } from './unlocks';
import { type Cocktail, viewFor } from './views';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const MAX_SWAPS = 10;
const MAX_PER_KIND = 2;
const BASE_NAME_MAX = 120;
const SHELF_KEY = 'options:shelf';
const SHELF_FRESH_MS = 5 * 60_000;
const SHELF_KEEP_S = 7 * 24 * 3600;
const EDGE_MS = 120_000; // what we read can be this old already, see ba.ts
export const ALL_DRINKS = '*';

/** What GET /menu says a drink can be changed to. `base` is the spirit a swap replaces. */
export interface Offer { less_sweet: boolean; lighter: boolean; stronger: boolean; base: string | null; swaps: string[] }

// ---------------------------------------------------------------------------
// The shelf: every spirit, liqueur and wine Bar Assistant knows, and which are in stock
// ---------------------------------------------------------------------------

// First match wins, so "Cognac Finished Bourbon" is a bourbon. Close relatives are listed first when swapping.
const KINDS: [kind: string, family: string, match: RegExp][] = [
  ['bourbon', 'whiskey', /\bbourbon\b/],
  ['rye', 'whiskey', /\brye\b/],
  ['scotch', 'whiskey', /\bscotch\b/],
  ['mezcal', 'agave', /\bmezcals?\b/],
  ['tequila', 'agave', /\btequilas?\b/],
  ['gin', 'gin', /\b(gins?|genever)\b/],
  ['vodka', 'vodka', /\bvodkas?\b/],
  ['rum', 'rum', /\b(rums?|cachaca)\b/],
  ['brandy', 'brandy', /\b(brandy|brandies|cognac|armagnac|calvados|pisco|grappa)\b/],
  ['whiskey', 'whiskey', /\b(whiske?y|whiskeys|whiskies)\b/],
];
const familyOf = (kind: string) => KINDS.find(k => k[0] === kind)?.[1];
const FLAVORED = /\b(cream|sloe|cherry|apricot|peach|blackberry|pineapple|coconut|banana|coffee|apple(?! brandy)|honey|cinnamon|vanilla|caramel|peanut butter|raspberry|strawberry|mango|grapefruit|citron)\b/; // sold as whiskey, gin or rum, poured for the flavor
// Not swapped in until the owner switches them on: overproof is a splash in a tiki drink, not a full pour in someone's sour,
// and the rest are bottles for sipping.
const STARTS_OFF = /\b(overproof|ardbeg|mead cask|hibiki)\b/;
const SWEET = /\b(syrups?|sugar|honey|agave|nectar|maple|grenadine|orgeat|falernum|cordial|cream of coconut|coco lopez|jam|marmalade|cola|tonic|lemonade|ginger beer|ginger ale|sweet vermouth|creme de|curacao|triple sec|cointreau|maraschino|pineapple juice|orange juice|apple juice|puree|cider)\b/;

export interface Shelved {
  id: number;
  name: string;
  type: BottleType;
  /** Set for a base spirit. */
  kind: string | null;
  in_stock: boolean;
  /** "Gin" while a real gin is in stock too: the bottle is offered, not its category. */
  category: boolean;
  /** The owner's switch; missing when they never touched it. */
  allowed?: boolean;
}

const canSwap = (b: Shelved) => b.allowed ?? !STARTS_OFF.test(plain(b.name));
/** Every bottle that has a switch: base spirits in stock. */
const isBottle = (b: Shelved) => Boolean(b.kind && b.in_stock && !b.category);
const kindOrder = (b: Shelved) => KINDS.findIndex(k => k[0] === b.kind);
/** The same for "Vida Del Maguey" and "Del Maguey Vida": one bottle entered twice. */
const sameWords = (b: Shelved) => plain(b.name).split(' ').sort().join(' ');

const spiritKind = (name: string, above: string[], type: BottleType) => {
  if (type !== 'spirit' || FLAVORED.test(plain(name))) return null;
  for (const text of [plain(name), plain(above.join(' '))]) {
    const hit = KINDS.find(k => k[2].test(text));
    if (hit) return hit[0];
  }
  return null;
};

export function buildShelf(ingredients: any[]): Shelved[] {
  const names = new Map<number, string>(ingredients.map(i => [Number(i.id), String(i.name)]));
  const above = (i: any) => (String(i.materialized_path ?? '').match(/\d+/g) ?? []).map(Number).filter(a => a !== Number(i.id));
  const parents = new Set(ingredients.filter(i => i.in_bar_shelf).flatMap(above));
  return ingredients.map(i => {
    const up = above(i).map(a => names.get(a) ?? '');
    const type = typeOf(String(i.name), up, Number(i.strength ?? 0));
    return {
      id: Number(i.id), name: String(i.name), type, kind: spiritKind(String(i.name), up, type),
      in_stock: Boolean(i.in_bar_shelf), category: parents.has(Number(i.id)),
    };
  }).filter(i => i.type !== 'other' && i.type !== 'bitters');
}

interface Copy { at: number; list: Shelved[] }
const ASK_AGAIN_MS = 30_000;
let askAgainAt = 0; // per Worker instance, as in can-make.ts
export const forgetShelfRead = () => { askAgainAt = 0; }; // for tests

/** Never throws: with the homelab down it is the last copy, and with none at all no swaps are offered. */
async function shelfCopy(env: Env): Promise<Copy> {
  const raw = await env.CACHE.get(SHELF_KEY);
  const copy = raw ? JSON.parse(raw) as Copy : null;
  if (copy && (Date.now() - copy.at < SHELF_FRESH_MS || Date.now() < askAgainAt)) return copy;
  askAgainAt = Date.now() + ASK_AGAIN_MS;
  try {
    const at = Date.now();
    // Our own copy knows how old it is, which one from ba.ts doesn't: what was marked since then has to stay marked in an outage.
    const next = { at, list: buildShelf(await ingredientPages(env, copy ? { copy: false } : undefined)) };
    await env.CACHE.put(SHELF_KEY, JSON.stringify(next), { expirationTtl: SHELF_KEEP_S });
    return next;
  } catch (err) {
    console.error('Reading the shelf for drink options failed', err);
    return copy ?? { at: 0, list: [] };
  }
}

async function shelf(env: Env): Promise<Shelved[]> {
  const { at, list } = await shelfCopy(env);
  const changed = await changesSince(env, Math.max(0, at - EDGE_MS));
  return list.map(b => (changed.has(b.id) ? { ...b, in_stock: changed.get(b.id)! } : b));
}

/** Ingredients we keep bottles of, and whether every one of them is counted as finished, whatever Bar Assistant still says. */
export async function finished(env: Env): Promise<Map<number, boolean>> {
  const r = await env.DB.prepare(
    `SELECT ingredient_id AS id, COUNT(*) = SUM(level_ml = 0 AND spares = 0) AS done FROM bottles
     WHERE ingredient_id IS NOT NULL GROUP BY ingredient_id`,
  ).all<{ id: number; done: number | null }>();
  return new Map(r.results.map(x => [x.id, Boolean(x.done)]));
}

const twinOf = (b: Shelved) => (b.kind && !b.category ? sameWords(b) : null);

/** Every ingredient that is finished. A bottle entered twice is, under both names, until a count says otherwise for the other one. */
export function usedUp(list: Shelved[], done: Map<number, boolean>): Set<number> {
  const words = (is: boolean) => new Set(list.filter(b => done.get(b.id) === is).map(twinOf));
  const out = words(true);
  const left = words(false);
  const twins = list.filter(b => !done.has(b.id) && twinOf(b) !== null && out.has(twinOf(b)) && !left.has(twinOf(b)));
  return new Set([...[...done].filter(([, d]) => d).map(([id]) => id), ...twins.map(b => b.id)]);
}

// ---------------------------------------------------------------------------
// What a drink offers
// ---------------------------------------------------------------------------

/** `c` is the full recipe, with amounts. Null when nothing about the drink can be changed. */
export function offerFor(c: Cocktail, bottles: Shelved[]): Offer | null {
  const known = new Map(bottles.map(b => [plain(b.name), b]));
  const lines = c.ingredients.filter(i => !i.optional).map(i => {
    const b = known.get(plain(i.name));
    const type = b?.type ?? typeOf(i.name, [], 0);
    return { ...i, type, kind: b ? b.kind : spiritKind(i.name, [], type), ml: pourMl(i.amount, i.units) };
  });
  const less_sweet = lines.some(l => l.type === 'liqueur' || SWEET.test(plain(l.name)));
  const alcohol = !c.tags.some(t => NO_ALCOHOL.test(plain(t))) && lines.some(l => ['spirit', 'liqueur', 'wine'].includes(l.type));
  if (!alcohol) return less_sweet ? { less_sweet, lighter: false, stronger: false, base: null, swaps: [] } : null;

  // The spirit there is most of; the first one when it's a tie.
  const base = lines.filter(l => l.kind && l.ml > 0).reduce<typeof lines[number] | null>((a, l) => (a && a.ml >= l.ml ? a : l), null);
  const swaps = base ? swapsFor(base.kind!, new Set(c.ingredients.map(i => plain(i.name))), bottles) : [];
  return { less_sweet, lighter: true, stronger: true, base: swaps.length ? base!.name : null, swaps };
}

/** Other kinds of spirit, close relatives first. Every kind gets a bottle before any gets a second one. */
function swapsFor(kind: string, used: Set<string>, bottles: Shelved[]): string[] {
  const order = (b: Shelved) => (familyOf(b.kind!) === familyOf(kind) ? 0 : KINDS.length) + kindOrder(b);
  const perKind = new Map<string, number>();
  const seen = new Set<string>();
  return bottles
    .filter(b => isBottle(b) && canSwap(b) && b.kind !== kind && !used.has(plain(b.name)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(b => {
      const words = sameWords(b);
      const rank = perKind.get(b.kind!) ?? 0;
      if (seen.has(words) || rank === MAX_PER_KIND) return [];
      seen.add(words);
      perKind.set(b.kind!, rank + 1);
      return [{ b, rank }];
    })
    .sort((x, y) => x.rank - y.rank || order(x.b) - order(y.b))
    .slice(0, MAX_SWAPS)
    .sort((x, y) => order(x.b) - order(y.b) || x.rank - y.rank)
    .map(x => x.b.name);
}

const inBar = async (env: Env) => {
  const [list, done, picks] = await Promise.all([
    shelf(env), finished(env), env.DB.prepare('SELECT ingredient_id AS id, allowed FROM swap_bottles').all<{ id: number; allowed: number }>(),
  ]);
  const allowed = new Map(picks.results.map(p => [p.id, Boolean(p.allowed)]));
  const gone = usedUp(list, done);
  // A bottle entered twice is switched off under both names too, until the owner says otherwise for the other one.
  const off = new Set(list.filter(b => allowed.get(b.id) === false).map(twinOf));
  return list.map(b => ({
    ...b, in_stock: b.in_stock && !gone.has(b.id), allowed: allowed.get(b.id) ?? (twinOf(b) !== null && off.has(twinOf(b)) ? false : undefined),
  }));
};

export const switchedOff = async (env: Env) =>
  new Set((await env.DB.prepare('SELECT cocktail_id AS id FROM options_off').all<{ id: string }>()).results.map(x => x.id));

export async function switchOptions(env: Env, cocktailId: string, on: boolean): Promise<void> {
  await (on
    ? env.DB.prepare('DELETE FROM options_off WHERE cocktail_id = ?').bind(cocktailId)
    : env.DB.prepare('INSERT INTO options_off (cocktail_id, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(cocktailId, new Date().toISOString())
  ).run();
}

/** Lets guests swap a bottle in, or keeps it back, on every drink. */
export async function switchBottle(env: Env, ingredientId: number, on: boolean): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO swap_bottles (ingredient_id, allowed, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (ingredient_id) DO UPDATE SET allowed = excluded.allowed, updated_at = excluded.updated_at`,
  ).bind(ingredientId, on ? 1 : 0, new Date().toISOString()).run();
}

/** Tonight's menu for a role, each drink with what it offers. */
export const menuWithOptions = async (env: Env, who: Role | null) => withOptions(env, await menu(env, 'owner'), who);

/** `full` is a menu as the owner sees it: what a drink offers depends on its amounts. The menu comes first, so trouble
 *  here only hides the options. */
export async function withOptions(env: Env, full: Menu, who: Role | null): Promise<Menu> {
  let offer: (i: MenuItem) => Offer | null = () => null;
  try {
    const off = await switchedOff(env);
    if (!off.has(ALL_DRINKS)) {
      const bottles = await inBar(env);
      offer = i => (i.cocktail && !off.has(String(i.id)) ? offerFor(i.cocktail, bottles) : null);
    }
  } catch (err) {
    console.error('Working out drink options failed', err);
  }
  return {
    ...full,
    categories: full.categories.map(cat => ({
      ...cat, items: cat.items.map(i => ({ ...i, options: offer(i), cocktail: i.cocktail && viewFor(i.cocktail, who) })),
    })),
  };
}

/** The owner's page: what every drink on tonight's menu offers when it is switched on, and the bottles to swap in. */
export async function optionsEditor(env: Env) {
  const [m, off, bottles] = await Promise.all([menu(env, 'owner'), switchedOff(env), inBar(env)]);
  return {
    on: !off.has(ALL_DRINKS),
    party: m.party && { name: m.party.name },
    categories: m.categories.map(cat => ({
      name: cat.name,
      items: cat.items.filter(i => i.cocktail).map(i => ({
        id: String(i.id), slug: i.slug, name: i.name, thumb: i.cocktail!.thumb, on: !off.has(String(i.id)), offer: offerFor(i.cocktail!, bottles),
      })),
    })).filter(cat => cat.items.length),
    bottles: bottles.filter(isBottle).sort((a, b) => kindOrder(a) - kindOrder(b) || a.name.localeCompare(b.name))
      .map(b => ({ id: String(b.id), name: b.name, kind: b.kind!, on: canSwap(b) })),
  };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/** The options of one drink in POST /rounds: { sweet?, strength?, base? }. A string says what is wrong with them. */
export function parseOptions(raw: any): DrinkOptions | null | string {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'options are invalid';
  if (Object.keys(raw).some(k => !['sweet', 'strength', 'base'].includes(k))) return 'unknown option';
  const { sweet = null, strength = null, base = null } = raw;
  if (sweet !== null && sweet !== 'less') return 'unknown sweetness';
  if (strength !== null && strength !== 'lighter' && strength !== 'stronger') return 'unknown strength';
  const name = cleanText(base, BASE_NAME_MAX);
  if (base !== null && !name) return 'unknown base spirit';
  if (!sweet && !strength && !name) return null;
  return { sweet, strength, swap: name ? { id: 0, name, from: '' } : null }; // resolveOptions fills in the bottle
}

/** Checks one drink's options against what it offers right now. Null: at least one of them isn't offered. */
function resolve(o: DrinkOptions, offer: Offer | null, bottles: Shelved[]): DrinkOptions | null {
  if (!offer || (o.sweet && !offer.less_sweet) || (o.strength && !offer[o.strength])) return null;
  if (!o.swap) return o;
  // parseOptions tidied the guest's name. The offer has it as Bar Assistant does, double spaces and all.
  const name = offer.swaps.find(s => s === o.swap!.name || cleanText(s, BASE_NAME_MAX) === o.swap!.name);
  const bottle = name && bottles.find(b => b.name === name && b.in_stock && b.kind);
  return bottle ? { ...o, swap: { id: bottle.id, name: bottle.name, from: offer.base! } } : null;
}

/** Fills in the options of a round's drinks. Returns the positions of the ones that ask for something not offered. */
export async function resolveOptions(
  env: Env, items: { cocktail_slug: string | null; options: DrinkOptions | null }[], available: Map<string, MenuItem>,
): Promise<number[]> {
  if (!items.some(i => i.options)) return [];
  const [off, bottles] = await Promise.all([switchedOff(env), inBar(env)]);
  const bad: number[] = [];
  items.forEach((it, n) => {
    if (!it.options) return;
    const m = available.get(it.cocktail_slug!);
    const on = m?.cocktail && !off.has(ALL_DRINKS) && !off.has(String(m.id));
    const picked = resolve(it.options, on ? offerFor(m.cocktail!, bottles) : null, bottles);
    if (picked) it.options = picked;
    else bad.push(n);
  });
  return bad;
}
