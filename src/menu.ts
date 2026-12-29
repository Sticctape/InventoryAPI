// Tonight's menu from Bar Assistant, shared by GET /menu, round validation and receipts.
import { baGet, barCocktail, barCocktailsByIds } from './ba';
import type { Env, Role } from './env';
import type { Offer } from './options';
import { type PartyInfo, partyMenu, tonightsParty } from './parties';
import { type Cocktail, fromBa, viewFor } from './views';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface MenuItem {
  type: string;
  id: unknown;
  slug: string | null;
  name: string;
  description: unknown;
  price: unknown;
  cocktail: Cocktail | null;
  eighty_six?: boolean;
  options?: Offer | null; // menuWithOptions (src/options.ts)
}

export interface Menu {
  updated_at: string | null;
  party: PartyInfo | null; // the seasonal or party menu this is; null for Bar Assistant's own
  categories: { name: string; items: MenuItem[] }[];
}

export async function cocktail(env: Env, idOrSlug: string, signal?: AbortSignal): Promise<Cocktail> {
  // Never serve a cocktail from another bar the token can see.
  return fromBa(await barCocktail(env, idOrSlug, signal));
}

// Tonight's menu: the party that is on, else the seasonal menu that is on, else Bar Assistant's.
export async function menu(env: Env, who: Role | null): Promise<Menu> {
  const party = await tonightsParty(env);
  return party ? partyMenu(env, party, who, true) : barMenu(env, who);
}

// Flags drinks that are out tonight. They stay listed so the UI can grey them out.
export function markEightySix(m: Menu, slugs: string[]): Menu {
  const out = new Set(slugs);
  for (const cat of m.categories) {
    for (const item of cat.items) if (item.type === 'cocktail') item.eighty_six = !!item.slug && out.has(item.slug);
  }
  return m;
}

// The regular menu: Bar Assistant's (enabled categories only; inventory-aware items
// that are out of stock are hidden), each cocktail enriched with its recipe and filtered by role.
async function barMenu(env: Env, who: Role | null): Promise<Menu> {
  const raw = await baGet<any>(env, `/menu?bar_id=${encodeURIComponent(env.BA_BAR)}`, { snapshot: true });
  const m = raw.data ?? raw;
  const cats = (m.categories ?? [])
    .filter((cat: any) => cat.is_enabled !== false)
    .map((cat: any) => ({
      name: String(cat.name ?? ''),
      items: (cat.items ?? []).filter((item: any) => !(item.is_bar_inventory_aware && item.in_shelf === false)),
    }));
  // One bar-scoped request for every cocktail on the menu, instead of one per item.
  const ids = cats.flatMap((cat: any) => cat.items)
    .filter((item: any) => String(item.type ?? 'cocktail') === 'cocktail' && item.id != null)
    .map((item: any) => String(item.id));
  let recipes = new Map<string, any>();
  try {
    recipes = await barCocktailsByIds(env, ids, { snapshot: true });
  } catch {
    // Bar Assistant down and no snapshot: the menu still lists names.
  }
  const categories = cats.map((cat: any) => ({
    name: cat.name,
    items: cat.items.map((item: any) => {
      const base = {
        type: String(item.type ?? 'cocktail'),
        id: item.id ?? null,
        slug: null as string | null,
        name: String(item.name ?? ''),
        description: item.description ?? null,
        price: item.price ?? null,
        cocktail: null as Cocktail | null,
      };
      const rec = base.type === 'cocktail' && base.id != null ? recipes.get(String(base.id)) : undefined;
      if (!rec) return base;
      const full = fromBa(rec);
      return { ...base, slug: full.slug, cocktail: viewFor(full, who) };
    }),
  }));
  return { updated_at: m.updated_at ?? null, party: null, categories: categories.filter((cat: any) => cat.items.length) };
}


// Every orderable cocktail on tonight's menu, by slug.
export function menuCocktails(m: Menu): Map<string, MenuItem> {
  const out = new Map<string, MenuItem>();
  for (const cat of m.categories) {
    for (const item of cat.items) if (item.type === 'cocktail' && item.slug && !out.has(item.slug)) out.set(item.slug, item);
  }
  return out;
}

// BA v6 menu prices are { price, price_minor, currency, ... }; older shapes are plain numbers.
export function menuPrice(price: unknown): number | null {
  if (typeof price === 'number' && Number.isFinite(price) && price > 0) return price;
  if (price && typeof price === 'object') {
    const p = price as { price?: unknown; price_minor?: unknown };
    if (typeof p.price === 'number' && Number.isFinite(p.price) && p.price > 0) return p.price;
    if (typeof p.price_minor === 'number' && Number.isFinite(p.price_minor) && p.price_minor > 0) return p.price_minor / 100;
  }
  return null;
}
