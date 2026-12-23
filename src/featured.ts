// Drink of the week: the featured spot on the home page. The owner queues drinks by start date; each runs
// for RUN_DAYS, or until the next one starts. With nothing running the spot is empty and the site hides it.
import type { Context, Hono } from 'hono';
import { BarAssistantError, barCocktail, barCocktailsByIds } from './ba';
import type { AppEnv, Env, Role } from './env';
import { jsonBody, role } from './http';
import { newId } from './nights';
import { fail, needOwner, ok } from './pos-routes';
import { cleanOptional } from './text';
import { type Cocktail, fromBa, viewFor } from './views';

type C = Context<AppEnv>;

export const RUN_DAYS = 7;
export const BLURB_MAX = 280;
const PAST_SHOWN = 8;
const BAR_TIME_ZONE = 'America/Detroit';
const COCKTAIL_SLUG = /^[a-z0-9-]{1,120}$/;

interface FeaturedRow {
  id: string;
  starts_on: string;
  cocktail_id: string;
  slug: string;
  blurb: string | null;
  cocktail: string;
}

// ---------------------------------------------------------------------------
// Dates (YYYY-MM-DD strings, so they compare as text)
// ---------------------------------------------------------------------------

export function barToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: BAR_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

const lastDay = (startsOn: string) => addDays(startsOn, RUN_DAYS - 1);

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// Current recipes by id, or null when Bar Assistant can't be reached and there is no saved answer.
async function currentRecipes(env: Env, ids: string[]): Promise<Map<string, Cocktail> | null> {
  try {
    const raw = await barCocktailsByIds(env, ids, { snapshot: true });
    return new Map([...raw].map(([id, c]) => [id, fromBa(c)]));
  } catch {
    return null;
  }
}

// What the home page shows, filtered by role. Null when nothing is running or the drink left the bar.
async function featuredNow(env: Env, who: Role | null) {
  const today = barToday();
  const row = await env.DB.prepare('SELECT * FROM featured WHERE starts_on <= ? ORDER BY starts_on DESC LIMIT 1').bind(today).first<FeaturedRow>();
  if (!row || lastDay(row.starts_on) < today) return null;
  const recipes = await currentRecipes(env, [row.cocktail_id]);
  const cocktail = recipes ? recipes.get(row.cocktail_id) : JSON.parse(row.cocktail) as Cocktail;
  return cocktail ? { blurb: row.blurb, cocktail: viewFor(cocktail, who) } : null;
}

// The owner's list: running and upcoming drinks, plus the last few that ran.
async function schedule(env: Env) {
  const today = barToday();
  const rows = (await env.DB.prepare('SELECT * FROM featured ORDER BY starts_on').all<FeaturedRow>()).results;
  const dated = rows.map((row, i) => {
    const next = rows[i + 1];
    const full = lastDay(row.starts_on);
    const ends_on = next && next.starts_on <= full ? addDays(next.starts_on, -1) : full;
    const status = ends_on < today ? 'past' : row.starts_on > today ? 'upcoming' : 'live';
    return { row, ends_on, status };
  });
  const firstShown = Math.max(0, dated.filter(d => d.status === 'past').length - PAST_SHOWN);
  const shown = dated.slice(firstShown);
  const recipes = await currentRecipes(env, shown.map(d => d.row.cocktail_id));
  const last = dated.at(-1);
  return {
    today,
    // The first day after everything already queued.
    next_open: last && last.ends_on >= today ? addDays(last.ends_on, 1) : today,
    stock_checked: recipes !== null,
    entries: shown.map(({ row, ends_on, status }) => {
      const now = recipes?.get(row.cocktail_id);
      const c = now ?? JSON.parse(row.cocktail) as Cocktail;
      return {
        id: row.id, starts_on: row.starts_on, ends_on, status, blurb: row.blurb,
        slug: c.slug, name: c.name, description: c.description, thumb: c.thumb, placeholder: c.placeholder,
        in_stock: now ? now.in_stock : null, // null: could not check
        missing: recipes !== null && !now,   // no longer in the bar, so the home page hides it
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

interface FeaturedInput { slug?: string; blurb?: string | null; starts_on?: string }

// Only the fields present in the body. Returns a message when something is invalid.
function parseInput(body: Record<string, unknown> | null): FeaturedInput | string {
  if (!body) return 'Invalid JSON';
  const out: FeaturedInput = {};
  if (body.slug !== undefined) {
    if (typeof body.slug !== 'string' || !COCKTAIL_SLUG.test(body.slug)) return 'Pick a drink';
    out.slug = body.slug;
  }
  if (body.starts_on !== undefined) {
    if (!isDate(body.starts_on)) return 'Pick a start date';
    out.starts_on = body.starts_on;
  }
  if (body.blurb !== undefined) out.blurb = cleanOptional(body.blurb, BLURB_MAX);
  return out;
}

async function save(c: C, input: FeaturedInput, current: FeaturedRow | null) {
  const slug = input.slug ?? current?.slug;
  const startsOn = input.starts_on ?? current?.starts_on;
  if (!slug) return fail(c, 400, 'bad_request', 'Pick a drink');
  if (!startsOn) return fail(c, 400, 'bad_request', 'Pick a start date');
  if (startsOn !== current?.starts_on && lastDay(startsOn) < barToday()) {
    return fail(c, 400, 'past', 'That week is already over. Pick a later date.');
  }
  let drink = current && { id: current.cocktail_id, slug: current.slug, json: current.cocktail };
  if (slug !== current?.slug) {
    try {
      const raw = await barCocktail(c.env, slug);
      drink = { id: String(raw.id), slug, json: JSON.stringify(fromBa(raw)) };
    } catch (err) {
      if (!(err instanceof BarAssistantError)) throw err;
      return err.status === 404
        ? fail(c, 400, 'unknown_drink', 'That drink is not in the library')
        : fail(c, 503, 'library_unavailable', "Can't reach the cocktail library right now. Nothing was saved.");
    }
  }
  const blurb = input.blurb === undefined ? current?.blurb ?? null : input.blurb;
  const at = new Date().toISOString();
  try {
    await (current
      ? c.env.DB.prepare('UPDATE featured SET starts_on = ?, cocktail_id = ?, slug = ?, blurb = ?, cocktail = ?, updated_at = ? WHERE id = ?')
        .bind(startsOn, drink!.id, drink!.slug, blurb, drink!.json, at, current.id)
      : c.env.DB.prepare('INSERT INTO featured (id, starts_on, cocktail_id, slug, blurb, cocktail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(newId(), startsOn, drink!.id, drink!.slug, blurb, drink!.json, at, at)).run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return fail(c, 409, 'date_taken', 'Another drink already starts that day');
    throw err;
  }
  return ok(c, await schedule(c.env), current ? 200 : 201);
}

// ---------------------------------------------------------------------------
// Routes. Every owner route answers with the whole schedule, since one change can move other end dates.
// ---------------------------------------------------------------------------

export function registerFeaturedRoutes(app: Hono<AppEnv>) {
  app.get('/featured', async c => ok(c, { featured: await featuredNow(c.env, role(c)) }));

  app.get('/featured/schedule', async c => {
    const r = needOwner(c);
    return r instanceof Response ? r : ok(c, await schedule(c.env));
  });

  app.post('/featured', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const input = parseInput(await jsonBody(c));
    return typeof input === 'string' ? fail(c, 400, 'bad_request', input) : save(c, input, null);
  });

  app.patch('/featured/:id', async c => {
    const row = await ownRow(c);
    if (row instanceof Response) return row;
    const input = parseInput(await jsonBody(c));
    return typeof input === 'string' ? fail(c, 400, 'bad_request', input) : save(c, input, row);
  });

  app.delete('/featured/:id', async c => {
    const row = await ownRow(c);
    if (row instanceof Response) return row;
    await c.env.DB.prepare('DELETE FROM featured WHERE id = ?').bind(row.id).run();
    return ok(c, await schedule(c.env));
  });
}

async function ownRow(c: C): Promise<FeaturedRow | Response> {
  const r = needOwner(c);
  if (r instanceof Response) return r;
  return await c.env.DB.prepare('SELECT * FROM featured WHERE id = ?').bind(c.req.param('id') ?? '').first<FeaturedRow>()
    ?? fail(c, 404, 'not_found', 'That drink is no longer queued');
}
