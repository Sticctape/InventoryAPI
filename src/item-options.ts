// The options stored with an ordered drink (items.options). Kept apart from options.ts, and free of imports, because pos.ts,
// stock.ts and pos-notify.ts all need it: importing options.ts there would be a loop.

/** What a guest picked, as stored with the drink. */
export interface DrinkOptions {
  sweet: 'less' | null;
  strength: 'lighter' | 'stronger' | null;
  swap: { id: number; name: string; from: string } | null;
}

export function parseStored(json: string | null | undefined): DrinkOptions | null {
  if (!json) return null;
  try { return JSON.parse(json) as DrinkOptions; } catch { return null; }
}

/** What clients get to see: names, not Bar Assistant ids. */
export const optionsView = (o: DrinkOptions | null) =>
  o && { sweet: o.sweet, strength: o.strength, base: o.swap && { name: o.swap.name, from: o.swap.from } };
export type OptionsView = ReturnType<typeof optionsView>;

/** "less sweet, stronger, Bulleit Bourbon instead of Rye" */
export const optionsText = (o: OptionsView) => (o ? [
  o.sweet && 'less sweet', o.strength, o.base && `${o.base.name} instead of ${o.base.from}`,
].filter(Boolean).join(', ') : '');
