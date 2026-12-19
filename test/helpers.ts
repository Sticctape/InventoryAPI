// Minimal in-memory stand-ins for D1 and KV so the Hono app runs under plain Node/Vitest.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Env } from '../src/env';

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Stmt(this.db, this.sql, args); }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.args as never[])) ?? null) as T | null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.args as never[])) as T[] }; }
  async run() { this.db.prepare(this.sql).run(...(this.args as never[])); return { success: true }; }
}

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  const dir = join(import.meta.dirname, '..', 'migrations');
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, f), 'utf8'));
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => { for (const s of stmts) await s.run(); return []; },
    raw: db,
  };
}

export function makeKV() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => { m.set(k, v); },
    delete: async (k: string) => { m.delete(k); },
    map: m,
  };
}

export function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: makeD1() as unknown as D1Database,
    CACHE: makeKV() as unknown as KVNamespace,
    BA_URL: 'https://ba.test',
    BA_BAR: '1',
    BA_TOKEN: 'ba-token',
    JWT_SECRET: 'test-secret-test-secret',
    OWNER_PASSWORD: 'own',
    STAFF_PASSWORD: 'stf',
    FRIEND_PASSWORD: 'frd',
    CUSTOMER_PASSWORD: 'cus',
    ALLOWED_ORIGINS: 'https://streeter.cc',
    ...overrides,
  };
}

// Shapes follow Bar Assistant v6 authenticated resources (CocktailResource, MenuResource).
export const SPEC_COCKTAIL = {
  id: 42, bar_id: 1, slug: 'final-ward-1', name: 'Final Ward', description: 'Rye twist on the Last Word',
  instructions: 'Shake hard.', garnish: 'Lemon twist', glass: { id: 1, name: 'Coupe' }, method: { id: 1, name: 'Shake' }, abv: 24,
  images: [{ url: 'https://ba.test/img/final-ward.jpg' }], tags: [{ id: 1, name: 'sour' }, { id: 2, name: 'herbal' }], in_bar_shelf: true,
  ingredients: [
    { ingredient: { id: 7, name: 'Rye' }, amount: 22.5, units: 'ml', optional: false },
    { ingredient: { id: 8, name: 'Green Chartreuse' }, amount: 22.5, units: 'ml', optional: false },
  ],
};
export const OTHER_BAR_COCKTAIL = { ...SPEC_COCKTAIL, id: 150, bar_id: 2, slug: 'secret-2' };

export const MENU = {
  data: {
    updated_at: '2026-12-18T20:00:00Z',
    categories: [
      { name: 'Tonight', is_enabled: true, items: [
        { id: 42, type: 'cocktail', name: 'Final Ward', is_bar_inventory_aware: true, in_shelf: true },
        { id: 43, type: 'cocktail', name: 'Out Of Stock', is_bar_inventory_aware: true, in_shelf: false },
      ] },
      { name: 'Hidden', is_enabled: false, items: [{ id: 42, type: 'cocktail', name: 'Final Ward' }] },
    ],
  },
};

// Fake Bar Assistant. Set `down = true` to simulate the homelab being offline.
export function mockBa(state = { down: false }) {
  const calls: string[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const h = new Headers(init?.headers);
    if (h.get('Authorization') !== 'Bearer ba-token' || h.get('Bar-Assistant-Bar-Id') !== '1') {
      return new Response('{"message":"Unauthenticated."}', { status: 401 });
    }
    if (state.down) return new Response('bad gateway', { status: 502 });
    const path = url.replace('https://ba.test/api', '');
    const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    if (path === '/menu?bar_id=1') return ok(MENU);
    if (path === '/bars/1') return ok({ data: { name: 'Streeters', invite_code: 'SECRET', search_token: 'SECRET' } });
    if (path.startsWith('/cocktails/42?') || path.startsWith('/cocktails/final-ward-1?')) return ok({ data: SPEC_COCKTAIL });
    if (path.startsWith('/cocktails/150?') || path.startsWith('/cocktails/secret-2?')) return ok({ data: OTHER_BAR_COCKTAIL });
    if (path.startsWith('/cocktails?')) return ok({ data: [SPEC_COCKTAIL], meta: { current_page: 1, last_page: 1, total: 1 } });
    return new Response('{}', { status: 404 });
  };
  return { fn, calls, state };
}
