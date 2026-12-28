// "Save to Bar Assistant": turns a completed custom item into a cocktail in the draft bar.
//
// Bar Assistant v6: POST {BA_URL}/api/cocktails with header Bar-Assistant-Bar-Id, token ability
// cocktails.write, and the token's user must be an admin or general member of that bar. Required
// fields are `name` and `instructions`; `ingredients` may be an empty array. It answers 201 with an
// empty body and `Location: /api/cocktails/<slug>`, so the id is read back with GET (cocktails.read).
import { barToday } from './dates';
import type { Env } from './env';
import type { ItemMessage, ItemRow } from './pos';
import { parseCustom } from './pos';

export const DEFAULT_DRAFT_BAR = '2';

// `ambiguous`: the request may have created the cocktail anyway (network error after sending, 5xx,
// redirect, unreadable Location), so the caller must look for it before trying again.
export class BaWriteError extends Error {
  constructor(public status: number, public code: string, message: string, public ambiguous = false) { super(message); }
}

function headers(env: Env): Record<string, string> {
  const h: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${env.BA_WRITE_TOKEN}`,
    'Bar-Assistant-Bar-Id': env.BA_DRAFT_BAR || DEFAULT_DRAFT_BAR,
  };
  if (env.BA_ACCESS_CLIENT_ID && env.BA_ACCESS_CLIENT_SECRET) {
    h['CF-Access-Client-Id'] = env.BA_ACCESS_CLIENT_ID;
    h['CF-Access-Client-Secret'] = env.BA_ACCESS_CLIENT_SECRET;
  }
  return h;
}

const api = (env: Env, path: string) => `${env.BA_URL.replace(/\/$/, '')}/api${path}`;

export function draftCocktail(item: ItemRow, messages: ItemMessage[], tabName: string) {
  const c = parseCustom(item.custom);
  const date = barToday(new Date(item.completed_at ?? item.created_at));
  const lines = [
    `Custom request from ${tabName}${item.for_name ? ` (for ${item.for_name})` : ''} on ${date}.`,
    c?.base ? `Base: ${c.base}` : null,
    c?.vibes.length ? `Vibes: ${c.vibes.join(', ')}` : null,
    c?.strength ? `Strength: ${c.strength}` : null,
    c?.no_alcohol ? 'No alcohol' : null,
    c?.bartenders_choice ? "Bartender's choice" : null,
    c?.avoid ? `Avoid: ${c.avoid}` : null,
    c?.description ? `Request: ${c.description}` : null,
    item.notes ? `Notes: ${item.notes}` : null,
    ...messages.map(m => `${m.from === 'bar' ? 'Bar' : 'Guest'}: ${m.body}`),
  ].filter(Boolean);
  return {
    // Without a made name, the item id keeps the name unique: findDraftByName matches on it when an
    // expired claim is taken over, so two customs of one tab on one date never adopt each other's draft.
    name: item.made_name || `Custom for ${tabName} ${date} #${item.id}`,
    instructions: 'Draft from a custom request at the bar. Add the real spec and ingredients here.',
    description: lines.join('\n'),
    ingredients: [],
  };
}

// Creates the cocktail and returns its slug.
export async function createDraft(env: Env, body: ReturnType<typeof draftCocktail>): Promise<string> {
  let r: Response;
  try {
    r = await fetch(api(env, '/cocktails'), { method: 'POST', headers: headers(env), body: JSON.stringify(body), redirect: 'manual' });
  } catch {
    throw new BaWriteError(502, 'ba_unavailable', 'Bar Assistant is unreachable', true);
  }
  if (r.status === 422) {
    const detail = await r.json().catch(() => null) as { message?: unknown } | null;
    const msg = typeof detail?.message === 'string' ? detail.message.slice(0, 200) : 'validation failed';
    if (/ingredient/i.test(msg)) {
      throw new BaWriteError(501, 'ingredients_required', `Bar Assistant requires ingredients for a cocktail (${msg}); add it by hand in Bar Assistant`);
    }
    throw new BaWriteError(502, 'ba_rejected', `Bar Assistant rejected the cocktail: ${msg}`);
  }
  if (r.status === 401 || r.status === 403) {
    throw new BaWriteError(502, 'ba_forbidden', 'BA_WRITE_TOKEN was refused: it needs cocktails.write + cocktails.read and membership of the draft bar');
  }
  if (!r.ok) throw new BaWriteError(502, 'ba_error', `Bar Assistant answered ${r.status}`, r.status >= 500 || r.status < 400);
  let slug = '';
  try {
    slug = decodeURIComponent((r.headers.get('Location') ?? '').split('?')[0]!.split('/').pop() ?? '');
  } catch {
    slug = '';
  }
  if (!slug) throw new BaWriteError(502, 'ba_error', 'Bar Assistant did not say where the cocktail was created', true);
  return slug;
}

// The new cocktail's numeric id, or null if it can't be read back.
export async function draftId(env: Env, slug: string): Promise<number | null> {
  try {
    const r = await fetch(api(env, `/cocktails/${encodeURIComponent(slug)}`), { headers: headers(env), redirect: 'manual' });
    if (!r.ok) return null;
    const body = await r.json() as { data?: { id?: unknown } };
    const id = Number(body.data?.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

// A cocktail in the draft bar whose name is exactly `name` (the newest if several), or null if there is
// none or the search fails. BA's filter[name] matches substrings, so the exact match is checked here.
export async function findDraftByName(env: Env, name: string): Promise<{ id: number; slug: string } | null> {
  try {
    const q = new URLSearchParams({ 'filter[name]': name, per_page: '50' });
    const r = await fetch(api(env, `/cocktails?${q}`), { headers: headers(env), redirect: 'manual' });
    if (!r.ok) return null;
    const body = await r.json() as { data?: { id?: unknown; slug?: unknown; name?: unknown }[] };
    const hits = (Array.isArray(body.data) ? body.data : [])
      .filter(d => d.name === name && typeof d.slug === 'string' && Number.isInteger(Number(d.id)) && Number(d.id) > 0)
      .sort((a, b) => Number(b.id) - Number(a.id));
    return hits[0] ? { id: Number(hits[0].id), slug: hits[0].slug as string } : null;
  } catch {
    return null;
  }
}
