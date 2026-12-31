// Best next bottle: which bottle adds the most cocktails. Two lists that never mix their numbers:
//   ours   our own recipes, worked out here from Bar Assistant's cocktails, ingredients and shelf (unlock-engine.ts)
//   books  the bar books, worked out by the homelab creator service (POST /v1/unlocks) for the same shelf
// The owner sees everything, friends and staff get a short "what to bring" list, guests get nothing.
import type { Context, Hono } from 'hono';
import { sha256Hex } from './auth';
import { COCKTAIL_INCLUDES, baGet, type BaRead } from './ba';
import { CreatorError, creatorConfigured, creatorFetch } from './creator-client';
import type { AppEnv, Env } from './env';
import { defer, jsonBody, role } from './http';
import { fail, needOwner, ok } from './pos-routes';
import { cleanText } from './text';
import {
  BOTTLE_TYPES, BarEngine, plain, type BarDrink, type BarIngredient, type BottleType, type Bottle, type Report, type Unlock,
} from './unlock-engine';
import { canSeeSpecs, fromBa } from './views';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;
type Source = 'ours' | 'books';

const BOOKS_TTL = 6 * 3600;           // an answer for exactly this shelf and these options
const BOOKS_LAST_TTL = 30 * 24 * 3600; // the last good answer, shown (marked old) while the homelab is down
const booksLast = (a: BooksAsk) => `unlocks:books:last:${[...a.types].sort().join(',')}:${a.groceries ? 1 : 0}`;
const CREATOR_TIMEOUT_MS = 10_000;
const SUBS_KEY = 'unlocks:subs';
const SUBS_TTL = 90 * 24 * 3600;
// Cocktails are read one by one, as many as fit; the rest follow on the next visit. A free Worker gets 50 outside calls
// per request and edge cache calls count too, so a list page costs up to PAGE_CALLS (see baGet). One is for the creator.
const MAX_CALLS = 45;
const PAGE_CALLS = 5;
const PAGE_SIZE = 100;
const MIN_READS = 3;                   // so a library of 9 pages still gets there
const MAX_HIDDEN = 200;
const BRING = 5;
const BRING_TYPES: BottleType[] = ['spirit', 'liqueur', 'wine', 'bitters'];

// ---- Bar Assistant data ----------------------------------------------------

async function pages(env: Env, path: string, opts: BaRead): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await baGet<any>(env, `${path}&per_page=${PAGE_SIZE}&page=${page}`, opts);
    out.push(...(r.data ?? []));
    if (page >= Number(r.meta?.last_page ?? 1)) break;
  }
  return out;
}

/** Every ingredient, with its place in the tree and whether the bar has it. */
export const ingredientPages = (env: Env, opts: BaRead = { snapshot: true }) => pages(env, '/ingredients?include=ingredientParts', opts);

/** Every cocktail of the bar, or those that match Bar Assistant's own `filter[...]` parameters. */
export const cocktailPages = (env: Env, opts: BaRead = { snapshot: true }, filters = new URLSearchParams()) =>
  pages(env, `/cocktails?bar_id=${encodeURIComponent(env.BA_BAR)}&include=${COCKTAIL_INCLUDES}${filters.size ? `&${filters}` : ''}`, opts);

const WINE = /\b(vermouth|wine|sherry|port|porto|champagne|prosecco|cava|madeira|marsala|lillet|quinquina|sake|cremant)\b/;
const LIQUEUR = /\b(liqueurs?|amar[oi]|aperitivos?|aperitifs?|aperol|campari|becherovka|pimms|schnapps|creme de|curacao|triple sec|chartreuse|falernum)\b/;
const SOFT = /\b(syrups?|vinegar|teas?|juices?|sodas?|extract|cherries|raisins?|non alcoholic|alcohol free|zero proof|alternative)\b/;
const SPIRIT = /\b(spirits?|gins?|whiske?y|whiskeys|whiskies|bourbon|rye|scotch|rums?|vodkas?|tequilas?|mezcals?|brandy|brandies|cognac|armagnac|pisco|cachaca|absinthe|aquavit|calvados|genever|grappa)\b/;

/**
 * Kind of bottle, from its own name first, then the ingredients above it, then its strength. Bar Assistant says 0% for
 * anything nobody filled in, so 0 alone doesn't make a gin a mixer.
 */
export function bottleType(name: string, above: string[], strength: number): BottleType {
  if (strength <= 0 && SOFT.test(plain(name))) return 'other'; // rum raisin syrup, wine vinegar
  for (const text of [plain(name), plain(above.join(' '))]) {
    if (/\bbitters\b/.test(text)) return 'bitters';
    if (LIQUEUR.test(text)) return 'liqueur';
    if (WINE.test(text)) return 'wine';
    if (SPIRIT.test(text)) return 'spirit';
  }
  if (strength >= 35) return 'spirit';
  return strength >= 15 ? 'liqueur' : strength >= 8 ? 'wine' : 'other';
}

export interface OurBar { engine: BarEngine; shelf: string[]; unread: number; cards: Map<string, { name: string; thumb: string | null; placeholder: string | null }> }

// Substitutes per recipe line: { cocktail id: { at: updated_at, subs: { ingredient id: [substitute ids] } } }
type SubsMemo = Record<string, { at: string; subs: Record<string, number[]> }>;

/**
 * Bar Assistant only lists substitutes on a cocktail's own page, so the drinks we can't make yet are read one by one
 * and remembered until they are edited. A drink that isn't read yet just counts without its substitutes, so the answer
 * says how many there are.
 */
async function substitutes(c: C, cocktails: any[], most: number): Promise<{ subs: SubsMemo; unread: number }> {
  const { env } = c;
  const saved: SubsMemo = JSON.parse(await env.CACHE.get(SUBS_KEY) ?? '{}');
  const memo: SubsMemo = {};
  const unread: any[] = [];
  for (const x of cocktails) {
    if (x.in_bar_shelf) continue;
    const known = saved[x.id];
    if (known && known.at === String(x.updated_at)) memo[x.id] = known;
    else unread.push(x);
  }
  const reads = await Promise.allSettled(unread.slice(0, most).map(async x => {
    const full = await baGet<any>(env, `/cocktails/${encodeURIComponent(x.id)}`, { edge: false });
    const subs: Record<string, number[]> = {};
    for (const i of (full.data ?? full).ingredients ?? []) {
      const ids = (i.substitutes ?? []).map((s: any) => Number(s?.ingredient?.id)).filter((n: number) => n > 0);
      if (ids.length && i.ingredient?.id) subs[i.ingredient.id] = ids;
    }
    memo[x.id] = { at: String(x.updated_at), subs };
  }));
  const read = reads.filter(r => r.status === 'fulfilled').length;
  if (read) defer(c, env.CACHE.put(SUBS_KEY, JSON.stringify(memo), { expirationTtl: SUBS_TTL }));
  return { subs: memo, unread: unread.length - read };
}

export async function ourBar(c: C): Promise<OurBar> {
  const { env } = c;
  const [cocktails, ingredients] = await Promise.all([cocktailPages(env), ingredientPages(env)]);
  const read = [cocktails, ingredients].reduce((n, list) => n + Math.max(1, Math.ceil(list.length / PAGE_SIZE)), 0);
  const { subs, unread } = await substitutes(c, cocktails, Math.max(MIN_READS, MAX_CALLS - 1 - PAGE_CALLS * read));
  return { ...buildBar(cocktails, ingredients, subs), unread };
}

export function buildBar(cocktails: any[], ingredients: any[], subs: SubsMemo): Omit<OurBar, 'unread'> {
  const names = new Map<number, string>(ingredients.map(i => [Number(i.id), String(i.name)]));
  const list: BarIngredient[] = ingredients.map(i => {
    const ancestors = (String(i.materialized_path ?? '').match(/\d+/g) ?? []).map(Number).filter(a => a !== Number(i.id));
    return {
      id: Number(i.id),
      name: String(i.name),
      type: bottleType(String(i.name), ancestors.map(a => names.get(a) ?? ''), Number(i.strength ?? 0)),
      ancestors,
      parts: (i.ingredient_parts ?? []).map((p: any) => Number(p?.ingredient?.id ?? p?.id)).filter((n: number) => n > 0),
      inStock: Boolean(i.in_bar_shelf),
    };
  });
  const cards: OurBar['cards'] = new Map();
  const drinks: BarDrink[] = cocktails.map(c => {
    const v = fromBa(c);
    cards.set(v.slug, { name: v.name, thumb: v.thumb, placeholder: v.placeholder });
    return {
      slug: v.slug,
      name: v.name,
      makeable: Boolean(c.in_bar_shelf),
      needs: (c.ingredients ?? []).filter((i: any) => !i.optional && i.ingredient?.id).map((i: any) => ({
        id: Number(i.ingredient.id),
        exact: Boolean(i.is_specified),
        subs: subs[c.id]?.subs[i.ingredient.id] ?? [],
      })),
    };
  }).filter(d => d.needs.length);
  return { engine: new BarEngine(list, drinks), shelf: list.filter(i => i.inStock).map(i => i.name).sort(), cards };
}

/** Replaces each drink's slug with what the page shows. Names and photos only, never amounts. */
function withCards<T>(value: T, cards: OurBar['cards']): T {
  return JSON.parse(JSON.stringify(value), (key, v) => (key === 'drinks' && Array.isArray(v)
    ? v.map((d: Unlock) => ({ ...cards.get(d.slug), slug: d.slug, pick_up: d.pick_up })) : v)) as T;
}

// ---- Books (creator service) -------------------------------------------------

interface BooksReport extends Omit<Report, 'singles'> { singles: (Bottle & { unlocks: number; drinks: any[] })[]; unknown_shelf: string[]; what_if: any }

const pickDrink = (d: any) => ({ name: String(d?.name ?? ''), citation: String(d?.citation ?? ''), make: strings(d?.make), pick_up: strings(d?.pick_up) });
const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
const pickBottle = (b: any): Bottle => ({ key: String(b?.key ?? ''), label: String(b?.label ?? ''), type: BOTTLE_TYPES.includes(b?.type) ? b.type : null });
const pickUnlock = (b: any) => ({ ...pickBottle(b), unlocks: Number(b?.unlocks ?? 0), drinks: (b?.drinks ?? []).map(pickDrink) });

/** Only the fields the page uses, whatever the creator adds later. */
function booksView(r: any): BooksReport {
  return {
    drinks_total: Number(r?.drinks_total ?? 0),
    makeable_now: Number(r?.makeable_now ?? 0),
    unknown_shelf: strings(r?.unknown_shelf),
    singles: (r?.singles ?? []).map(pickUnlock),
    pairs: (r?.pairs ?? []).map((p: any) => ({
      bottles: (p?.bottles ?? []).map(pickBottle), unlocks: Number(p?.unlocks ?? 0), only_together: Number(p?.only_together ?? 0), drinks: (p?.drinks ?? []).map(pickDrink),
    })),
    next_three: (r?.next_three ?? []).map((s: any) => ({ ...pickUnlock(s), running_total: Number(s?.running_total ?? 0) })),
    what_if: r?.what_if ? { ...pickUnlock(r.what_if), known: Boolean(r.what_if.known), on_shelf: Boolean(r.what_if.on_shelf) } : null,
  };
}

interface BooksAsk { hide: string[]; types: BottleType[]; groceries: boolean; what_if?: string }
type BooksAnswer = { report: BooksReport; as_of: string; stale: boolean };

/** Same shelf and options: the saved answer. Creator down: the last good one, marked stale. */
async function books(c: C, shelf: string[], ask: BooksAsk): Promise<BooksAnswer> {
  const { env } = c;
  if (!creatorConfigured(env)) throw new CreatorError(503, 'The book list is not set up');
  const body = {
    shelf, hide: ask.hide, types: ask.types.length ? ask.types : null, assume_groceries: ask.groceries,
    what_if: ask.what_if ?? null, limit: ask.what_if ? 1 : 25, pair_limit: ask.what_if ? 0 : 10,
  };
  const key = `unlocks:books:${await sha256Hex(JSON.stringify(body))}`;
  const saved = await env.CACHE.get(key);
  if (saved) return { ...JSON.parse(saved), stale: false };
  try {
    const raw = await creatorFetch(env, '/v1/unlocks', { method: 'POST', body, timeoutMs: CREATOR_TIMEOUT_MS });
    // A 200 without any drinks is some other page answering, a proxy's for one: not an answer, and nothing to keep.
    if (!(raw?.drinks_total > 0)) throw new CreatorError(502, 'Not a book list');
    const answer = { report: booksView(raw), as_of: new Date().toISOString() };
    const text = JSON.stringify(answer);
    defer(c, env.CACHE.put(key, text, { expirationTtl: BOOKS_TTL }));
    if (!ask.what_if) defer(c, env.CACHE.put(booksLast(ask), text, { expirationTtl: BOOKS_LAST_TTL }));
    return { ...answer, stale: false };
  } catch (err) {
    if (!(err instanceof CreatorError)) throw err;
    console.error('Unlocks from the creator failed', err.status, err.detail);
    const last = ask.what_if ? null : await env.CACHE.get(booksLast(ask));
    if (!last) throw err;
    const { report, as_of } = JSON.parse(last) as Omit<BooksAnswer, 'stale'>;
    // Hidden since that answer: drop them, and stop the shopping order there because later steps counted on it.
    const off = (b: Bottle) => ask.hide.includes(b.key);
    const stop = report.next_three.findIndex(off);
    return { stale: true, as_of, report: {
      ...report,
      singles: report.singles.filter(b => !off(b)),
      pairs: report.pairs.filter(p => !p.bottles.some(off)),
      next_three: stop < 0 ? report.next_three : report.next_three.slice(0, stop),
    } };
  }
}

// ---- Hidden bottles ------------------------------------------------------------

interface Hidden { source: Source; key: string; label: string }

async function hiddenList(env: Env, source?: Source): Promise<Hidden[]> {
  const { results } = await env.DB.prepare('SELECT source, key, label FROM unlock_hidden ORDER BY label COLLATE NOCASE, key').all<Hidden>();
  return source ? results.filter(h => h.source === source) : results;
}

// ---- Routes --------------------------------------------------------------------

const isSource = (v: unknown): v is Source => v === 'ours' || v === 'books';
const KEY = /^[\p{L}\p{N}_:' -]{1,120}$/u;

export function registerUnlockRoutes(app: Hono<AppEnv>) {
  // Everything for the owner's page, one list at a time.
  app.get('/unlocks', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const source = c.req.query('source') ?? 'ours';
    if (!isSource(source)) return fail(c, 400, 'bad_request', "source must be 'ours' or 'books'");
    const types = (c.req.query('types') ?? '').split(',').filter((t): t is BottleType => BOTTLE_TYPES.includes(t as BottleType));
    const groceries = c.req.query('groceries') === '1';
    const [bar, hidden] = await Promise.all([ourBar(c), hiddenList(c.env, source)]);
    const hide = hidden.map(h => h.key);
    const common = { source, hidden: hidden.map(({ key, label }) => ({ key, label })), shelf_count: bar.shelf.length, bottles: bar.engine.missingNames() };
    if (source === 'ours') {
      return ok(c, { ...common, stale: false, as_of: null, unknown_shelf: [], recipes_unread: bar.unread, ...withCards(bar.engine.report({ hide, types, groceries }), bar.cards) });
    }
    if (!bar.shelf.length) return fail(c, 409, 'empty_shelf', 'Nothing is marked in stock in Bar Assistant yet');
    try {
      const { report, as_of, stale } = await books(c, bar.shelf, { hide, types, groceries });
      const { what_if: _w, ...rest } = report;
      return ok(c, { ...common, stale, as_of, ...rest });
    } catch (err) {
      if (err instanceof CreatorError) return fail(c, 503, 'books_offline', "The book list can't be reached right now. Your own recipes still work.");
      throw err;
    }
  });

  // One bottle you're eyeing at the store, against both lists. Either half may be null.
  app.get('/unlocks/what-if', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const asked = cleanText(c.req.query('bottle'), 80);
    if (asked.length < 2) return fail(c, 400, 'bad_request', 'Type a bottle');
    const groceries = c.req.query('groceries') === '1';
    const bar = await ourBar(c);
    let fromBooks: any = null;
    let booksError = false;
    try {
      const w = (await books(c, bar.shelf, { hide: [], types: [], groceries, what_if: asked })).report.what_if;
      if (w?.known) fromBooks = w;
    } catch (err) {
      if (!(err instanceof CreatorError)) throw err;
      booksError = true;
    }
    // A brand Bar Assistant has never heard of still counts as its kind: the books know Tanqueray is a gin.
    const match = bar.engine.find(asked) ?? (fromBooks ? bar.engine.find(fromBooks.label) : null);
    return ok(c, { asked, ours: match ? withCards(bar.engine.whatIf(match, groceries), bar.cards) : null, books: fromBooks, books_offline: booksError, recipes_unread: bar.unread });
  });

  app.post('/unlocks/hidden', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const key = typeof body?.key === 'string' ? body.key : '';
    const label = cleanText(body?.label, 80);
    if (!isSource(body?.source) || !KEY.test(key) || !label || typeof body.hidden !== 'boolean') {
      return fail(c, 400, 'bad_request', 'source, key, label and hidden are required');
    }
    if (body.hidden) {
      const done = await c.env.DB.prepare(
        'INSERT INTO unlock_hidden (source, key, label, created_at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM unlock_hidden) < ? ON CONFLICT (source, key) DO NOTHING',
      ).bind(body.source, key, label, new Date().toISOString(), MAX_HIDDEN).run();
      if (!done.meta.changes && !(await hiddenList(c.env, body.source)).some(h => h.key === key)) {
        return fail(c, 409, 'too_many', 'Too many hidden bottles. Bring some back first.');
      }
    } else {
      await c.env.DB.prepare('DELETE FROM unlock_hidden WHERE source = ? AND key = ?').bind(body.source, key).run();
    }
    return ok(c, { ok: true });
  });

  // Friends and staff: five bottles worth bringing. Our own recipes first, topped up from the books.
  app.get('/unlocks/bring', async c => {
    if (!c.get('session')) return fail(c, 401, 'login_required', 'Sign in first');
    if (!canSeeSpecs(role(c))) return fail(c, 403, 'forbidden', 'Friends of the bar only');
    const [bar, hidden] = await Promise.all([ourBar(c), hiddenList(c.env)]);
    const hiddenKeys = (s: Source) => hidden.filter(h => h.source === s).map(h => h.key);
    const hiddenNames = new Set(hidden.map(h => plain(h.label)));
    const items: { label: string; type: BottleType | null; source: Source; unlocks: number; drinks: { name: string; slug: string | null }[] }[] = [];
    const add = (source: Source, list: (Bottle & { unlocks: number; drinks: any[] })[], name: (d: any) => string) => {
      for (const b of list) {
        if (items.length >= BRING) return;
        if (hiddenNames.has(plain(b.label)) || items.some(i => plain(i.label) === plain(b.label))) continue;
        items.push({
          label: b.label, type: b.type, source, unlocks: b.unlocks,
          drinks: b.drinks.slice(0, 3).map(d => ({ name: name(d), slug: source === 'ours' ? d.slug : null })),
        });
      }
    };
    add('ours', bar.engine.report({ hide: hiddenKeys('ours'), types: BRING_TYPES }).singles, d => bar.cards.get(d.slug)?.name ?? '');
    if (items.length < BRING && bar.shelf.length) {
      try {
        add('books', (await books(c, bar.shelf, { hide: hiddenKeys('books'), types: BRING_TYPES, groceries: false })).report.singles, d => d.name);
      } catch (err) {
        if (!(err instanceof CreatorError)) throw err; // our own list is enough
      }
    }
    return ok(c, { items });
  });
}
