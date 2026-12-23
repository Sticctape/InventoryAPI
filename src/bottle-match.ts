// Guesses which Bar Assistant ingredient a bottle pours as, from the words on the label. Only ever a
// suggestion: the owner confirms it.

// Words a kind of bottle implies even when the label doesn't say them.
const KIND_WORDS: Record<string, string> = {
  bourbon: 'bourbon whiskey', rye: 'rye whiskey', scotch: 'scotch whiskey', whiskey: 'whiskey', gin: 'gin', vodka: 'vodka',
  rum: 'rum', tequila: 'tequila', mezcal: 'mezcal', brandy: 'brandy', liqueur: 'liqueur', amaro: 'amaro', bitters: 'bitters',
};
const FILLER = new Set(['the', 'of', 'de', 'and', 'l', 's', 'year', 'years', 'old']);

const words = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/['\u2019]/g, '').replace(/whisky/g, 'whiskey')
  .split(/[^a-z0-9]+/).filter(w => w && !FILLER.has(w));

export function suggestIngredient<T extends { id: number; name: string }>(
  bottle: { brand: string; name: string; kind: string; style: string | null }, ingredients: T[],
): T | null {
  const label = new Set(words(`${bottle.brand} ${bottle.name} ${bottle.style ?? ''}`));
  const kind = new Set(words(KIND_WORDS[bottle.kind] ?? ''));
  let best: { i: T; score: number } | null = null;
  for (const i of ingredients) {
    const need = [...new Set(words(i.name))];
    // Every word must fit the bottle: "Rye whiskey" fits a rye, "Cherry liqueur" doesn't fit just any liqueur.
    if (!need.length || !need.every(w => label.has(w) || kind.has(w))) continue;
    // A word off the label says more than one implied by the kind, so "Jamaican rum" beats "Rum".
    const score = need.reduce((n, w) => n + (kind.has(w) ? 1 : 2), 0);
    if (!best || score > best.score) best = { i, score };
  }
  return best?.i ?? null;
}
