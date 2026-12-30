// What kind of bottle an ingredient or a label is, from its words. Only ever a first guess: the owner can say otherwise.
import type { KINDS } from './bottles';
import type { BottleType } from './unlock-engine';
import { plain } from './unlock-engine';
import { bottleType } from './unlocks';

export type Kind = (typeof KINDS)[number];

const LIQUEUR = /\b(amaretto|disaronno|limoncello|sambuca|kahlua|baileys|benedictine|drambuie|frangelico|galliano|midori)\b/; // names that don't say so
export const NO_ALCOHOL = /\b(non alcoholic|alcohol free|zero proof|mocktails?|virgin)\b/;
// Bottles without alcohol whose name doesn't say it, or says it another way.
const ZERO = /\b(alternative|seedlip|lyres|ritual (gin|rum|tequila|whiskey|zero)|zero alcohol|dealcoholi[sz]ed|spiritless|free spirits|cleanco|wilderton|pentire|almave|ceders|everleaf|ghia|three spirit)\b/;

// "Virgin" and "alternative" are about more than spirits.
const GROCERY = /\b(juices?|syrups?|sodas?|tonic|milks?|oils?|water|ginger (beer|ale))\b/;

/** `above`: the names of the broader ingredients it is under in Bar Assistant. */
export const typeOf = (name: string, above: string[], strength: number): BottleType =>
  (NO_ALCOHOL.test(plain([name, ...above].join(' '))) ? 'other' : LIQUEUR.test(plain(name)) ? 'liqueur' : bottleType(name, above, strength));

const SPIRITS: [RegExp, Kind][] = [
  [/\bbourbon\b/, 'bourbon'], [/\brye\b/, 'rye'], [/\bscotch\b/, 'scotch'], [/\bwhiske?y\b/, 'whiskey'], [/\b(gins?|genever)\b/, 'gin'], [/\bvodkas?\b/, 'vodka'],
  [/\b(rh?ums?|cachaca)\b/, 'rum'], [/\btequilas?\b/, 'tequila'], [/\bmezcals?\b/, 'mezcal'], [/\b(brandy|cognac|armagnac|calvados|pisco|grappa)\b/, 'brandy'],
];

/** Which shelf a bottle of this type stands on. */
export function guessKind(label: string, type: BottleType, above: string[] = []): Kind {
  const name = plain(label);
  if (type === 'bitters') return 'bitters';
  if (type === 'liqueur') return /\b(amar[oi]|aperitivo|aperol|campari|fernet|cynar|montenegro)\b/.test(plain([label, ...above].join(' '))) ? 'amaro' : 'liqueur';
  if (type === 'wine') return /\b(vermouth|sherry|port|porto|madeira|marsala|lillet|quinquina|fortified)\b/.test(plain([label, ...above].join(' '))) ? 'fortified' : 'other';
  // The nearest broader ingredient says more than the ones above that.
  for (const text of [name, ...above.map(plain).reverse()]) {
    const hit = SPIRITS.find(([re]) => re.test(text));
    if (hit) return hit[1];
  }
  return 'other';
}

/** Null for anything that doesn't come in a bottle worth showing: juices, syrups, eggs. */
export function kindOf(name: string, above: string[], strength: number): Kind | null {
  if (!GROCERY.test(plain(name)) && (NO_ALCOHOL.test(plain([name, ...above].join(' '))) || ZERO.test(plain(name)))) return 'zero';
  const type = typeOf(name, above, strength);
  return type === 'other' ? null : guessKind(name, type, above);
}

// "Orange Liqueur" or "Blended Scotch Whisky" is what a recipe calls for, not what a label says.
const GENERAL = new Set(('a aged amaretto amaro american anejo apple apricot aquavit absinthe aperitif aromatic banana banane based bitters blackberry blanco blended blue '
  + 'bourbon brandy brown cacao cachaca cask cassis cava celery chamomile champagne cherry chocolate cinnamon cocoa coconut coffee cognac cordial cream creme '
  + 'cucumber curacao dark de dry elderflower espresso extra falernum fino fortified fruit gentian genepy gin ginger gold grain grape grapefruit grappa green '
  + 'hazelnut herbal honey infused irish islay jamaican japanese joven lavender lemon light lightly lime liqueur liqueurs london malt maraschino menthe mezcal '
  + 'mint mole navy non alcoholic old orange overproof peach pear pineapple pisco plum port pot proof prosecco raspberry red reposado rhum agricole rose ruby '
  + 'rum rye sake scotch sec sherry silver single sloe small batch sour sparkling spiced spirit spirits still straight strawberry strength sugarcane sweet tennessee '
  + 'tequila tom triple unaged vanilla vermouth violet vodka walnut whiskey whisky white wine xo year young').split(' '));
export const isGeneral = (name: string) => plain(name).split(' ').every(w => GENERAL.has(w));
