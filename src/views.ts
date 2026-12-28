import { SPEC_ROLES } from './auth';
import type { Role } from './env';
import { photoPath, photoVersion } from './photos';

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
  image: string | null;        // same-origin photo proxy path, full size
  thumb: string | null;        // same-origin photo proxy path, ~400px webp
  placeholder: string | null;  // Bar Assistant ThumbHash (base64) for a blurred preview
  tags: string[];
  in_stock: boolean;
  ingredients: Ingredient[];
  // Specs, only for friend/staff/owner:
  instructions?: string | null;
  garnish?: string | null;
  glass?: string | null;
  method?: string | null;
  dilution_percentage?: number | null; // water the method adds, as % of the drink's volume (batch calculator)
  abv?: number | null;
  year?: number | null;
  author?: string | null;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const nameOf = (x: any): string | null => (x == null ? null : typeof x === 'string' ? x : x.name ?? null);

// Bar Assistant stores dilution on the method. Anything that is not a sane percentage becomes null.
const dilutionOf = (method: any): number | null => {
  const n = method?.dilution_percentage;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
};

// Bar Assistant sends these three texts escaped for HTML (Laravel's e()), so "Cody's" arrives as "Cody&#039;s". Ours are plain
// text that every page escapes or prints as text itself. One pass only: a literal "&amp;lt;" must not become a tag.
const CHARS: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#039;': "'" };
const plain = (text: unknown): string | null =>
  (text == null ? null : String(text).replace(/&(?:amp|lt|gt|quot|#039);/g, e => CHARS[e]!));

// Normalize a Bar Assistant v6 cocktail resource (authenticated or public shape).
export function fromBa(c: any): Cocktail {
  const slug = String(c.slug);
  const photo = (c.images ?? []).find((i: any) => /^\d{1,10}$/.test(String(i?.id ?? '')));
  const slugOk = /^[a-z0-9-]{1,120}$/.test(slug); // BA slugs are lowercase; the proxy only accepts those
  return {
    slug,
    name: String(c.name ?? ''),
    description: plain(c.description),
    // Never the Bar Assistant URL: photos go through /api/v2/photos so BA stays private.
    image: photo && slugOk ? photoPath(slug, photo.id, photoVersion(photo)) : null,
    thumb: photo && slugOk ? photoPath(slug, photo.id, photoVersion(photo), 'thumb') : null,
    placeholder: typeof photo?.placeholder_hash === 'string' && photo.placeholder_hash.length <= 200 ? photo.placeholder_hash : null,
    tags: Array.isArray(c.tags) ? c.tags.map((t: any) => String(nameOf(t) ?? '')) : [],
    in_stock: Boolean(c.in_bar_shelf),
    instructions: plain(c.instructions),
    garnish: plain(c.garnish),
    glass: nameOf(c.glass),
    method: nameOf(c.method),
    dilution_percentage: dilutionOf(c.method),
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

// Public gets names, photos, tags and ingredient names. Everything else stays server-side.
export function viewFor(c: Cocktail, role: Role | null | undefined): Cocktail {
  if (canSeeSpecs(role)) return c;
  return {
    slug: c.slug,
    name: c.name,
    description: c.description,
    image: c.image,
    thumb: c.thumb,
    placeholder: c.placeholder,
    tags: c.tags,
    in_stock: c.in_stock,
    ingredients: c.ingredients.map(i => ({ name: i.name, optional: i.optional })),
  };
}
