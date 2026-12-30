// The stock of the whole bar, linked both ways: Bar Assistant has the list and says what is in stock, the bottles we count
// ourselves (src/bottles.ts) follow what is marked in or out, and Bar Assistant follows what is counted. Routes: inventory-routes.ts.
import { type BaIngredient, type Before, type NewIngredient, type Source, ShelfWriteError, baIngredients, baNow, createIngredient, giveBack, guestIngredients, justAlone, setInStock, takenOut, wentAlong } from './ba-shelf';
import type { Kind } from './bottle-kind';
import { suggestIngredient } from './bottle-match';
import { baPhotoPath, photoPass } from './bottle-photos';
import { type BottleRow, allBottles, bottleTitle, byShelf, finished, guestBottle, untouched } from './bottles';
import type { Env } from './env';
import { plain } from './unlock-engine';

const STOCK_FRESH_MS = 15_000; // the stock screen shows what someone just changed in Bar Assistant

interface Pick { shown: boolean | null; kind: Kind | '' | null } // '': the owner says it is not a bottle
const allPicks = async (env: Env) => new Map((await env.DB.prepare('SELECT ingredient_id AS id, shown, kind FROM shelf_picks')
  .all<{ id: number; shown: number | null; kind: Pick['kind'] }>()).results.map(p => [p.id, { shown: p.shown === null ? null : Boolean(p.shown), kind: p.kind } as Pick]));

const byIngredient = (bottles: BottleRow[]) => {
  const out = new Map<number, BottleRow[]>();
  for (const b of bottles) if (b.ingredient_id !== null) out.set(b.ingredient_id, [...(out.get(b.ingredient_id) ?? []), b]);
  return out;
};

/** Whether the bottles we keep of an ingredient say if it is on the shelf page. One off the shopping list that nobody filled in says nothing yet, unless it is finished. */
const decides = (bottles: BottleRow[] | undefined) => !!bottles?.length && (!bottles.every(untouched) || bottles.every(finished));

/** What has something more specific in stock: with a real gin there, "Gin" is no bottle of its own. */
const covered = (list: BaIngredient[]) => new Set(list.filter(i => i.in_stock).flatMap(i => i.up));

const kindNow = (i: BaIngredient, pick: Pick | undefined) => (pick?.kind === '' ? null : pick?.kind ?? i.kind);

/** Whether an ingredient we keep no bottle of is on the shelf page while it is in stock. */
function shown(i: BaIngredient, pick: Pick | undefined, above: Set<number>): boolean {
  if (pick?.shown != null) return pick.shown;
  const kind = kindNow(i, pick);
  if (kind === null) return false;
  // "Orange Liqueur" without a picture is what recipes ask for, and the real one stands next to it. A wine is often just called that.
  return !i.general || (!above.has(i.id) && (i.image !== null || kind === 'other'));
}

/** Two names with the same words are one name. One without a single Latin letter only is when it is spelled the same. */
const sameName = (s: string) => plain(s) || s.toLowerCase();

const photoOf = (i: BaIngredient, pass: string) => i.image && baPhotoPath(i.image.id, i.image.ver, pass);

// ---------------------------------------------------------------------------
// The shelf page
// ---------------------------------------------------------------------------

/** What is in stock and comes in a bottle. With Bar Assistant away for good it is only the bottles we keep ourselves. */
export async function guestShelf(env: Env, later: (job: Promise<unknown>) => void) {
  const [bottles, list, picks, pass] = await Promise.all([allBottles(env), guestIngredients(env, later), allPicks(env), photoPass(env)]);
  const known = new Map((list ?? []).map(i => [i.id, i]));
  const ours = byIngredient(bottles);
  const above = covered(list ?? []);

  const shelf = bottles.filter(b => b.listed && !finished(b) && (known.get(b.ingredient_id ?? 0)?.in_stock ?? true)).map(b => {
    const i = known.get(b.ingredient_id ?? 0);
    const g = guestBottle(b, pass);
    return { ...g, photo: g.photo ?? (i ? photoOf(i, pass) : null) };
  });
  const rest = [...known.values()].filter(i => i.in_stock && !decides(ours.get(i.id)) && shown(i, picks.get(i.id), above));
  // A bottle of ours that isn't linked yet is probably one of these: not twice, and not at all when the owner keeps it off the page.
  const unlinked = new Set(bottles.filter(b => b.ingredient_id === null).map(b => suggestIngredient(b, rest)?.id));
  const seen = new Set<string>();
  for (const i of rest) {
    if (unlinked.has(i.id)) continue;
    const pick = picks.get(i.id);
    const words = sameName(i.name).split(' ').sort().join(' '); // one bottle entered twice, as "Vida Del Maguey" and "Del Maguey Vida"
    if (seen.has(words)) continue;
    seen.add(words);
    shelf.push({ brand: '', name: i.name, kind: kindNow(i, pick) ?? 'other', style: null, abv: i.abv, photo: photoOf(i, pass) });
  }
  return shelf.sort(byShelf);
}

// ---------------------------------------------------------------------------
// The stock screen
// ---------------------------------------------------------------------------

function itemView(i: BaIngredient, x: { names: Map<number, string>; ours: Map<number, BottleRow[]>; picks: Map<number, Pick>; above: Set<number>; pass: string; owner: boolean }) {
  const bottles = x.ours.get(i.id) ?? [];
  const pick = x.picks.get(i.id);
  const own = [...bottles].sort((a, b) => Number(finished(a)) - Number(finished(b)));
  const photo = own.find(b => b.photo);
  return {
    id: i.id, name: i.name, abv: i.abv, up: i.up,
    in_stock: i.in_stock && !(bottles.length && bottles.every(finished)), // the countdown emptied it: its drinks are off already, and "in" makes it a full one
    kind: bottles[0]?.kind ?? kindNow(i, pick),
    group: i.up.length ? x.names.get(i.up[0]!) ?? null : null, // for what is not a bottle: "Juices"
    photo: photo ? guestBottle(photo, x.pass).photo : photoOf(i, x.pass),
    on_shelf: decides(bottles) ? bottles.some(b => b.listed) : shown(i, pick, x.above),
    bottles: x.owner ? own.map(b => ({ id: b.id, label: bottleTitle(b), size_ml: b.size_ml, level_ml: b.level_ml, spares: b.spares })) : null,
  };
}

async function parts(env: Env, list: BaIngredient[], owner: boolean) {
  const [bottles, picks, pass] = await Promise.all([allBottles(env), allPicks(env), photoPass(env)]);
  return { names: new Map(list.map(i => [i.id, i.name])), ours: byIngredient(bottles), picks, above: covered(list), pass, owner };
}

/** Everything Bar Assistant knows. Null when it has never been reached. */
export async function stockList(env: Env, owner: boolean) {
  const ba = await baIngredients(env, STOCK_FRESH_MS);
  if (!ba) return null;
  const x = await parts(env, ba.list, owner);
  return {
    items: ba.list.map(i => itemView(i, x)),
    checked: ba.checked,
    can_mark: !!env.BA_SHELF_TOKEN,
    can_add: owner && !!env.BA_SHELF_TOKEN,
    ba_url: owner ? env.BA_UI_URL ?? null : null,
  };
}

const UNREACHABLE = "Can't reach Bar Assistant right now. Try again in a moment.";

/** The items as they are now, for the answer to a change. */
async function itemsNow(env: Env, ids: number[], owner: boolean) {
  const ba = await baIngredients(env, 60_000);
  const x = await parts(env, ba?.list ?? [], owner);
  return ba?.list.filter(i => ids.includes(i.id)).map(i => itemView(i, x)) ?? [];
}

// ---------------------------------------------------------------------------
// In and out
// ---------------------------------------------------------------------------

/**
 * A general entry ("Gin") that is in stock goes out with the last of its bottles, or every gin drink could still be ordered.
 * Not when it was in stock without any of them before this one came in by a wrong tap (`alone`), for a name off a label, or for what isn't a bottle: simple syrup is there without the honey syrup under it.
 */
function alongWith(id: number, list: BaIngredient[], ours: Map<number, BottleRow[]>, alone: number[] = []): number[] {
  const known = new Map(list.map(i => [i.id, i]));
  const out = [id];
  if (!known.get(id)?.in_stock) return out; // it was no part of what is there
  for (const up of [...(known.get(id)?.up ?? [])].reverse()) {
    const a = known.get(up);
    if (!a?.in_stock || !a.general || a.kind === null || alone.includes(up) || (ours.get(up) ?? []).some(b => !finished(b))) continue;
    // One whose bottles are all finished is only still in stock because the countdown asks first.
    if (!list.some(i => i.in_stock && !out.includes(i.id) && i.up.includes(up) && !ours.get(i.id)?.every(finished))) out.push(up);
  }
  return out;
}

export interface Marked {
  items: Awaited<ReturnType<typeof itemsNow>>;             // everything that changed, the one that was asked for first
  bottles: 'emptied' | 'restored' | 'full' | null;         // what that meant for the bottles we count
}

/** The general entries above it that went out with the last of theirs: they are back with the first one, whichever that is. */
const backWith = async (env: Env, id: number, list: BaIngredient[]) => {
  const up = (list.find(i => i.id === id)?.up ?? []).filter(a => list.some(i => i.id === a && !i.in_stock));
  return up.length ? wentAlong(env, up) : [];
};

/** The general entries above it that are in stock with nothing under them. */
const aloneAbove = (id: number, list: BaIngredient[]) => (list.find(i => i.id === id)?.up ?? [])
  .filter(up => list.some(i => i.id === up && i.in_stock) && !list.some(i => i.in_stock && i.up.includes(up)));

/** Someone says it is there, or gone. Bar Assistant first: nothing changes here when it refuses. */
export async function markStock(env: Env, id: number, inStock: boolean, source: Source): Promise<Marked> {
  const ba = await baIngredients(env, 60_000);
  if (!ba) throw new ShelfWriteError('ba_unavailable', UNREACHABLE);
  const ours = byIngredient(await allBottles(env));
  const mine = ours.get(id) ?? [];
  let ids: number[];
  let bottles: Marked['bottles'] = null;
  if (inStock) {
    const before = (await takenOut(env, [id])).get(id);
    ids = [id, ...await backWith(env, id, ba.list)];
    await setInStock(env, ids, true, source, { alone: aloneAbove(id, ba.list) } satisfies Before);
    if (mine.length && mine.every(finished)) bottles = await giveBack(env, [id], before ? new Map([[id, before]]) : new Map()) ? 'restored' : 'full';
  } else {
    ids = alongWith(id, ba.list, ours, await justAlone(env, id));
    const full = mine.filter(b => !finished(b));
    // With next to nothing left it was no wrong tap: in again means a new bottle.
    const worthKeeping = full.some(b => b.level_ml === null || b.spares > 0 || b.level_ml > b.size_ml * 0.3);
    await setInStock(env, ids, false, source, worthKeeping ? { bottles: full.map(b => [b.id, b.level_ml, b.spares, b.counted_at]) } satisfies Before : null);
    if (full.length) {
      const at = new Date().toISOString();
      await env.DB.prepare('UPDATE bottles SET level_ml = 0, spares = 0, counted_at = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))')
        .bind(at, at, JSON.stringify(full.map(b => b.id))).run();
      bottles = 'emptied';
    }
  }
  const items = await itemsNow(env, ids, source === 'owner');
  return { items: items.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)), bottles };
}

/**
 * A bottle was counted, opened, linked or bought: Bar Assistant follows. Never throws, because the bottle itself is saved.
 * Whatever didn't get through is still there as a question on the bottles page (`offer` in bottles.ts).
 * A bottle nobody has counted says nothing. `bought`: something without a bottle record of its own was bought.
 */
export async function followBottles(env: Env, id: number | null, source: Source, bought = false): Promise<void> {
  if (id === null || !env.BA_SHELF_TOKEN) return;
  try {
    const ours = byIngredient(await allBottles(env));
    const mine = ours.get(id) ?? [];
    const has = mine.some(b => !finished(b) && (b.level_ml !== null || b.spares > 0));
    if (!has && !(mine.length ? mine.every(finished) : bought)) return;
    const want = has || !mine.length;
    const ba = await baIngredients(env);
    const now = ba?.checked && ba.list.find(i => i.id === id);
    if (!now || now.in_stock === want) return;
    await setInStock(env, want ? [id, ...await backWith(env, id, ba.list)] : alongWith(id, ba.list, ours), want, source);
  } catch (err) {
    console.error('Bar Assistant could not follow a bottle', err);
  }
}

/** A purchase was undone. What that purchase had put in stock goes out again when no bottle says otherwise. */
export async function followUndo(env: Env, id: number | null, boughtAt: string): Promise<void> {
  if (id === null) return;
  try {
    const bottles = byIngredient(await allBottles(env));
    if (bottles.has(id)) return await followBottles(env, id, 'shopping');
    const ours = await env.DB.prepare("SELECT 1 FROM stock_changes WHERE ingredient_id = ? AND in_stock = 1 AND source = 'shopping' AND at >= ?").bind(id, boughtAt).first();
    if (ours) await setInStock(env, alongWith(id, (await baIngredients(env))?.list ?? [], bottles), false, 'shopping');
  } catch (err) {
    console.error('Bar Assistant could not follow an undone purchase', err);
  }
}

// ---------------------------------------------------------------------------
// Adding, and what the shelf page shows
// ---------------------------------------------------------------------------

export type Added = { exists: Awaited<ReturnType<typeof itemsNow>>[number] }
  | { error: 'unknown_parent' }
  | { item: Awaited<ReturnType<typeof itemsNow>>[number] | null; id: number; in_stock: boolean; photo_saved: boolean };

/** Puts a new ingredient in Bar Assistant. It has no rule against the same name twice, so we look first. */
export async function addIngredient(env: Env, input: NewIngredient & { kind: Kind | null; inStock: boolean }): Promise<Added> {
  const list = await baNow(env);
  if (!list) throw new ShelfWriteError('ba_unavailable', UNREACHABLE);
  const twin = list.find(i => sameName(i.name) === sameName(input.name));
  if (twin) return { exists: itemView(twin, await parts(env, list, true)) };
  if (input.parentId !== null && !list.some(i => i.id === input.parentId)) return { error: 'unknown_parent' };

  const { id, photoSaved } = await createIngredient(env, input);
  await setPick(env, id, { shown: input.kind !== null, kind: input.kind });
  let inStock = input.inStock;
  if (inStock) {
    await setInStock(env, [id], true, 'owner').catch(err => {
      console.error('Marking a new ingredient in stock failed', err);
      inStock = false;
    });
  }
  const after = await baIngredients(env, 0);
  const item = after?.list.find(i => i.id === id);
  return { item: item ? itemView(item, await parts(env, after!.list, true)) : null, id, in_stock: inStock, photo_saved: photoSaved || !input.photo };
}

/** What isn't given stays as it is. Kind null: not a bottle. */
export async function setPick(env: Env, id: number, pick: { shown?: boolean; kind?: Kind | null }): Promise<void> {
  const shownNow = pick.shown === undefined ? null : Number(pick.shown);
  await env.DB.prepare(
    `INSERT INTO shelf_picks (ingredient_id, shown, kind, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (ingredient_id) DO UPDATE SET shown = COALESCE(excluded.shown, shown), kind = COALESCE(excluded.kind, kind), updated_at = excluded.updated_at`,
  ).bind(id, shownNow, pick.kind === null ? '' : pick.kind ?? null, new Date().toISOString()).run();
}

/** Shows an ingredient on the shelf page or keeps it off. With bottles of our own it is about those. Null: there is no such ingredient. */
export async function showOnShelf(env: Env, id: number, pick: { shown?: boolean; kind?: Kind | null }) {
  const ba = await baIngredients(env);
  if (!ba) throw new ShelfWriteError('ba_unavailable', UNREACHABLE);
  if (!ba.list.some(i => i.id === id)) return null;
  // Bottles of our own go by their own switch. Their version goes up, or a form that is still open would bring the old answer back.
  const r = await env.DB.prepare('UPDATE bottles SET listed = COALESCE(?, listed), kind = COALESCE(?, kind), version = version + 1, updated_at = ? WHERE ingredient_id = ?')
    .bind(pick.shown === undefined ? null : Number(pick.shown), pick.kind ?? null, new Date().toISOString(), id).run();
  // Kept here as well, for when that bottle is deleted. Not that it's no bottle: we have one.
  await setPick(env, id, r.meta.changes ? { shown: pick.shown, kind: pick.kind ?? undefined } : { shown: pick.shown ?? (pick.kind === undefined ? undefined : pick.kind !== null), kind: pick.kind });
  return (await itemsNow(env, [id], true))[0] ?? null;
}
