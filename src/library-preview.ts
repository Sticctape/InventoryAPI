// What someone who isn't signed in gets of the library: a few drinks and how many there are in all. No search, no pages.
import { sha256Hex } from './auth';
import { barToday } from './dates';
import type { Cocktail } from './views';

export const PREVIEW_SIZE = 4;

/**
 * Drawn at random once a day, the same ones for everybody: a new draw for every visit would hand out the whole library to
 * anyone who keeps reloading. Drinks we can make come first, then those with a photo.
 */
export async function drawPreview(all: Cocktail[], day = barToday()): Promise<Cocktail[]> {
  const lots = await Promise.all(all.map(async drink => ({
    drink, rank: (drink.in_stock ? 0 : 2) + (drink.image ? 0 : 1), lot: await sha256Hex(`${day}:${drink.slug}`),
  })));
  return lots.sort((a, b) => a.rank - b.rank || (a.lot < b.lot ? -1 : 1)).slice(0, PREVIEW_SIZE).map(l => l.drink);
}
