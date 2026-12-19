import { SPEC_ROLES } from './auth';
import type { Role } from './env';

export interface Ingredient {
  name: string;
  optional: boolean;
  amount?: number | null;
  amount_max?: number | null;
  units?: string | null;
  note?: string | null;
}

export interface Cocktail {
  slug: string;
  name: string;
  description: string | null;
  image: string | null;
  tags: string[];
  in_stock: boolean;
  ingredients: Ingredient[];
  // Specs, only for friend/staff/owner:
  instructions?: string | null;
  garnish?: string | null;
  glass?: string | null;
  method?: string | null;
  abv?: number | null;
  year?: number | null;
  author?: string | null;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const nameOf = (x: any): string | null => (x == null ? null : typeof x === 'string' ? x : x.name ?? null);

// Normalize a Bar Assistant v6 cocktail resource (authenticated or public shape).
export function fromBa(c: any): Cocktail {
  return {
    slug: String(c.slug),
    name: String(c.name ?? ''),
    description: c.description ?? null,
    image: c.images?.[0]?.url ?? null,
    tags: Array.isArray(c.tags) ? c.tags.map((t: any) => String(nameOf(t) ?? '')) : [],
    in_stock: Boolean(c.in_bar_shelf),
    instructions: c.instructions ?? null,
    garnish: c.garnish ?? null,
    glass: nameOf(c.glass),
    method: nameOf(c.method),
    abv: c.abv ?? null,
    year: c.year ?? null,
    author: c.author ?? null,
    ingredients: (c.ingredients ?? []).map((i: any) => ({
      name: String(i.ingredient?.name ?? i.name ?? ''),
      optional: Boolean(i.optional),
      amount: i.amount ?? null,
      amount_max: i.amount_max ?? null,
      units: i.units ?? null,
      note: i.note ?? null,
    })),
  };
}

export function canSeeSpecs(role: Role | null | undefined): boolean {
  return !!role && SPEC_ROLES.includes(role);
}

// Public gets names, photo, tags and ingredient names. Everything else stays server-side.
export function viewFor(c: Cocktail, role: Role | null | undefined): Cocktail {
  if (canSeeSpecs(role)) return c;
  return {
    slug: c.slug,
    name: c.name,
    description: c.description,
    image: c.image,
    tags: c.tags,
    in_stock: c.in_stock,
    ingredients: c.ingredients.map(i => ({ name: i.name, optional: i.optional })),
  };
}
