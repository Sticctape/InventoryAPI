// The stock screen: everything Bar Assistant knows, in or out. The owner and staff mark things, only the owner adds.
import type { Context, Hono } from 'hono';
import { ShelfWriteError } from './ba-shelf';
import { KINDS, NAME_MAX } from './bottles';
import type { Kind } from './bottle-kind';
import type { AppEnv } from './env';
import { jsonBody, seeThrough } from './http';
import { addIngredient, markStock, showOnShelf, stockList } from './inventory';
import { sniffImageType } from './photos';
import { fail, needOwner, needStaff, ok } from './pos-routes';
import { cleanText } from './text';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;

const MAX_PHOTO_CHARS = 4 * 1024 * 1024; // the site makes it a lot smaller first

/** The answer to a change Bar Assistant didn't take. Anything else is a fault of ours. */
export function writeError(c: C, err: unknown) {
  if (!(err instanceof ShelfWriteError)) throw err;
  return fail(c, { ba_forbidden: 502, unknown_ingredient: 404, not_configured: 503, ba_unavailable: 503 }[err.code], err.code, err.message);
}

const isKind = (v: unknown): v is Kind | null => v === null || KINDS.includes(v as Kind);
const idOf = (c: C) => (/^\d{1,9}$/.test(c.req.param('id') ?? '') ? Number(c.req.param('id')) : 0);

/** The type a picture says it is doesn't count, only what is in it. Null when it is no picture. */
function pictureOf(v: unknown): string | null {
  const m = typeof v === 'string' && v.length <= MAX_PHOTO_CHARS ? /^data:[\w/+.-]*;base64,([A-Za-z0-9+/]+={0,2})$/.exec(v) : null;
  if (!m) return null;
  try {
    const type = sniffImageType(Uint8Array.from(atob(m[1]!.slice(0, 64)), ch => ch.charCodeAt(0)));
    return type && `data:${type};base64,${m[1]}`;
  } catch {
    return null;
  }
}

export function registerInventoryRoutes(app: Hono<AppEnv>) {
  app.get('/stock', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const list = await stockList(c.env, r === 'owner');
    return list ? ok(c, list) : fail(c, 503, 'library_unavailable', "Can't reach Bar Assistant right now");
  });

  // { name, kind, abv?, parent_id?, in_stock?, photo? }. `kind` null: not a bottle. `photo` is a data: address.
  app.post('/stock', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const name = cleanText(body?.name, NAME_MAX);
    if (!name) return fail(c, 400, 'bad_request', 'What is it called?');
    if (body.kind === undefined || !isKind(body.kind)) return fail(c, 400, 'bad_request', 'Pick what it is from the list');
    const abv = body.abv ?? null;
    if (abv !== null && !(typeof abv === 'number' && abv >= 0 && abv <= 100)) return fail(c, 400, 'bad_request', 'ABV is a number from 0 to 100');
    const parentId = body.parent_id ?? null;
    if (parentId !== null && !(Number.isInteger(parentId) && parentId > 0)) return fail(c, 400, 'bad_request', 'Pick what it counts as from the list');
    const inStock = body.in_stock ?? true;
    if (typeof inStock !== 'boolean') return fail(c, 400, 'bad_request', 'in_stock must be true or false');
    const photo = body.photo == null ? null : pictureOf(body.photo);
    if (body.photo != null && !photo) return fail(c, 400, 'bad_photo', "That photo can't be used. Try another one, or add the ingredient without it.");
    try {
      const added = await seeThrough(c, addIngredient(c.env, { name, kind: body.kind, abv, parentId, inStock, photo }));
      if ('exists' in added) return fail(c, 409, 'exists', `${added.exists.name} is in Bar Assistant already`, { item: added.exists });
      if ('error' in added) return fail(c, 400, added.error, 'What it counts as is not in Bar Assistant any more. Pick something else.');
      return ok(c, added, 201);
    } catch (err) {
      return writeError(c, err);
    }
  });

  // { in_stock }. Answers with everything that changed: a general entry goes out with its last bottle.
  app.post('/stock/:id', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const inStock = (await jsonBody<any>(c))?.in_stock;
    if (typeof inStock !== 'boolean') return fail(c, 400, 'bad_request', 'in_stock must be true or false');
    if (!idOf(c)) return fail(c, 404, 'unknown_ingredient', 'There is no such ingredient');
    try {
      return ok(c, await seeThrough(c, markStock(c.env, idOf(c), inStock, r === 'owner' ? 'owner' : 'staff')));
    } catch (err) {
      return writeError(c, err);
    }
  });

  // { shown?, kind? }: whether guests see it on the shelf page while it is in stock, and among what.
  app.post('/stock/:id/shelf', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const { shown, kind } = body ?? {};
    if ((shown === undefined && kind === undefined) || (shown !== undefined && typeof shown !== 'boolean') || (kind !== undefined && !isKind(kind))) {
      return fail(c, 400, 'bad_request', 'Say whether it is shown, or what it is');
    }
    try {
      const item = await showOnShelf(c.env, idOf(c), { shown, kind });
      return item ? ok(c, { item }) : fail(c, 404, 'unknown_ingredient', 'There is no such ingredient');
    } catch (err) {
      return writeError(c, err);
    }
  });
}
