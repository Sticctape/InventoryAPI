// What a drink costs to pour: its recipe's amounts at what we paid for the bottles (src/bottles.ts), else at the price
// saved in Bar Assistant, else at a guess from what its kind usually costs. Costs are the owner's: a guest only ever gets
// the price on the receipt.
import { type BaIngredient, baIngredients } from './ba-shelf';
import { type Kind, isGeneral, kindOf } from './bottle-kind';
import type { BottleRow } from './bottles';
import type { Env } from './env';
import { type DrinkOptions, parseStored } from './item-options';
import type { ItemRow } from './pos';
import { pourMl } from './stock';
import { plain } from './unlock-engine';
import { cocktailPages } from './unlocks';

/* eslint-disable @typescript-eslint/no-explicit-any */

// Bars aim for a pour that is about a fifth of the price. Change these two to change every receipt.
export const POUR_SHARE = 0.2;
export const LOWEST_PRICE = 6;

export const barPrice = (cost: number) => Math.max(LOWEST_PRICE, Math.round(cost / POUR_SHARE));

// ---------------------------------------------------------------------------
// Guesses, in dollars. Only for what has no price anywhere.
// ---------------------------------------------------------------------------

/** What 750 ml usually costs in a shop. The first name that fits counts, else the kind. */
const BY_NAME: [RegExp, number][] = [
  [/\bchartreuse\b/, 68], [/\babsinthe\b/, 60], [/\b(islay|japanese)\b/, 55], [/\bnonino\b/, 55], [/\bblended scotch\b/, 30],
  [/\b(cointreau|grand marnier|st germain|benedictine|italicus|galliano)\b/, 42], [/\b(triple sec|blue curacao)\b/, 15],
  [/\bcreme de (cacao|menthe|cassis)\b/, 28], [/\bchampagne\b/, 45], [/\b(cava|prosecco)\b/, 14],
];
const BY_KIND: Record<Kind, number> = {
  bourbon: 32, rye: 32, scotch: 48, whiskey: 35, gin: 28, vodka: 20, rum: 26, tequila: 32, mezcal: 40, brandy: 38,
  liqueur: 34, amaro: 32, fortified: 20, bitters: 75 /* 12 for the usual 4 oz */, zero: 30, other: 25,
};
/** What a recipe that only says "whiskey" takes. */
const WHISKEYS = new Set<Kind | null>(['bourbon', 'rye', 'scotch']);
/** The same for one milliliter of anything that doesn't come in a bottle: juice, syrup, cream. */
const GROCERIES: [RegExp, number][] = [
  [/\b(lemon|lime) juice\b/, 0.015], [/\b(soda|tonic|water|sprite|cola|ginger (ale|beer))\b(?! syrup)/, 0.003], [/\bextract\b/, 0.15], [/^/, 0.01],
];
/** One of something counted by the piece: an egg or a lemon, else a coffee bean, a berry or a leaf. */
const pieceCost = (text: string) => (/\b(eggs?|lemons?|limes?|oranges?|grapefruits?|apples?|pears?|peach(es)?|bananas?)\b(?!.*\b(peels?|twists?|wheels?|wedges?|slices?|zest|lea(f|ves))\b)/.test(text) ? 0.4 : 0.05);

// Units that pourMl() leaves out, because they are too little to count off a bottle or say too little, still cost something.
const SPLASHES: [RegExp, number][] = [
  [/^dash/, 0.8], [/^drop/, 0.05], [/^spr(ay|itz)/, 0.2], [/^rinse/, 5], [/^(splash|float)/, 15], [/^parts?$/, 30], [/^(to )?top/, 60], [/^bottles?$/, 750],
];
const splashMl = (amount: unknown, units: string) =>
  (typeof amount === 'number' && amount > 0 ? amount * (SPLASHES.find(([re]) => re.test(units))?.[1] ?? 0) : 0);

const BOWL_ML = 500;  // a recipe this big is for a punch bowl
const GLASS_ML = 120; // and this is one glass of it

// ---------------------------------------------------------------------------
// From recipe to cost
// ---------------------------------------------------------------------------

export type PaidBottle = Pick<BottleRow, 'ingredient_id' | 'size_ml' | 'price_cents'>;
/** Where a bottle's price comes from: what we paid for it, the price saved in Bar Assistant, or neither. */
export type PriceFrom = 'paid' | 'listed' | 'guessed';

export interface PourCost {
  cost: number;                     // dollars
  bottles: Map<string, PriceFrom>;  // what it pours from, without the juice and the syrup
}

/** Gives the cost of a Bar Assistant recipe, with the prices we know built in. */
export function pourCoster(ingredients: BaIngredient[], bottles: PaidBottle[]) {
  const known = new Map(ingredients.map(i => [i.id, i]));
  const isA = (kind: Kind | null, general: Kind | null | undefined) => kind === general || (general === 'whiskey' && WHISKEYS.has(kind));
  // Dollars per milliliter: of that very ingredient, and of the cheapest bottle under it.
  const prices = { paid: new Map<number, number>(), listed: new Map<number, number>(), paidUnder: new Map<number, number>(), listedUnder: new Map<number, number>() };
  const cheapest = (m: Map<number, number>, id: number, each: number) => m.set(id, Math.min(m.get(id) ?? Infinity, each));
  const add = (from: 'paid' | 'listed', id: number, each: number) => {
    cheapest(prices[from], id, each);
    const i = known.get(id);
    // Of the same kind only: Bar Assistant may have every tequila under mezcal.
    for (const up of i?.up ?? []) if (isA(i!.kind, known.get(up)?.kind)) cheapest(prices[`${from}Under`], up, each);
  };
  for (const b of bottles) if (b.ingredient_id && b.price_cents && b.size_ml) add('paid', b.ingredient_id, b.price_cents / 100 / b.size_ml);
  for (const i of ingredients) if (i.price) add('listed', i.id, i.price);

  const priceOf = (id: number, name: string): { each: number; from: PriceFrom | null } => {
    const under = isGeneral(name); // "Bourbon Whiskey" is any bourbon we have, "Green Chartreuse" is not the cheaper bottle filed under it
    const paid = prices.paid.get(id) ?? (under ? prices.paidUnder.get(id) : undefined);
    if (paid) return { each: paid, from: 'paid' };
    const i = known.get(id);
    const kind = i ? i.kind : kindOf(name, [], 0);
    const listed = prices.listed.get(id) ?? (under ? prices.listedUnder.get(id) : undefined);
    if (listed) return { each: listed, from: kind && 'listed' };
    const text = plain(name);
    if (!kind) return { each: GROCERIES.find(([re]) => re.test(text))![1], from: null };
    const named = kind === 'bitters' || kind === 'zero' ? undefined : BY_NAME.find(([re]) => re.test(text))?.[1];
    return { each: (named ?? BY_KIND[kind]) / 750, from: 'guessed' };
  };

  return (recipe: any, swap: DrinkOptions['swap'] = null): PourCost => {
    let cost = 0;
    let total = 0;
    const pours: PourCost['bottles'] = new Map();
    for (const line of recipe?.ingredients ?? []) {
      if (line.optional || !line.ingredient) continue;
      const from = swap && line.ingredient.name === swap.from ? swap : line.ingredient;
      const name = String(from.name);
      const units = String(line.units ?? '').trim().toLowerCase();
      const text = plain(name);
      if (/\bice\b(?! (cream|wine))/.test(text)) continue;
      if (/^(whole|pieces?)$/.test(units)) { cost += pieceCost(text) * (Number(line.amount) || 1); continue; }
      const ml = pourMl(line.amount, line.units) || splashMl(line.amount, units);
      if (!ml) continue; // a pinch, a rim, a wheel
      const price = priceOf(Number(from.id), name);
      if (price.from) pours.set(name, price.from);
      cost += ml * price.each;
      total += ml;
    }
    return { cost: total > BOWL_ML ? cost * GLASS_ML / total : cost, bottles: pours };
  };
}

/** The recipe of a drink as it was served. As in wantedPour() (src/stock.ts): a name without a recipe means something else was made. */
export const servedSlug = (i: Pick<ItemRow, 'made_slug' | 'made_name' | 'cocktail_slug'>) => i.made_slug ?? (i.made_name ? null : i.cocktail_slug);

/**
 * The cost of a drink as it was served, or null when nobody knows what went into it. Anything that can't be read right now
 * only makes the answer less exact: a receipt always loads. `freshMs`: how old the copy of Bar Assistant's prices may be.
 */
export async function servedCosts(env: Env, freshMs: number): Promise<(i: ItemRow) => PourCost | null> {
  const quietly = <T>(job: Promise<T>, none: T) => job.catch(err => { console.error('Reading for the receipt failed', err); return none; });
  const [recipes, shelf, bottles] = await Promise.all([
    quietly(cocktailPages(env), []),
    quietly(baIngredients(env, freshMs), null),
    quietly(env.DB.prepare('SELECT ingredient_id, size_ml, price_cents FROM bottles WHERE price_cents > 0 AND ingredient_id IS NOT NULL').all<PaidBottle>().then(r => r.results), []),
  ]);
  const costOf = pourCoster(shelf?.list ?? [], bottles);
  const bySlug = new Map(recipes.map(r => [String(r.slug), r]));
  return i => {
    const slug = servedSlug(i);
    const recipe = slug && bySlug.get(slug);
    if (!recipe?.ingredients?.length) return null;
    const pour = costOf(recipe, slug === i.cocktail_slug ? parseStored(i.options)?.swap ?? null : null);
    return pour.cost ? pour : null; // not one amount we can read says as little as no recipe
  };
}
