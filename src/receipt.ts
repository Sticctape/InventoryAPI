// The joke receipt: fake prices for everything a tab enjoyed, always $0.00 due.
import type { Env } from './env';
import { menu, menuCocktails, menuPrice } from './menu';
import type { ItemRow } from './pos';
import { drinkName } from './pos-notify';
import type { Tab } from './tabs';

export const CUSTOM_PRICE = 18;
export const MIN_PRICE = 11;
export const MAX_PRICE = 16;

export interface ReceiptLine { name: string; for_name: string | null; qty: number; price: number }

// FNV-1a: the same drink name always gets the same fake price.
export function fakePrice(name: string): number {
  let h = 0x811c9dc5;
  for (const ch of name.toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return MIN_PRICE + (h % (MAX_PRICE - MIN_PRICE + 1));
}

const FOOTERS = [
  'Thank you for drinking responsibly-ish.',
  'No cash, cards or kidneys accepted.',
  'Tips accepted in compliments and dad jokes.',
  'Please rate your bartender 5 stars. He is watching.',
  'Hydrate. The water is free too.',
  'Ice: locally sourced from the freezer.',
];

const round2 = (n: number) => Math.round(n * 100) / 100;

async function menuPrices(env: Env): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    for (const [slug, item] of menuCocktails(await menu(env, 'owner'))) {
      const p = menuPrice(item.price);
      if (p) out.set(slug, p);
    }
  } catch {
    // Bar Assistant down: fall back to the fake prices.
  }
  return out;
}

export function receiptLines(items: ItemRow[], prices: Map<string, number>): ReceiptLine[] {
  const lines = new Map<string, ReceiptLine>();
  for (const i of items) {
    if (i.status !== 'completed') continue;
    const custom = i.type === 'custom';
    const name = custom ? `${i.made_name || 'Custom request'} + bartender's ego surcharge` : drinkName(i);
    const price = custom ? CUSTOM_PRICE : (i.cocktail_slug && prices.get(i.cocktail_slug)) || fakePrice(drinkName(i));
    const key = JSON.stringify([name, i.for_name, price]);
    const line = lines.get(key) ?? { name, for_name: i.for_name, qty: 0, price };
    line.qty++;
    lines.set(key, line);
  }
  return [...lines.values()];
}

export async function buildReceipt(env: Env, tab: Tab, night: { id: string; opened_at: string } | null, items: ItemRow[]) {
  const lines = receiptLines(items, await menuPrices(env));
  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.price, 0));
  const count = lines.reduce((s, l) => s + l.qty, 0);
  const seed = [...(night?.id ?? tab.id)].reduce((s, ch) => s + ch.charCodeAt(0), 0);
  return {
    tab,
    night,
    lines,
    subtotal,
    tax_label: 'Good vibes tax 0%',
    tax: 0,
    tip_label: 'Friendship discount 100%',
    tip: round2(-subtotal),
    total: 0,
    footer: [
      '$0.00 DUE - paid in friendship',
      count ? `${count} drink${count === 1 ? '' : 's'} enjoyed at Streeters` : 'Nothing enjoyed yet. The night is young.',
      FOOTERS[seed % FOOTERS.length]!,
    ],
  };
}
