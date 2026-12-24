// Owner switches for drink options (src/options.ts). Guests get theirs with GET /menu.
import type { Hono } from 'hono';
import type { AppEnv } from './env';
import { jsonBody } from './http';
import { ALL_DRINKS, optionsEditor, switchBottle, switchOptions } from './options';
import { fail, needOwner, ok } from './pos-routes';

const BA_ID = /^\d{1,10}$/;

export function registerOptionRoutes(app: Hono<AppEnv>) {
  app.get('/options', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    return ok(c, await optionsEditor(c.env));
  });

  app.post('/options', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<{ cocktail_id?: unknown; bottle_id?: unknown; on?: unknown }>(c);
    const drink = body?.cocktail_id, bottle = body?.bottle_id, on = body?.on;
    if (typeof on === 'boolean' && bottle === undefined && typeof drink === 'string' && (drink === ALL_DRINKS || BA_ID.test(drink))) {
      await switchOptions(c.env, drink, on);
    } else if (typeof on === 'boolean' && drink === undefined && typeof bottle === 'string' && BA_ID.test(bottle)) {
      await switchBottle(c.env, Number(bottle), on);
    } else {
      return fail(c, 400, 'bad_request', `on and either cocktail_id ("${ALL_DRINKS}" for every drink) or bottle_id are required`);
    }
    return ok(c, { ok: true });
  });
}
