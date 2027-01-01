// The joke receipts, always $0.00 due: one per tab, and one for everybody's drinks of a night. The prices are what a bar
// would ask for the same drink (src/pour-cost.ts). They are worked out when somebody looks, so a new bottle price changes old receipts too.
import type { Env } from './env';
import { menu, menuCocktails, menuPrice } from './menu';
import type { ItemRow } from './pos';
import { drinkName } from './pos-notify';
import { type PourCost, type PriceFrom, barPrice, servedCosts, servedSlug } from './pour-cost';
import type { Tab } from './tabs';

export const CUSTOM_PRICE = 18;
export const MIN_PRICE = 11;
export const MAX_PRICE = 16;

export interface ReceiptLine { name: string; for_name: string | null; qty: number; price: number }

// For a drink without a recipe we know. FNV-1a: the same name always gets the same fake price.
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
const PARTY_FOOTERS = [
  'The bartender would like to sit down now.',
  'Last call was more of a suggestion.',
  'No glasses were harmed. That we know of.',
  'Please return any bow ties to the bar.',
  'Same time next year?',
];

const round2 = (n: number) => Math.round(n * 100) / 100;
const pick = (from: string[], id: string) => from[[...id].reduce((s, ch) => s + ch.charCodeAt(0), 0) % from.length]!;
const drinks = (n: number) => `${n} drink${n === 1 ? '' : 's'}`;

async function menuPrices(env: Env): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    for (const [slug, item] of menuCocktails(await menu(env, 'owner'))) {
      const p = menuPrice(item.price);
      if (p) out.set(slug, p);
    }
  } catch {
    // Bar Assistant down: the prices come from elsewhere.
  }
  return out;
}

interface Priced { name: string; price: number; pour: PourCost | null }

const GUEST_FRESH_MS = 24 * 3600_000; // prices change a few times a year, and a guest shouldn't wait for the homelab

/** What a served drink is called and costs on a receipt: the same on a guest's and on the party's. */
async function priceList(env: Env, freshMs: number): Promise<(i: ItemRow) => Priced> {
  const [onMenu, pours] = await Promise.all([menuPrices(env), servedCosts(env, freshMs)]);
  return i => {
    const pour = pours(i);
    if (i.type === 'custom') return { name: `${i.made_name || 'Custom request'} + bartender's ego surcharge`, price: CUSTOM_PRICE, pour };
    const name = drinkName(i);
    return { name, price: onMenu.get(servedSlug(i) ?? '') ?? (pour ? barPrice(pour.cost) : fakePrice(name)), pour };
  };
}

/** Adds the line up, or starts it. */
function addTo<T extends { qty: number }>(lines: Map<string, T>, key: unknown[], fresh: T): T {
  const k = JSON.stringify(key);
  const line = lines.get(k) ?? fresh;
  line.qty++;
  lines.set(k, line);
  return line;
}

const sums = (lines: { qty: number; price: number }[]) => {
  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.price, 0));
  return { subtotal, tax_label: 'Good vibes tax 0%', tax: 0, tip_label: 'Friendship discount 100%', tip: round2(-subtotal), total: 0 };
};

export async function buildReceipt(env: Env, tab: Tab, night: { id: string; opened_at: string } | null, items: ItemRow[]) {
  const served = items.filter(i => i.status === 'completed');
  const priced = await priceList(env, GUEST_FRESH_MS);
  const lines = new Map<string, ReceiptLine>();
  for (const i of served) {
    const { name, price } = priced(i); // never the pour: that is the owner's
    addTo(lines, [name, i.for_name, price], { name, for_name: i.for_name, qty: 0, price });
  }
  return {
    tab,
    night,
    lines: [...lines.values()],
    ...sums([...lines.values()]),
    footer: [
      '$0.00 DUE - paid in friendship',
      served.length ? `${drinks(served.length)} enjoyed at Streeters` : 'Nothing enjoyed yet. The night is young.',
      pick(FOOTERS, night?.id ?? tab.id),
    ],
  };
}

/** `cost`: what all of these took to pour, null when that isn't known for every one of them. */
interface PartyLine extends Omit<ReceiptLine, 'for_name'> { cost: number | null }

/** Everybody's drinks of one night on one receipt, with what they cost to pour. For the owner. Null when there is no such night. */
export async function buildPartyReceipt(env: Env, nightId: string) {
  const night = await env.DB.prepare('SELECT id, opened_at, closed_at FROM bar_sessions WHERE id = ?').bind(nightId)
    .first<{ id: string; opened_at: string; closed_at: string | null }>();
  if (!night) return null;
  const [{ results: items }, priced] = await Promise.all([
    env.DB.prepare(
      `SELECT i.*, t.name AS tab_name, t.code AS tab_code, t.kiosk FROM items i LEFT JOIN tabs t ON t.id = i.tab_id WHERE i.night_id = ? AND i.status = 'completed' ORDER BY i.created_at, i.position`,
    ).bind(nightId).all<ItemRow & { tab_name: string | null; tab_code: string | null; kiosk: number | null }>(),
    priceList(env, 60_000),
  ]);
  const lines = new Map<string, PartyLine>();
  const tabs = new Map<string, { name: string; code: string | null; qty: number; total: number }>();
  const from = new Map<string, PriceFrom>();
  let cost = 0;
  let unknown = 0;
  for (const i of items) {
    const { name, price, pour } = priced(i);
    const line = addTo(lines, [name, price], { name, qty: 0, price, cost: 0 });
    line.cost = pour && line.cost !== null ? line.cost + pour.cost : null;
    if (pour) {
      cost += pour.cost;
      for (const [bottle, source] of pour.bottles) from.set(bottle, source);
    } else {
      unknown++;
    }
    // Somebody who ordered on a kiosk three times has three tabs, and is one guest. Two phones are two guests, whatever their names.
    const who = i.tab_name?.trim() || 'Somebody';
    const phone = i.tab_code && !i.kiosk ? i.tab_code : null;
    addTo(tabs, [phone ?? who.toLowerCase(), !!phone], { name: who, code: phone, qty: 0, total: 0 }).total += price;
  }
  const namesakes = (name: string) => [...tabs.values()].filter(t => t.name.toLowerCase() === name.toLowerCase()).length;
  const most = (a: { qty: number; name: string }, b: { qty: number; name: string }) => b.qty - a.qty || a.name.localeCompare(b.name, 'en');
  const all = [...lines.values()].map(l => ({ ...l, cost: l.cost === null ? null : round2(l.cost) })).sort(most);
  const named = (source: PriceFrom) => [...from].filter(([, s]) => s === source).map(([name]) => name).sort((a, b) => a.localeCompare(b, 'en'));
  return {
    night,
    lines: all,
    tabs: [...tabs.values()].map(({ name, code, qty, total }) => ({ name: code && namesakes(name) > 1 ? `${name} #${code}` : name, qty, total })).sort(most),
    ...sums(all),
    footer: [
      '$0.00 DUE - paid in friendship',
      items.length ? `${drinks(items.length)} enjoyed by ${tabs.size} ${tabs.size === 1 ? 'guest' : 'guests'}` : 'Nothing served. The night is young.',
      pick(PARTY_FOOTERS, night.id),
    ],
    // `unknown`: drinks nobody knows the recipe of. The others: which bottles are counted at which kind of price.
    cost: { total: round2(cost), unknown, paid: named('paid'), listed: named('listed'), guessed: named('guessed') },
  };
}
