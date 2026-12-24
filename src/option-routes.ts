// Owner switches for drink options (src/options.ts). Guests get theirs with GET /menu.
import type { Hono } from 'hono';
import type { AppEnv } from './env';
import { jsonBody } from './http';
import { ALL_DRINKS, optionsEditor, switchOptions } from './options';
import { fail, needOwner, ok } from './pos-routes';

const COCKTAIL_ID = /^\d{1,10}$/;

export function registerOptionRoutes(app: Hono<AppEnv>) {
  app.get('/options', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    return ok(c, await optionsEditor(c.env));
  });

  app.post('/options', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<{ cocktail_id?: unknown; on?: unknown }>(c);
    const id = body?.cocktail_id;
    if (typeof id !== 'string' || !(id === ALL_DRINKS || COCKTAIL_ID.test(id)) || typeof body?.on !== 'boolean') {
      return fail(c, 400, 'bad_request', `cocktail_id (or "${ALL_DRINKS}" for every drink) and on are required`);
    }
    await switchOptions(c.env, id, body.on);
    return ok(c, { ok: true });
  });
}
