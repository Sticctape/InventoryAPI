// Party menus: themed menus built ahead of time. The live one replaces Bar Assistant's menu in menu()
// (src/menu.ts), so ordering, the 86 list and receipts follow it. Routes are in src/party-routes.ts.
import { COCKTAIL_INCLUDES, baGet, barCocktailsByIds } from './ba';
import type { Env, Role } from './env';
import type { Menu } from './menu';
import { newId } from './nights';
import { cleanOptional, cleanText } from './text';
import { type Cocktail, fromBa, viewFor } from './views';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const THEMES = ['house', 'nye', 'tiki', 'spooky', 'winter'] as const;
export const PARTY_NAME_MAX = 60;
export const TAGLINE_MAX = 140;
export const SECTION_NAME_MAX = 40;
export const BLURB_MAX = 160;
export const MAX_SECTIONS = 10;
export const MAX_DRINKS = 40;
export const PARTY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PARTY_SLUG_MAX = 40;
const COCKTAIL_SLUG = /^[a-z0-9-]{1,120}$/;
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 10;

export interface PartyItem { id: string; slug: string; name: string; blurb: string | null; cocktail: Cocktail }
export interface PartySection { name: string; items: PartyItem[] }

export interface PartyRow {
  id: string;
  slug: string;
  name: string;
  tagline: string | null;
  theme: string;
  starts_on: string | null;
  ends_on: string | null;
  listed: number;
  live: number;
  menu: string;
  drinks: number;
  version: number;
  created_at: string;
  updated_at: string;
}

// What guests may know about a party.
export interface PartyInfo {
  slug: string;
  name: string;
  tagline: string | null;
  theme: string;
  starts_on: string | null;
  ends_on: string | null;
  live: boolean;
  version: number; // changes when the menu is edited, so open pages know to reload it
}

const SUMMARY = 'id, slug, name, tagline, theme, starts_on, ends_on, listed, live, drinks, version, created_at, updated_at';

export const partyInfo = (p: Omit<PartyRow, 'menu'>): PartyInfo => ({
  slug: p.slug, name: p.name, tagline: p.tagline, theme: p.theme,
  starts_on: p.starts_on, ends_on: p.ends_on, live: !!p.live, version: p.version,
});

// Owner list entry.
export const partySummary = (p: Omit<PartyRow, 'menu'>) => ({
  id: p.id, ...partyInfo(p), listed: !!p.listed, drinks: p.drinks, updated_at: p.updated_at,
});

function sectionsOf(p: PartyRow): PartySection[] {
  try { return JSON.parse(p.menu) as PartySection[]; } catch { return []; }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export const getParty = (env: Env, id: string) =>
  env.DB.prepare('SELECT * FROM parties WHERE id = ?').bind(id).first<PartyRow>();

export const partyBySlug = (env: Env, slug: string) =>
  env.DB.prepare('SELECT * FROM parties WHERE slug = ?').bind(slug).first<PartyRow>();

export const liveParty = (env: Env) =>
  env.DB.prepare('SELECT * FROM parties WHERE live = 1').first<PartyRow>();

export async function livePartyInfo(env: Env): Promise<PartyInfo | null> {
  const p = await env.DB.prepare(`SELECT ${SUMMARY} FROM parties WHERE live = 1`).first<Omit<PartyRow, 'menu'>>();
  return p ? partyInfo(p) : null;
}

export async function listParties(env: Env) {
  const r = await env.DB.prepare(`SELECT ${SUMMARY} FROM parties ORDER BY live DESC, COALESCE(starts_on, created_at) DESC, name`)
    .all<Omit<PartyRow, 'menu'>>();
  return r.results.map(partySummary);
}

// Current recipes for a party's drinks (live Bar Assistant, or its last good copy), or null when neither
// exists. An answer with none of the drinks is treated as a fault, not as a menu that emptied itself.
async function currentRecipes(env: Env, sections: PartySection[]): Promise<Map<string, Cocktail> | null> {
  const ids = sections.flatMap(s => s.items.map(i => i.id));
  try {
    const raw = await barCocktailsByIds(env, ids, { snapshot: true });
    if (ids.length && !raw.size) return null;
    return new Map([...raw].map(([id, c]) => [id, fromBa(c)]));
  } catch {
    return null;
  }
}

// The party as a menu, filtered by role. Drinks that left the bar are dropped; if Bar Assistant can't be
// reached at all, the recipes saved with the party are used, so it stays readable and orderable.
export async function partyMenu(env: Env, p: PartyRow, who: Role | null): Promise<Menu> {
  const sections = sectionsOf(p);
  const recipes = await currentRecipes(env, sections);
  const categories = sections.map(s => ({
    name: s.name,
    items: s.items.flatMap(i => {
      const c = recipes ? recipes.get(i.id) : i.cocktail;
      return c ? [{ type: 'cocktail', id: i.id, slug: c.slug, name: c.name, description: i.blurb, price: null, cocktail: viewFor(c, who) }] : [];
    }),
  })).filter(s => s.items.length);
  return { updated_at: p.updated_at, party: partyInfo(p), categories };
}

// The owner's editor: every drink, including ones that left the bar, with stock warnings.
// in_stock is null when Bar Assistant could not be asked.
export async function partyEditor(env: Env, p: PartyRow) {
  const sections = sectionsOf(p);
  const recipes = await currentRecipes(env, sections);
  return {
    ...partySummary(p),
    stock_checked: recipes !== null,
    sections: sections.map(s => ({
      name: s.name,
      items: s.items.map(i => {
        const now = recipes?.get(i.id);
        const c = now ?? i.cocktail;
        return {
          slug: c.slug, name: c.name, blurb: i.blurb, thumb: c.thumb, placeholder: c.placeholder,
          in_stock: now ? now.in_stock : null,
          missing: recipes !== null && !now,
        };
      }),
    })),
  };
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface PartyInput {
  name?: string;
  slug?: string;
  tagline?: string | null;
  theme?: string;
  starts_on?: string | null;
  ends_on?: string | null;
  listed?: boolean;
  sections?: { name: string; items: { slug: string; blurb: string | null }[] }[];
}

export function slugify(name: string): string {
  return name.normalize('NFKD').replace(/[\u0300-\u036f'\u2019]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, PARTY_SLUG_MAX).replace(/^-+|-+$/g, '');
}

function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

function parseSections(raw: unknown): NonNullable<PartyInput['sections']> | string {
  if (!Array.isArray(raw)) return 'sections must be a list';
  if (raw.length > MAX_SECTIONS) return `At most ${MAX_SECTIONS} sections`;
  const seen = new Set<string>();
  const out: NonNullable<PartyInput['sections']> = [];
  for (const s of raw as any[]) {
    const name = cleanText(s?.name, SECTION_NAME_MAX);
    if (!name) return 'Every section needs a name';
    if (!Array.isArray(s.items)) return `${name} has no list of drinks`;
    const items = [];
    for (const i of s.items) {
      const slug = typeof i?.slug === 'string' ? i.slug : '';
      if (!COCKTAIL_SLUG.test(slug)) return `${name} has an invalid drink`;
      if (seen.has(slug)) return `${slug} is on the menu twice`;
      seen.add(slug);
      items.push({ slug, blurb: cleanOptional(i.blurb, BLURB_MAX) });
    }
    out.push({ name, items });
  }
  if (seen.size > MAX_DRINKS) return `At most ${MAX_DRINKS} drinks`;
  return out;
}

// Only the fields present in the body. Returns a message when something is invalid.
export function parsePartyInput(body: any): PartyInput | string {
  if (!body) return 'Invalid JSON';
  const out: PartyInput = {};
  if (body.name !== undefined) {
    out.name = cleanText(body.name, PARTY_NAME_MAX);
    if (!out.name) return 'Give the party a name';
  }
  if (body.slug !== undefined) {
    if (typeof body.slug !== 'string' || body.slug.length > PARTY_SLUG_MAX || !PARTY_SLUG.test(body.slug)) {
      return 'The link can only use lowercase letters, numbers and single hyphens';
    }
    out.slug = body.slug;
  }
  if (body.tagline !== undefined) out.tagline = cleanOptional(body.tagline, TAGLINE_MAX);
  if (body.theme !== undefined) {
    if (!THEMES.includes(body.theme)) return 'Unknown theme';
    out.theme = body.theme;
  }
  for (const k of ['starts_on', 'ends_on'] as const) {
    if (body[k] === undefined) continue;
    if (body[k] !== null && !isDate(body[k])) return 'Dates must be YYYY-MM-DD';
    out[k] = body[k];
  }
  if (body.listed !== undefined) {
    if (typeof body.listed !== 'boolean') return 'listed must be true or false';
    out.listed = body.listed;
  }
  if (body.sections !== undefined) {
    const s = parseSections(body.sections);
    if (typeof s === 'string') return s;
    out.sections = s;
  }
  return out;
}

export class UnknownDrinks extends Error {
  constructor(public slugs: string[]) { super('Unknown drinks'); }
}

// Every cocktail in the bar by slug. Resolving drinks from the list costs one request per 100 cocktails;
// one lookup per drink would run into the Worker's subrequest limit on a long menu.
async function barCocktailsBySlug(env: Env): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  for (let page = 1; page <= LIST_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      bar_id: env.BA_BAR, include: COCKTAIL_INCLUDES, sort: 'name', per_page: String(LIST_PAGE_SIZE), page: String(page),
    });
    const r = await baGet<any>(env, `/cocktails?${params}`);
    for (const c of r.data ?? []) out.set(String(c.slug), c);
    if (page >= (r.meta?.last_page ?? 1)) break;
  }
  return out;
}

// Turns the submitted slugs into stored items. Drinks already on this party are kept as they are when Bar
// Assistant is down or no longer has them; a new drink must exist in the bar.
async function resolveSections(env: Env, input: NonNullable<PartyInput['sections']>, current: PartySection[]): Promise<PartySection[]> {
  const kept = new Map(current.flatMap(s => s.items).map(i => [i.slug, i]));
  const wanted = input.flatMap(s => s.items.map(i => i.slug));
  let bar = new Map<string, any>();
  if (wanted.length) {
    try {
      bar = await barCocktailsBySlug(env);
    } catch (err) {
      if (wanted.some(s => !kept.has(s))) throw err;
    }
  }
  const unknown = wanted.filter(s => !bar.has(s) && !kept.has(s));
  if (unknown.length) throw new UnknownDrinks(unknown);
  return input.map(s => ({
    name: s.name,
    items: s.items.map(({ slug, blurb }) => {
      const raw = bar.get(slug);
      if (!raw) return { ...kept.get(slug)!, blurb };
      const cocktail = fromBa(raw);
      return { id: String(raw.id), slug, name: cocktail.name, blurb, cocktail };
    }),
  }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const countDrinks = (sections: PartySection[]) => sections.reduce((n, s) => n + s.items.length, 0);

async function freeSlug(env: Env, base: string): Promise<string> {
  const stem = base || 'party';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const slug = stem.slice(0, PARTY_SLUG_MAX - suffix.length).replace(/-+$/, '') + suffix;
    if (!(await env.DB.prepare('SELECT 1 FROM parties WHERE slug = ?').bind(slug).first())) return slug;
  }
}

export type SaveError = 'slug_taken' | 'stale' | 'bad_dates' | 'empty';
type Saved = { ok: true; party: PartyRow } | { ok: false; code: SaveError };

const badDates = (from: string | null, to: string | null) => !!to && (!from || to < from);

export async function createParty(env: Env, input: PartyInput & { name: string }): Promise<Saved> {
  const from = input.starts_on ?? null;
  const to = input.ends_on ?? null;
  if (badDates(from, to)) return { ok: false, code: 'bad_dates' };
  const sections = await resolveSections(env, input.sections ?? [], []);
  const slug = input.slug ?? await freeSlug(env, slugify(input.name));
  const id = newId();
  const at = new Date().toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO parties (id, slug, name, tagline, theme, starts_on, ends_on, listed, menu, drinks, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, slug, input.name, input.tagline ?? null, input.theme ?? 'house', from, to, input.listed ? 1 : 0,
      JSON.stringify(sections), countDrinks(sections), at, at).run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return { ok: false, code: 'slug_taken' };
    throw err;
  }
  return { ok: true, party: (await getParty(env, id))! };
}

// `version` is the one the editor loaded: a save on top of someone else's edit is refused (stale).
export async function updateParty(env: Env, p: PartyRow, version: number, input: PartyInput): Promise<Saved> {
  if (p.version !== version) return { ok: false, code: 'stale' };
  const next = {
    name: input.name ?? p.name,
    slug: input.slug ?? p.slug,
    tagline: input.tagline === undefined ? p.tagline : input.tagline,
    theme: input.theme ?? p.theme,
    starts_on: input.starts_on === undefined ? p.starts_on : input.starts_on,
    ends_on: input.ends_on === undefined ? p.ends_on : input.ends_on,
    listed: input.listed === undefined ? p.listed : Number(input.listed),
  };
  if (badDates(next.starts_on, next.ends_on)) return { ok: false, code: 'bad_dates' };
  const current = sectionsOf(p);
  const sections = input.sections ? await resolveSections(env, input.sections, current) : current;
  try {
    const r = await env.DB.prepare(
      `UPDATE parties SET name = ?, slug = ?, tagline = ?, theme = ?, starts_on = ?, ends_on = ?, listed = ?,
         menu = ?, drinks = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
    ).bind(next.name, next.slug, next.tagline, next.theme, next.starts_on, next.ends_on, next.listed,
      JSON.stringify(sections), countDrinks(sections), new Date().toISOString(), p.id, version).run();
    if ((r.meta?.changes ?? 0) !== 1) return { ok: false, code: 'stale' };
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return { ok: false, code: 'slug_taken' };
    if (/CHECK/i.test(String(err))) return { ok: false, code: 'empty' };
    throw err;
  }
  return { ok: true, party: (await getParty(env, p.id))! };
}

// Switching one on switches any other off in the same transaction. False when the party has no drinks.
export async function setLive(env: Env, id: string, live: boolean): Promise<boolean> {
  if (!live) {
    await env.DB.prepare('UPDATE parties SET live = 0 WHERE id = ?').bind(id).run();
    return true;
  }
  try {
    await env.DB.batch([
      env.DB.prepare('UPDATE parties SET live = 0 WHERE live = 1 AND id != ?').bind(id),
      env.DB.prepare('UPDATE parties SET live = 1 WHERE id = ?').bind(id),
    ]);
    return true;
  } catch (err) {
    if (/CHECK/i.test(String(err))) return false;
    throw err;
  }
}

// A live party has to be switched off first.
export async function deleteParty(env: Env, id: string): Promise<boolean> {
  const r = await env.DB.prepare('DELETE FROM parties WHERE id = ? AND live = 0').bind(id).run();
  return (r.meta?.changes ?? 0) === 1;
}
