// Guests' thumbs, posted to Bar Assistant as the rating of one "Guests" member. Bar Assistant keeps one rating per
// member per drink, so the owner's own ratings are never touched.
//
// Every night the wanted ratings are compared with what that member has in Bar Assistant now, and only the differences
// are written. There is no log to drift: a failed night, or a Bar Assistant restored from backup, fixes itself on the next run.
import { baHeaders } from './ba';
import type { Env } from './env';

export const MIN_VOTES = 3;
const MAX_WRITES = 30;  // with the list pages this stays inside a free Worker's 50 subrequests; the rest go the next night
const MAX_PAGES = 15;

export interface Votes { slug: string; up: number; down: number }

/** 1 to 5 in half steps, or null with too few votes. */
export function guestRating({ up, down }: Pick<Votes, 'up' | 'down'>): number | null {
  const votes = up + down;
  return votes < MIN_VOTES ? null : Math.round((1 + (4 * up) / votes) * 2) / 2;
}

/**
 * One vote per guest per drink: the thumb on the last one they rated. A drink ordered "for" someone on another guest's
 * tab counts as that person's. What was really made is what gets the vote; a name without a recipe gets none.
 * Drinks whose thumbs were all taken back are listed with 0 votes.
 */
export async function guestVotes(env: Env): Promise<Votes[]> {
  const r = await env.DB.prepare(
    `WITH drinks AS (
       SELECT COALESCE(i.made_slug, CASE WHEN i.made_name IS NULL THEN i.cocktail_slug END) AS slug, i.rating,
         ROW_NUMBER() OVER (
           PARTITION BY i.tab_id, LOWER(TRIM(COALESCE(i.for_name, ''))), COALESCE(i.made_slug, CASE WHEN i.made_name IS NULL THEN i.cocktail_slug END)
           ORDER BY i.rating = 0, i.completed_at DESC, i.id DESC) AS nth
       FROM items i JOIN tabs t ON t.id = i.tab_id
       WHERE i.status = 'completed' AND t.banned = 0)
     SELECT slug, SUM(rating = 1) AS up, SUM(rating = -1) AS down FROM drinks
     WHERE nth = 1 AND slug IS NOT NULL GROUP BY slug ORDER BY slug`,
  ).all<Votes>();
  return r.results;
}

async function call(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(`${env.BA_URL.replace(/\/$/, '')}/api${path}`, {
    ...init,
    headers: { ...baHeaders(env), Authorization: `Bearer ${env.BA_RATINGS_TOKEN}`, 'Content-Type': 'application/json' },
    redirect: 'manual',
  });
  if (!r.ok) throw new Error(`Bar Assistant answered ${r.status} to ${init.method ?? 'GET'} ${path}`);
  return r;
}

/** Every drink in the bar, with the Guests member's own rating. Not baGet: a cached or saved copy could be out of date. */
async function currentRatings(env: Env): Promise<Map<string, { id: number; rating: number | null }>> {
  const out = new Map<string, { id: number; rating: number | null }>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await call(env, `/cocktails?bar_id=${encodeURIComponent(env.BA_BAR)}&include=ratings&per_page=100&page=${page}`);
    const body = await r.json() as { data?: { id: number; slug: string; rating?: { user?: number | string | null } }[]; meta?: { last_page?: number } };
    for (const c of body.data ?? []) out.set(c.slug, { id: Number(c.id), rating: Number(c.rating?.user) || null });
    if (page >= Number(body.meta?.last_page ?? 1)) break;
  }
  return out;
}

/**
 * Nightly. Does nothing until BA_RATINGS_TOKEN is set. Only this job rates as the Guests member, so one of its ratings
 * without votes behind it (every voter's tab banned or deleted, or the drink renamed: that gives it a new slug) is left over and goes too.
 */
export async function syncRatings(env: Env) {
  if (!env.BA_RATINGS_TOKEN) return { skipped: 'BA_RATINGS_TOKEN is not set' };
  const wanted = new Map((await guestVotes(env)).map(v => [v.slug, guestRating(v)]));
  const res = { rated: 0, removed: 0, failed: 0, left: 0 };
  const changes = [...await currentRatings(env)].flatMap(([slug, { id, rating }]) => {
    const want = wanted.get(slug) ?? null;
    return rating !== want ? [{ id, want }] : [];
  });
  res.left = Math.max(0, changes.length - MAX_WRITES);
  for (const { id, want } of changes.slice(0, MAX_WRITES)) {
    try {
      await call(env, `/cocktails/${id}/ratings`, want === null ? { method: 'DELETE' } : { method: 'POST', body: JSON.stringify({ rating: want }) });
      res[want === null ? 'removed' : 'rated']++;
    } catch (err) {
      console.error('Guest rating failed', err);
      res.failed++;
    }
  }
  return res;
}
