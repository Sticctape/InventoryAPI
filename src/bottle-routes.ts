// Bottle routes. Anyone signed in can see what is on the shelf (GET /shelf); everything else is owner only.
import type { Context, Hono } from 'hono';
import { baIngredients } from './ba-shelf';
import { deleteBottlePhoto, storeBottlePhoto } from './bottle-photos';
import {
  type BottleInput, type BottleRow, type NewBottle, confirmLevel, createBottle, deleteBottle, getBottle, ingredientName, openSpare, ownerShelf, ownerView,
  parseBottleInput, setLevel, setPhoto, updateBottle,
} from './bottles';
import type { AppEnv } from './env';
import { defer, jsonBody, seeThrough } from './http';
import { followBottles, guestShelf, markStock } from './inventory';
import { writeError } from './inventory-routes';
import { fail, needOwner, needSession, ok } from './pos-routes';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;

const isLevel = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 4;

export function registerBottleRoutes(app: Hono<AppEnv>) {
  app.get('/shelf', async c => {
    const s = needSession(c);
    return s instanceof Response ? s : ok(c, { bottles: await guestShelf(c.env, job => defer(c, job)) });
  });

  app.get('/bottles', async c => {
    const r = needOwner(c);
    return r instanceof Response ? r : ok(c, await ownerShelf(c.env));
  });

  // What a bottle can be linked to.
  app.get('/bottles/ingredients', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const ba = await baIngredients(c.env);
    if (!ba) return fail(c, 503, 'library_unavailable', "Can't reach Bar Assistant right now");
    return ok(c, { ingredients: ba.list.map(i => ({ id: i.id, name: i.name })) });
  });

  // `level` is 0 to 4 quarters; without it the bottle counts as "not counted yet".
  app.post('/bottles', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const input = parseBottleInput(body);
    if (typeof input === 'string') return fail(c, 400, 'bad_request', input);
    if (!input.brand || !input.name || !input.kind || !input.size_ml) return fail(c, 400, 'bad_request', 'A bottle needs a brand, a name, a kind and a size');
    const level = body.level ?? null;
    if (level !== null && !isLevel(level)) return fail(c, 400, 'bad_request', 'level is 0 to 4 quarters');
    const legacy = typeof body.legacy_id === 'string' && /^[\w-]{1,64}$/.test(body.legacy_id) ? body.legacy_id as string : null;
    const link = await linkName(c, input);
    if (link instanceof Response) return link;
    try {
      const id = await createBottle(c.env, input as NewBottle, link, level, legacy);
      if (!id) return fail(c, 409, 'too_many', 'The shelf is full');
      await seeThrough(c, followBottles(c.env, input.ingredient_id ?? null, 'owner'));
      return ok(c, { bottle: await ownerView(c.env, id) }, 201);
    } catch (err) {
      if (/UNIQUE/i.test(String(err))) return fail(c, 409, 'imported', 'That bottle was imported before');
      throw err;
    }
  });

  app.patch('/bottles/:id', async c => {
    const b = await ownBottle(c);
    if (b instanceof Response) return b;
    const body = await jsonBody<any>(c);
    const input = parseBottleInput(body);
    if (typeof input === 'string') return fail(c, 400, 'bad_request', input);
    if (!Number.isInteger(body.version)) return fail(c, 400, 'bad_request', 'version is required');
    // Saving the form of a bottle whose ingredient left Bar Assistant must not fail on the link it already had.
    if (input.ingredient_id === b.ingredient_id) delete input.ingredient_id;
    const link = await linkName(c, input);
    if (link instanceof Response) return link;
    if (!await updateBottle(c.env, b.id, body.version, input, link)) {
      return fail(c, 409, 'stale', 'This bottle was changed somewhere else. Reload it and try again.');
    }
    // Only for what says something about the stock: a new note on a bottle must not undo what was marked in Bar Assistant.
    if (input.ingredient_id !== undefined || (input.spares !== undefined && input.spares !== b.spares)) {
      await seeThrough(c, followBottles(c.env, input.ingredient_id === undefined ? b.ingredient_id : input.ingredient_id, 'owner'));
    }
    return view(c, b.id);
  });

  app.delete('/bottles/:id', async c => {
    const b = await ownBottle(c);
    if (b instanceof Response) return b;
    await deleteBottle(c.env, b.id);
    dropPhoto(c, b);
    return ok(c, { ok: true });
  });

  // { level: 0-4 }, { confirm: true } or { open_spare: true }. Bar Assistant follows. When it couldn't, the answer's `offer` says what to ask.
  app.post('/bottles/:id/level', async c => {
    const b = await ownBottle(c);
    if (b instanceof Response) return b;
    const body = await jsonBody<any>(c);
    if (body?.open_spare === true) {
      if (!await openSpare(c.env, b.id)) return fail(c, 409, 'no_spare', 'There is no spare to open, or this bottle is not empty yet');
    } else if (body?.confirm === true) {
      if (!await confirmLevel(c.env, b.id)) return fail(c, 409, 'not_counted', 'Nobody has counted this bottle yet, so there is nothing to confirm');
    } else if (isLevel(body?.level)) {
      await setLevel(c.env, b.id, body.level);
    } else {
      return fail(c, 400, 'bad_request', 'level is 0 to 4 quarters');
    }
    await seeThrough(c, followBottles(c.env, b.ingredient_id, 'owner'));
    return view(c, b.id);
  });

  // The owner said yes to marking this bottle's ingredient in or out in Bar Assistant: the countdown emptied it, or the change didn't get through before.
  app.post('/bottles/:id/stock', async c => {
    const b = await ownBottle(c);
    if (b instanceof Response) return b;
    const inStock = (await jsonBody<any>(c))?.in_stock;
    if (typeof inStock !== 'boolean') return fail(c, 400, 'bad_request', 'in_stock must be true or false');
    if (b.ingredient_id === null) return fail(c, 409, 'not_linked', 'Link the bottle to a Bar Assistant ingredient first');
    try {
      await seeThrough(c, markStock(c.env, b.ingredient_id, inStock, 'owner'));
    } catch (err) {
      return writeError(c, err);
    }
    return view(c, b.id);
  });

  // Body: the image itself.
  app.post('/bottles/:id/photo', async c => {
    const b = await ownBottle(c);
    if (b instanceof Response) return b;
    if (!c.env.PHOTOS) return fail(c, 503, 'not_configured', 'Photo storage is not set up');
    const ver = await storeBottlePhoto(c.env.PHOTOS, b.id, c.req.raw);
    if (!ver) return fail(c, 400, 'bad_photo', 'Use a JPEG, PNG, WebP, GIF or AVIF photo up to 5 MB');
    await setPhoto(c.env, b.id, ver);
    dropPhoto(c, b);
    return view(c, b.id);
  });

  app.delete('/bottles/:id/photo', async c => {
    const b = await ownBottle(c);
    if (b instanceof Response) return b;
    await setPhoto(c.env, b.id, null);
    dropPhoto(c, b);
    return view(c, b.id);
  });
}

async function ownBottle(c: C): Promise<BottleRow | Response> {
  const r = needOwner(c);
  if (r instanceof Response) return r;
  return await getBottle(c.env, c.req.param('id') ?? '') ?? fail(c, 404, 'not_found', 'Bottle not found');
}

async function view(c: C, id: string) {
  const bottle = await ownerView(c.env, id);
  return bottle ? ok(c, { bottle }) : fail(c, 404, 'not_found', 'Bottle not found');
}

// Name of the ingredient being linked, null when there is none.
async function linkName(c: C, input: BottleInput): Promise<string | null | Response> {
  if (input.ingredient_id == null) return null;
  const r = await ingredientName(c.env, input.ingredient_id);
  if ('name' in r) return r.name;
  return r.error === 'unknown_ingredient'
    ? fail(c, 400, r.error, 'That ingredient is not in Bar Assistant')
    : fail(c, 503, r.error, "Can't reach Bar Assistant, so the bottle can't be linked right now. Nothing was saved.");
}

function dropPhoto(c: C, b: BottleRow) {
  if (b.photo && c.env.PHOTOS) defer(c, deleteBottlePhoto(c.env.PHOTOS, b.id, b.photo));
}
