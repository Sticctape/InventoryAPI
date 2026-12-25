// Which bottle adds the most of our own cocktails. Pure set math over Bar Assistant data: no requests here.
// Bar Assistant's own /recommend counts every cocktail that uses an ingredient, even when three others are missing,
// so this follows its "can we make it" rules instead (v6: EloquentShelfCocktailQueryRepository) and only counts drinks
// a bottle really completes. A recipe line is met by the ingredient itself, a listed substitute, anything more
// specific below it (unless the line says exactly this one), or something we can make because all its parts are here.

export type BottleType = 'spirit' | 'liqueur' | 'wine' | 'bitters' | 'other';
export const BOTTLE_TYPES: BottleType[] = ['spirit', 'liqueur', 'wine', 'bitters', 'other'];

export interface BarIngredient {
  id: number;
  name: string;
  type: BottleType;
  /** Every broader ingredient above it: London dry gin -> [Gin, Spirits]. */
  ancestors: number[];
  /** What it is made from, when it is something you make (honey syrup -> honey). */
  parts: number[];
  inStock: boolean;
}
export interface BarNeed { id: number; exact: boolean; subs: number[] }
/** makeable: Bar Assistant already says the shelf covers it. */
export interface BarDrink { slug: string; name: string; needs: BarNeed[]; makeable?: boolean }

export interface Bottle {
  key: string;
  label: string;
  type: BottleType | null;
  /** On the shelf under nearly the same name ("Maraschino Liqueur" for "Maraschino"): maybe the same bottle entered twice. */
  similar?: string;
}
export interface Unlock { slug: string; pick_up: string[] }
export interface BottleUnlock extends Bottle { unlocks: number; drinks: Unlock[] }
export interface PairUnlock { bottles: Bottle[]; unlocks: number; only_together: number; drinks: Unlock[] }
export interface StepUnlock extends BottleUnlock { running_total: number }
export interface Report {
  drinks_total: number;
  makeable_now: number;
  singles: BottleUnlock[];
  pairs: PairUnlock[];
  next_three: StepUnlock[];
}
export interface Options { hide?: string[]; types?: BottleType[] | null; groceries?: boolean; limit?: number; pairLimit?: number }

// One thing a drink still lacks: any one of these sets of purchases covers it.
type Missing = number[][];
interface Short { drink: number; missing: Missing[]; pickUp: string[] }

const HOMEMADE = /\b(infused|infusion|homemade|house-?made)\b/i; // made at home, so never a bottle to buy
const PAIRS_TRIED = 60; // pairs extended to a third bottle

export class BarEngine {
  private byId = new Map<number, BarIngredient>();
  private below = new Map<number, number[]>(); // ingredient -> everything more specific
  private stock: Set<number>;

  constructor(ingredients: BarIngredient[], private drinks: BarDrink[]) {
    for (const i of ingredients) this.byId.set(i.id, i);
    for (const i of ingredients) for (const a of i.ancestors) this.below.set(a, [...(this.below.get(a) ?? []), i.id]);
    this.stock = new Set(ingredients.filter(i => i.inStock).map(i => i.id));
  }

  /** Every ingredient id that is accepted for this line of a recipe. */
  private accepts(n: BarNeed): number[] {
    return [...new Set([n.id, ...n.subs, ...(n.exact ? [] : this.below.get(n.id) ?? [])])];
  }

  /** null when the shelf already covers the line. */
  private missing(n: BarNeed): Missing | null {
    const ways: Missing = [];
    for (const id of this.accepts(n)) {
      if (this.stock.has(id)) return null;
      ways.push([id]);
      const parts = this.byId.get(id)?.parts ?? [];
      if (parts.length) {
        const buy = parts.filter(p => !this.stock.has(p));
        if (!buy.length) return null; // everything to make it is here
        ways.push(buy);
      }
    }
    return ways;
  }

  private start(groceries: boolean) {
    const short: Short[] = [];
    let makeable = 0;
    this.drinks.forEach((d, drink) => {
      if (d.makeable) { makeable++; return; }
      const missing: Missing[] = [];
      const pickUp: string[] = [];
      for (const n of d.needs) {
        const m = this.missing(n);
        if (!m) continue;
        if (groceries && this.byId.get(n.id)?.type === 'other') pickUp.push(this.byId.get(n.id)!.name);
        else missing.push(m);
      }
      if (missing.length) short.push({ drink, missing, pickUp });
      else makeable++;
    });
    return { short, makeable };
  }

  /** What is still short after buying one more bottle, and the drinks it completed. */
  private buy(short: Short[], id: number) {
    const left: Short[] = [];
    const gained: Short[] = [];
    for (const s of short) {
      const missing: Missing[] = [];
      for (const ways of s.missing) {
        const rest = ways.map(w => w.filter(x => x !== id));
        if (rest.every(w => w.length)) missing.push(rest);
      }
      (missing.length ? left : gained).push({ ...s, missing });
    }
    return { left, gained };
  }

  /** Per bottle, the drinks it completes on its own. */
  private solo(short: Short[], allowed: Set<number>) {
    const out = new Map<number, Set<number>>();
    for (const s of short) {
      const [first, ...rest] = s.missing.map(ways => new Set(ways.filter(w => w.length === 1).map(w => w[0]!)));
      for (const id of first!) {
        if (allowed.has(id) && rest.every(r => r.has(id))) out.set(id, (out.get(id) ?? new Set()).add(s.drink));
      }
    }
    return out;
  }

  /** Per pair, the drinks that need both. */
  private together(short: Short[], allowed: Set<number>) {
    const out = new Map<string, Set<number>>();
    for (const s of short) {
      const ids = [...new Set(s.missing.flat(2))].filter(id => allowed.has(id)).sort((a, b) => a - b);
      const covers = (set: number[]) => s.missing.every(ways => ways.some(w => w.every(x => set.includes(x))));
      const open = ids.filter(id => !covers([id]));
      open.forEach((a, i) => {
        for (const b of open.slice(i + 1)) if (covers([a, b])) out.set(`${a}+${b}`, (out.get(`${a}+${b}`) ?? new Set()).add(s.drink));
      });
    }
    return out;
  }

  /**
   * Bottles worth suggesting: only ones a recipe names (or that go into one it names), never something we make
   * ourselves, and one per family: the broad name ("Sweet vermouth"), unless a more specific one adds more.
   */
  private candidates(short: Short[], o: Options) {
    const hide = new Set(o.hide ?? []);
    const named = new Set<number>();
    for (const s of short) {
      for (const n of this.drinks[s.drink]!.needs) {
        if (!this.missing(n)) continue;
        for (const id of [n.id, ...n.subs]) {
          const parts = this.byId.get(id)?.parts ?? [];
          for (const x of parts.length ? parts : [id]) if (!this.stock.has(x)) named.add(x);
        }
      }
    }
    const ok = [...named].filter(id => {
      const i = this.byId.get(id);
      return i && !HOMEMADE.test(i.name) && !hide.has(String(id)) && (!o.types?.length || o.types.includes(i.type));
    });
    const covers = new Map(ok.map(id => [id, new Set<string>()]));
    short.forEach((s, x) => s.missing.forEach((ways, y) => ways.forEach((w, z) => {
      for (const id of w) covers.get(id)?.add(w.length === 1 ? `${x}.${y}` : `${x}.${y}.${z}`);
    })));
    const within = (a: number, b: number) => [...covers.get(a)!].every(k => covers.get(b)!.has(k));
    return new Set(ok.filter(id => !ok.some(other => {
      if (this.byId.get(other)!.ancestors.includes(id)) return within(id, other) && !within(other, id);
      return this.byId.get(id)!.ancestors.includes(other) && within(id, other);
    })));
  }

  private bottle(id: number): Bottle {
    const i = this.byId.get(id)!;
    const name = bareName(i.name);
    const similar = i.inStock || !name ? undefined
      : [...this.byId.values()].find(o => o.inStock && o.type === i.type && bareName(o.name) === name)?.name;
    return { key: String(id), label: i.name, type: i.type, ...(similar ? { similar } : {}) };
  }

  private list(ids: Iterable<number>, short: Short[]): Unlock[] {
    const picked = new Set(ids);
    return short.filter(s => picked.has(s.drink))
      .sort((a, b) => a.pickUp.length - b.pickUp.length || this.drinks[a.drink]!.name.localeCompare(this.drinks[b.drink]!.name))
      .map(s => ({ slug: this.drinks[s.drink]!.slug, pick_up: s.pickUp }));
  }

  report(o: Options = {}): Report {
    const { short, makeable } = this.start(!!o.groceries);
    const allowed = this.candidates(short, o);
    const solo = this.solo(short, allowed);
    const both = this.together(short, allowed);
    // Ties: the bottle that also leaves more drinks one bottle short goes first, then by name.
    const near = new Map<number, number>();
    for (const [pair, d] of both) for (const id of pair.split('+').map(Number)) near.set(id, (near.get(id) ?? 0) + d.size);
    const label = (id: number) => this.byId.get(id)!.name;
    const order = [...solo.keys()].sort((a, b) => solo.get(b)!.size - solo.get(a)!.size
      || (near.get(b) ?? 0) - (near.get(a) ?? 0) || label(a).localeCompare(label(b)));

    // A bottle that adds nothing by itself is not in `order`: it comes after the ones that do.
    const rank = (id: number) => (order.indexOf(id) + 1) || order.length + 1;

    const pool = new Set(both.keys());
    order.slice(0, 40).forEach((a, i) => { for (const b of order.slice(i + 1, 40)) pool.add(a < b ? `${a}+${b}` : `${b}+${a}`); });
    const pairs = [...pool].map(key => {
      const ids = key.split('+').map(Number);
      const [a, b] = ids as [number, number];
      return { ids, drinks: new Set([...solo.get(a) ?? [], ...solo.get(b) ?? [], ...both.get(key) ?? []]), only: both.get(key)?.size ?? 0 };
    }).sort((x, y) => y.drinks.size - x.drinks.size || y.only - x.only || x.ids.map(label).join().localeCompare(y.ids.map(label).join()));

    return {
      drinks_total: this.drinks.length,
      makeable_now: makeable,
      singles: order.slice(0, o.limit ?? 25).map(id => ({ ...this.bottle(id), unlocks: solo.get(id)!.size, drinks: this.list(solo.get(id)!, short) })),
      pairs: pairs.slice(0, o.pairLimit ?? 10).map(p => ({
        bottles: p.ids.sort((a, b) => rank(a) - rank(b)).map(id => this.bottle(id)),
        unlocks: p.drinks.size, only_together: p.only, drinks: this.list(p.drinks, short),
      })),
      next_three: this.nextThree(short, allowed, pairs.length ? pairs.slice(0, PAIRS_TRIED).map(p => p.ids) : order.slice(0, 1).map(id => [id])),
    };
  }

  /** The three bottles that add the most between them, in the order that pays off soonest. */
  private nextThree(short: Short[], allowed: Set<number>, starts: number[][]): StepUnlock[] {
    let best: { total: number; first: number; ids: number[] } | null = null;
    for (const ids of starts) {
      let left = short;
      for (const id of ids) left = this.buy(left, id).left;
      const first = short.length - left.length;
      let third: [number, number] | null = null;
      for (const [id, d] of this.solo(left, allowed)) if (!third || d.size > third[1]) third = [id, d.size];
      const total = first + (third?.[1] ?? 0);
      if (!best || total > best.total || (total === best.total && first > best.first)) best = { total, first, ids: third ? [...ids, third[0]] : ids };
    }
    const out: StepUnlock[] = [];
    let left = short;
    let running_total = 0;
    const todo = [...best?.ids ?? []];
    while (todo.length) {
      const next = todo.map(id => ({ id, ...this.buy(left, id) })).sort((a, b) => b.gained.length - a.gained.length)[0]!;
      todo.splice(todo.indexOf(next.id), 1);
      left = next.left;
      running_total += next.gained.length;
      out.push({ ...this.bottle(next.id), unlocks: next.gained.length, running_total, drinks: this.list(next.gained.map(s => s.drink), next.gained) });
    }
    return out;
  }

  /** The ingredient a typed name means: exact, else the closest name that has every word. */
  find(asked: string): BarIngredient | null {
    const want = plain(asked);
    if (!want) return null;
    const words = want.split(' ');
    const hits = [...this.byId.values()].filter(i => { const have = plain(i.name).split(' '); return words.every(w => have.includes(w)); });
    return hits.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))[0] ?? null;
  }

  whatIf(i: BarIngredient, groceries = false) {
    const { gained } = this.buy(this.start(groceries).short, i.id);
    return { ...this.bottle(i.id), on_shelf: i.inStock, unlocks: gained.length, drinks: this.list(gained.map(s => s.drink), gained) };
  }

  /** Bottles we don't have, for the "what if" suggestions. */
  missingNames(): string[] {
    return [...this.byId.values()].filter(i => !i.inStock && i.type !== 'other').map(i => i.name).sort((a, b) => a.localeCompare(b));
  }
}

/** "Crème de Cacao (white)" -> "creme de cacao white" */
export const plain = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** "Maraschino Liqueur" and "Maraschino" are most likely the same bottle. */
const bareName = (s: string) => plain(s).split(' ').filter(w => !['liqueur', 'cordial', 'amaro', 'the'].includes(w)).join(' ');
