// "Random" in the library.
import { sha256Hex } from './auth';

/**
 * An even shuffle that is the same every time for the same seed, so somebody can page through it. Every drink draws its own lot,
 * so one that comes or goes in between (a bottle runs out while "In stock only" is on) doesn't mix up the rest.
 */
export async function shuffle<T extends { id: unknown }>(drinks: T[], seed: string): Promise<T[]> {
  const lots = await Promise.all(drinks.map(async drink => ({ drink, lot: await sha256Hex(`${seed}:${drink.id}`) })));
  return lots.sort((a, b) => (a.lot < b.lot ? -1 : 1)).map(l => l.drink);
}
