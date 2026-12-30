// The bar's shopping list (owner only). Two kinds of lines:
//   b-<bottle id>  a bottle on the shelf that is below its target, or that the owner asked for anyway
//   i-<item id>    anything else: limes, or a bottle we have never had
// Low bottles are worked out on every read (bottles.ts, shortBy) and never stored, so nothing has to keep them in step.
// Tables: shopping_items, shopping_bought and bottles.target (migration 0007).
import type { Context, Hono } from 'hono';
import { type Kind, guessKind as kindFrom } from './bottle-kind';
import { photoPass } from './bottle-photos';
import {
  BRAND_MAX, MAX_SPARES, MAX_TARGET, allBottles, bottleTitle, byShelf, getBottle, guestBottle, onHand, shortBy, type BottleRow,
} from './bottles';
import { barToday } from './dates';
import type { AppEnv, Env } from './env';
import { defer, jsonBody } from './http';
import { followBottles, followUndo } from './inventory';
import { newId } from './nights';
import { fail, needOwner, ok } from './pos-routes';
import { cleanOptional, cleanText } from './text';
import { type BottleType, plain } from './unlock-engine';
import { bottleType } from './unlocks';

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = Context<AppEnv>;

// In the order a store is walked. The site has the labels (src/lib/shopping.ts there).
export const SECTIONS = ['spirits', 'liqueurs', 'wine', 'bitters', 'fresh', 'mixers', 'other'] as const;
export type Section = (typeof SECTIONS)[number];
const BOTTLED: Section[] = ['spirits', 'liqueurs', 'wine', 'bitters']; // buying one of these puts a bottle on the shelf
const LABEL_MAX = BRAND_MAX; // a bought label becomes the bottle's brand
const NOTE_MAX = 200;
const MAX_QTY = 24;
const MAX_ITEMS = 200;
const NEW_BOTTLE_ML = 750;
const SKIP_MS = 7 * 24 * 3600_000;
const BOUGHT_SHOWN_MS = 24 * 3600_000;

interface ItemRow {
  id: string;
  bottle_id: string | null;
  label: string | null;
  key: string | null;
  section: Section | null;
  ingredient_id: number | null;
  qty: number | null;
  note: string | null;
  skip_until: string | null;
  created_at: string;
}
interface BoughtRow { id: string; bottle_id: string | null; label: string; qty: number; opened: number; created: number; item: string | null; bought_at: string }

// ---- Sorting things into the store ---------------------------------------------

const KIND_SECTION: Record<string, Section> = { liqueur: 'liqueurs', amaro: 'liqueurs', fortified: 'wine', bitters: 'bitters', other: 'other' };
const TYPE_SECTION: Record<string, Section> = { spirit: 'spirits', liqueur: 'liqueurs', wine: 'wine', bitters: 'bitters' };
const FRESH = /\b(lemons?|limes?|oranges?|grapefruits?|pineapples?|yuzu|cherry|cherries|(straw|rasp|blue|black)?berr(y|ies)|apples?|peach(es)?|bananas?|cucumbers?|mint|basil|thyme|rosemary|sage|cilantro|ginger(?! (beer|ale))|jalapenos?|celery|eggs?|milk|half and half|(?<!coconut )cream(?! (of|soda)))\b/;

export function guessSection(label: string): Section {
  return TYPE_SECTION[bottleType(label, [], 0)] ?? (FRESH.test(plain(label)) ? 'fresh' : 'mixers');
}

const SECTION_TYPE: Partial<Record<Section, BottleType>> = { liqueurs: 'liqueur', wine: 'wine', bitters: 'bitters' };
/** Which shelf a bottle we only know by name stands on. */
export const guessKind = (label: string, section: Section): Kind => kindFrom(label, SECTION_TYPE[section] ?? 'spirit');

// ---- The list --------------------------------------------------------------------

const lineOf = (b: BottleRow, item: ItemRow | undefined, now: string, pass: string) => {
  const need = item?.skip_until && item.skip_until > now ? 0 : shortBy(b);
  return {
    id: `b-${b.id}`, bottle_id: b.id, label: bottleTitle(b), section: KIND_SECTION[b.kind] ?? 'spirits' as Section, kind: b.kind,
    ingredient_id: b.ingredient_id, photo: guestBottle(b, pass).photo, size_ml: b.size_ml, qty: Math.max(need, item?.qty ?? 0),
    need, have: onHand(b), level_ml: b.level_ml, target: b.target, note: item?.note ?? null,
  };
};
type Line = Omit<ReturnType<typeof lineOf>, 'bottle_id' | 'kind' | 'photo' | 'size_ml' | 'have' | 'level_ml'>
  & { bottle_id: string | null; kind: string | null; photo: string | null; size_ml: number | null; have: number | null; level_ml: number | null };

async function read(env: Env) {
  const [bottles, items, pass] = await Promise.all([
    allBottles(env), env.DB.prepare('SELECT * FROM shopping_items ORDER BY created_at, id').all<ItemRow>(), photoPass(env),
  ]);
  const now = new Date().toISOString();
  const said = new Map(items.results.filter(i => i.bottle_id).map(i => [i.bottle_id, i]));
  bottles.sort(byShelf);
  const lines: Line[] = bottles.map(b => lineOf(b, said.get(b.id), now, pass)).filter(l => l.qty > 0);
  for (const i of items.results) {
    if (i.bottle_id) continue;
    lines.push({
      id: `i-${i.id}`, bottle_id: null, label: i.label!, section: i.section ?? 'other', kind: null, ingredient_id: i.ingredient_id, photo: null,
      size_ml: null, qty: i.qty!, need: 0, have: null, level_ml: null, target: null, note: i.note,
    });
  }
  return { bottles, items: items.results, lines: lines.sort((a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section)) };
}

async function listView(env: Env) {
  const [{ bottles, lines }, bought] = await Promise.all([
    read(env),
    env.DB.prepare('SELECT * FROM shopping_bought WHERE bought_at > ? ORDER BY bought_at DESC, id LIMIT 100')
      .bind(new Date(Date.now() - BOUGHT_SHOWN_MS).toISOString()).all<BoughtRow>(),
  ]);
  return {
    lines,
    bought: bought.results.map(b => ({ id: b.id, bottle_id: b.bottle_id, label: b.label, qty: b.qty, new_bottle: !!b.created, bought_at: b.bought_at })),
    bottles: bottles.map(b => ({ id: b.id, label: bottleTitle(b), kind: b.kind, have: onHand(b), target: b.target })),
  };
}

// ---- Input -------------------------------------------------------------------------

const isQty = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_QTY;
const isSection = (v: unknown): v is Section => SECTIONS.includes(v as Section);
const itemKey = (label: string) => plain(label) || label.toLowerCase();
const view = async (c: C, extra: object = {}, status: 200 | 201 = 200) => ok(c, { ...await listView(c.env), ...extra }, status);
const FOLLOW_MS = 2500;
/** Bar Assistant follows, but the list has to work in a store with the homelab out of reach: it gets a moment, and the rest of the time after the answer. */
async function soon(c: C, follow: Promise<void>) {
  defer(c, follow);
  await Promise.race([follow, new Promise(done => { setTimeout(done, FOLLOW_MS); })]);
}
const gone = (c: C) => fail(c, 404, 'gone', 'That is no longer on the list');

/** The line in the address, with its stored row if it has one. */
async function ownLine(c: C) {
  const r = needOwner(c);
  if (r instanceof Response) return r;
  return findLine(c, c.req.param('line') ?? '');
}
async function findLine(c: C, id: string) {
  const { bottles, lines, items } = await read(c.env);
  const line = lines.find(l => l.id === id);
  return line ? {
    line, bottle: bottles.find(b => b.id === line.bottle_id) ?? null,
    item: items.find(i => (line.bottle_id ? i.bottle_id === line.bottle_id : `i-${i.id}` === id)) ?? null,
  } : gone(c);
}

// ---- Routes ------------------------------------------------------------------------

export function registerShoppingRoutes(app: Hono<AppEnv>) {
  app.get('/shopping', async c => {
    const r = needOwner(c);
    return r instanceof Response ? r : view(c);
  });

  // { label, qty?, section?, note?, ingredient_id? }. A bottle we already keep a record of goes on as that bottle.
  app.post('/shopping', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const label = cleanText(body?.label, LABEL_MAX);
    const qty = body?.qty ?? 1;
    const ingredient = body?.ingredient_id ?? null;
    if (!label) return fail(c, 400, 'bad_request', 'What do you need?');
    if (!isQty(qty)) return fail(c, 400, 'bad_request', `How many is a whole number from 1 to ${MAX_QTY}`);
    if (body.section != null && !isSection(body.section)) return fail(c, 400, 'bad_request', 'Pick a section from the list');
    if (ingredient !== null && !(Number.isInteger(ingredient) && ingredient > 0 && ingredient < 2 ** 31)) return fail(c, 400, 'bad_request', 'Unknown ingredient');
    const note = cleanOptional(body.note, NOTE_MAX);
    const { bottles, items, lines } = await read(c.env);
    const sameThing = bottles.filter(b => ingredient !== null && b.ingredient_id === ingredient);
    const bottle = bottles.find(b => itemKey(bottleTitle(b)) === itemKey(label)) ?? (sameThing.length === 1 ? sameThing[0] : undefined);
    const at = new Date().toISOString();

    if (bottle) {
      if (lines.some(l => l.bottle_id === bottle.id)) return view(c, { line: `b-${bottle.id}`, already: true });
      await c.env.DB.prepare(
        `INSERT INTO shopping_items (id, bottle_id, qty, note, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (bottle_id) DO UPDATE SET qty = excluded.qty, note = COALESCE(excluded.note, note), skip_until = NULL`,
      ).bind(newId(), bottle.id, qty, note, at).run();
      return view(c, { line: `b-${bottle.id}`, already: false }, 201);
    }
    const id = newId();
    const done = await c.env.DB.prepare(
      `INSERT INTO shopping_items (id, label, key, section, ingredient_id, qty, note, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM shopping_items) < ? ON CONFLICT (key) DO NOTHING`,
    ).bind(id, label, itemKey(label), body.section ?? guessSection(label), ingredient, qty, note, at, MAX_ITEMS).run();
    if (done.meta.changes) return view(c, { line: `i-${id}`, already: false }, 201);
    const twin = items.find(i => i.key === itemKey(label));
    return twin || items.length < MAX_ITEMS ? view(c, { line: twin ? `i-${twin.id}` : null, already: true }) : fail(c, 409, 'too_many', 'The list is full');
  });

  // { ids, target }: how many of these bottles to keep on hand, null to stop watching them.
  app.post('/shopping/targets', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const ids: unknown = body?.ids;
    const target = body?.target;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every(i => typeof i === 'string')) return fail(c, 400, 'bad_request', 'ids is a list of bottles');
    if (target !== null && !(Number.isInteger(target) && target >= 0 && target <= MAX_TARGET)) return fail(c, 400, 'bad_request', `Keep on hand is a whole number up to ${MAX_TARGET}`);
    // Not an edit of the bottle's details, so its version stays: an open form on another screen can still be saved.
    await c.env.DB.prepare('UPDATE bottles SET target = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))')
      .bind(target, new Date().toISOString(), JSON.stringify(ids)).run();
    return view(c);
  });

  // { op, line, qty? }. `op` is made up by the phone and sent again with every retry, so one tap counts once.
  app.post('/shopping/bought', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody<any>(c);
    const op = body?.op;
    if (typeof op !== 'string' || !/^[\w-]{8,64}$/.test(op)) return fail(c, 400, 'bad_request', 'op is required');
    if (body.qty !== undefined && !isQty(body.qty)) return fail(c, 400, 'bad_request', `How many is a whole number from 1 to ${MAX_QTY}`);
    if (await boughtRow(c.env, op)) return view(c);
    for (let attempt = 1; ; attempt++) {
      const found = await findLine(c, String(body.line ?? ''));
      if (found instanceof Response) return found;
      try {
        await buy(c.env, op, found, body.qty ?? found.line.qty);
        await soon(c, (async () => {
          const bought = new Date().toISOString();
          await followBottles(c.env, found.line.ingredient_id, 'shopping', true);
          // Undone while Bar Assistant was still at it: that had nothing to take back yet.
          if (!await boughtRow(c.env, op)) await followUndo(c.env, found.line.ingredient_id, bought);
        })());
        return view(c);
      } catch (err) {
        if (await boughtRow(c.env, op)) return view(c); // the same tap got in twice at once: it counted
        if (attempt === 3) throw err;
        // Someone else got it, or poured from the bottle, while this was on its way: look at the line again.
      }
    }
  });

  // Undo.
  app.delete('/shopping/bought/:id', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const row = await boughtRow(c.env, c.req.param('id'));
    if (!row) return view(c); // already undone
    const ingredient = row.item ? (JSON.parse(row.item) as ItemRow).ingredient_id : null;
    const of = row.bottle_id ? (await getBottle(c.env, row.bottle_id))?.ingredient_id ?? null : null;
    if (!await undo(c.env, row)) return fail(c, 409, 'edited', 'You filled that bottle in already. Delete it on the Bottles page instead.');
    await soon(c, followUndo(c.env, of ?? ingredient, row.bought_at));
    return view(c);
  });

  // { qty?, note?, label?, section? }. A bottle keeps its own name and section.
  app.patch('/shopping/:line', async c => {
    const found = await ownLine(c);
    if (found instanceof Response) return found;
    const { line, item } = found;
    const body = await jsonBody<any>(c);
    if (!body) return fail(c, 400, 'bad_request', 'Invalid JSON');
    if (body.qty !== undefined && !isQty(body.qty)) return fail(c, 400, 'bad_request', `How many is a whole number from 1 to ${MAX_QTY}`);
    if (body.section !== undefined && !isSection(body.section)) return fail(c, 400, 'bad_request', 'Pick a section from the list');
    const label = body.label === undefined ? line.label : cleanText(body.label, LABEL_MAX);
    if (!label) return fail(c, 400, 'bad_request', 'What do you need?');
    const note = body.note === undefined ? line.note : cleanOptional(body.note, NOTE_MAX);
    if (line.bottle_id) {
      const asked = body.qty ?? item?.qty ?? null;
      const qty = asked !== null && asked <= line.need ? null : asked; // that many are on the list by themselves
      await c.env.DB.prepare(
        `INSERT INTO shopping_items (id, bottle_id, qty, note, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (bottle_id) DO UPDATE SET qty = excluded.qty, note = excluded.note`,
      ).bind(newId(), line.bottle_id, qty, note, new Date().toISOString()).run();
    } else {
      try {
        await c.env.DB.prepare('UPDATE shopping_items SET label = ?, key = ?, section = ?, qty = ?, note = ? WHERE id = ?')
          .bind(label, itemKey(label), body.section ?? line.section, body.qty ?? line.qty, note, item!.id).run();
      } catch (err) {
        if (/UNIQUE/i.test(String(err))) return fail(c, 409, 'already', `${label} is already on the list`);
        throw err;
      }
    }
    return view(c);
  });

  // Takes a line off. A low bottle would come straight back, so that one is left alone for a week.
  app.delete('/shopping/:line', async c => {
    const found = await ownLine(c);
    if (found instanceof Response) return found;
    const { line, item } = found;
    if (line.need) {
      const at = new Date();
      await c.env.DB.prepare(
        `INSERT INTO shopping_items (id, bottle_id, skip_until, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (bottle_id) DO UPDATE SET qty = NULL, skip_until = excluded.skip_until`,
      ).bind(newId(), line.bottle_id, new Date(at.getTime() + SKIP_MS).toISOString(), at.toISOString()).run();
    } else {
      await c.env.DB.prepare('DELETE FROM shopping_items WHERE id = ?').bind(item!.id).run();
    }
    return view(c);
  });
}

// ---- Buying --------------------------------------------------------------------------

const boughtRow = (env: Env, id: string) => env.DB.prepare('SELECT * FROM shopping_bought WHERE id = ?').bind(id).first<BoughtRow>();

// One transaction: if this tap already counted, the purchase row's id is taken and none of it happens again.
async function buy(env: Env, op: string, { line, bottle, item }: { line: Line; bottle: BottleRow | null; item: ItemRow | null }, qty: number) {
  const { DB } = env;
  const at = new Date().toISOString();
  const was = item && JSON.stringify(item);
  // This first step fails, and all of it with it, when the line is no longer as it was read: a purchase must have a label.
  const steps: D1PreparedStatement[] = [bottle
    ? DB.prepare('INSERT INTO shopping_bought (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM bottles WHERE id = ? AND level_ml IS ? AND spares = ?)')
      .bind(op, bottle.id, bottle.level_ml, bottle.spares)
    : DB.prepare('INSERT INTO shopping_bought (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM shopping_items WHERE id = ? AND qty = ?)')
      .bind(op, item!.id, line.qty)];
  if (line.bottle_id) {
    steps.push(
      DB.prepare(`INSERT INTO shopping_bought (id, bottle_id, label, qty, opened, item, bought_at)
        SELECT ?, id, ?, ?, level_ml IS 0 AND spares = 0, ?, ? FROM bottles WHERE id = ?`).bind(op, line.label, qty, was, at, line.bottle_id),
      // With nothing left at all, the first one is the bottle being poured from. (SET reads the old values.)
      DB.prepare(`UPDATE bottles SET spares = MIN(?, spares + ? - (level_ml IS 0 AND spares = 0)),
          counted_at = CASE WHEN level_ml IS 0 AND spares = 0 THEN ? ELSE counted_at END,
          level_ml = CASE WHEN level_ml IS 0 AND spares = 0 THEN size_ml ELSE level_ml END, updated_at = ? WHERE id = ?`)
        .bind(MAX_SPARES, qty, at, at, line.bottle_id),
    );
  } else if (BOTTLED.includes(line.section)) {
    // A bottle we only know by name. Kept off the shelf page until the owner fills it in (see `untouched` in bottles.ts).
    const id = newId();
    steps.push(
      DB.prepare(`INSERT INTO bottles (id, brand, name, kind, size_ml, level_ml, spares, counted_at, listed, ingredient_id, ingredient_name, bought_on, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`)
        .bind(id, line.label, line.label, guessKind(line.label, line.section), NEW_BOTTLE_ML, NEW_BOTTLE_ML, qty - 1, at,
          line.ingredient_id, line.ingredient_id === null ? null : line.label, barToday(new Date(at)), at, at),
      DB.prepare('INSERT INTO shopping_bought (id, bottle_id, label, qty, opened, created, item, bought_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?)')
        .bind(op, id, line.label, qty, was, at),
    );
  } else {
    steps.push(DB.prepare('INSERT INTO shopping_bought (id, label, qty, item, bought_at) VALUES (?, ?, ?, ?, ?)').bind(op, line.label, qty, was, at));
  }
  if (item) {
    steps.push(qty >= line.qty
      ? DB.prepare('DELETE FROM shopping_items WHERE id = ?').bind(item.id)
      : DB.prepare('UPDATE shopping_items SET qty = CASE WHEN qty > ? THEN qty - ? END WHERE id = ?').bind(qty, qty, item.id));
  }
  await DB.batch(steps);
}

/** False when the bottle this purchase made was filled in since: undoing would throw that away. */
async function undo(env: Env, row: BoughtRow): Promise<boolean> {
  const { DB } = env;
  const still = 'EXISTS (SELECT 1 FROM shopping_bought WHERE id = ?)'; // two undos at once take the bottle off once
  const steps: D1PreparedStatement[] = [];
  if (row.created && row.bottle_id) {
    const b = await DB.prepare('SELECT version, photo FROM bottles WHERE id = ?').bind(row.bottle_id).first<{ version: number; photo: string | null }>();
    if (b && (b.version > 1 || b.photo)) return false;
  }
  const item = row.item ? JSON.parse(row.item) as ItemRow : null;
  if (item && (!item.bottle_id || row.bottle_id)) {
    // Before the bottle goes, and only while the purchase still counts.
    steps.push(DB.prepare(`INSERT OR REPLACE INTO shopping_items (id, bottle_id, label, key, section, ingredient_id, qty, note, skip_until, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${still}`)
      .bind(item.id, item.bottle_id, item.label, item.key, item.section, item.ingredient_id, item.qty, item.note, item.skip_until, item.created_at, row.id));
  }
  if (row.bottle_id) {
    steps.push(row.created
      ? DB.prepare(`DELETE FROM bottles WHERE id = ? AND version = 1 AND photo IS NULL AND ${still}`).bind(row.bottle_id, row.id)
      : DB.prepare(`UPDATE bottles SET spares = MAX(0, spares - ?), level_ml = CASE WHEN ? AND level_ml = size_ml THEN 0 ELSE level_ml END, updated_at = ?
          WHERE id = ? AND ${still}`).bind(row.qty - row.opened, row.opened, new Date().toISOString(), row.bottle_id, row.id));
  }
  steps.push(DB.prepare('DELETE FROM shopping_bought WHERE id = ?').bind(row.id));
  await DB.batch(steps);
  return true;
}
