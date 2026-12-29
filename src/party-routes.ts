// Routes for seasonal and party menus. Guests read one menu; everything else is owner only.
import type { Context, Hono } from 'hono';
import { BarAssistantError } from './ba';
import type { AppEnv } from './env';
import { defer, jsonBody, requireQueueRole, role } from './http';
import { markEightySix } from './menu';
import { withOptions } from './options';
import {
  PARTY_SLUG, type PartyRow, type SaveError, UnknownDrinks, createParty, deleteParty, getParty, isTonight, listParties, parsePartyInput,
  partyBySlug, partyEditor, partyMenu, setLive, updateParty,
} from './parties';
import { barState } from './pos';
import { barEvent } from './pos-notify';
import { fail, needOwner, ok } from './pos-routes';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;

const SAVE_ERRORS: Record<SaveError, [number, string]> = {
  slug_taken: [409, 'Another menu already uses that link'],
  stale: [409, 'This menu was changed somewhere else. Reload it and try again.'],
  bad_dates: [400, 'The last day must be on or after the first day'],
  empty: [409, 'A menu that is on needs at least one drink. Switch it off first.'],
  kind_live: [409, 'Switch this menu off before you change what it is for.'],
};

export function registerPartyRoutes(app: Hono<AppEnv>) {
  // The page behind a menu's QR code. Unlisted menus look like they don't exist, except to bar staff.
  app.get('/parties/:slug/menu', async c => {
    const slug = c.req.param('slug');
    const p = PARTY_SLUG.test(slug) ? await partyBySlug(c.env, slug) : null;
    if (!p || !(p.live || p.listed || requireQueueRole(c))) return fail(c, 404, 'not_found', 'Menu not found');
    const tonight = await isTonight(c.env, p);
    const data = await withOptions(c.env, await partyMenu(c.env, p, 'owner', tonight), role(c));
    return ok(c, markEightySix(data, tonight ? (await barState(c.env)).eighty_six : []));
  });

  app.get('/parties', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    return ok(c, { parties: await listParties(c.env) });
  });

  app.post('/parties', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const input = parsePartyInput(await jsonBody<any>(c));
    if (typeof input === 'string') return fail(c, 400, 'bad_request', input);
    if (!input.name) return fail(c, 400, 'bad_request', 'Give the menu a name');
    return saved(c, () => createParty(c.env, { ...input, name: input.name! }), 201);
  });

  app.get('/parties/:id', async c => {
    const p = await ownParty(c);
    return p instanceof Response ? p : ok(c, { party: await partyEditor(c.env, p) });
  });

  app.patch('/parties/:id', async c => {
    const p = await ownParty(c);
    if (p instanceof Response) return p;
    const body = await jsonBody<any>(c);
    const input = parsePartyInput(body);
    if (typeof input === 'string') return fail(c, 400, 'bad_request', input);
    if (!Number.isInteger(body.version)) return fail(c, 400, 'bad_request', 'version is required');
    return saved(c, () => updateParty(c.env, p, body.version, input), 200);
  });

  app.post('/parties/:id/live', async c => {
    const p = await ownParty(c);
    if (p instanceof Response) return p;
    const live = (await jsonBody<any>(c))?.live;
    if (typeof live !== 'boolean') return fail(c, 400, 'bad_request', 'live must be true or false');
    if (!await setLive(c.env, p.id, live)) return fail(c, 409, 'empty', 'Add at least one drink first');
    await announce(c);
    return ok(c, { parties: await listParties(c.env) });
  });

  app.delete('/parties/:id', async c => {
    const p = await ownParty(c);
    if (p instanceof Response) return p;
    if (!await deleteParty(c.env, p.id)) return fail(c, 409, 'live', 'Switch the menu off before deleting it');
    return ok(c, { ok: true });
  });
}

async function ownParty(c: C): Promise<PartyRow | Response> {
  const r = needOwner(c);
  if (r instanceof Response) return r;
  return await getParty(c.env, c.req.param('id') ?? '') ?? fail(c, 404, 'not_found', 'Menu not found');
}

async function saved(c: C, write: () => ReturnType<typeof createParty>, status: 200 | 201) {
  try {
    const r = await write();
    if (!r.ok) return fail(c, SAVE_ERRORS[r.code][0], r.code, SAVE_ERRORS[r.code][1]);
    if (r.party.live) await announce(c);
    return ok(c, { party: await partyEditor(c.env, r.party) }, status);
  } catch (err) {
    if (err instanceof UnknownDrinks) return fail(c, 400, 'unknown_drinks', `Not in the library: ${err.slugs.join(', ')}`, { slugs: err.slugs });
    if (err instanceof BarAssistantError) {
      return fail(c, 503, 'library_unavailable', "Can't reach the cocktail library, so new drinks can't be added right now. Nothing was saved.");
    }
    throw err;
  }
}

// Tells the bar queue that tonight's menu changed. Guests' pages notice through GET /bar.
async function announce(c: C) {
  defer(c, barEvent(c.env, await barState(c.env)));
}
