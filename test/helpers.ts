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
    BA_BAR: 'streeters',
    JWT_SECRET: 'test-secret-test-secret',
    OWNER_PASSWORD: 'own',
    STAFF_PASSWORD: 'stf',
    FRIEND_PASSWORD: 'frd',
    CUSTOMER_PASSWORD: 'cus',
    ALLOWED_ORIGINS: 'https://streeter.cc',
    ...overrides,
  };
}

export const SPEC_COCKTAIL = {
  slug: 'final-ward', name: 'Final Ward', description: 'Rye twist on the Last Word',
  instructions: 'Shake hard.', garnish: 'Lemon twist', glass: 'Coupe', method: 'Shake', abv: 24,
  images: [{ url: 'https://ba.test/img/final-ward.jpg' }], tags: ['sour', 'herbal'], in_bar_shelf: true,
  ingredients: [
    { name: 'Rye', amount: 22.5, units: 'ml', optional: false },
    { name: 'Green Chartreuse', amount: 22.5, units: 'ml', optional: false },
  ],
};

export const MENU = {
  data: {
    bar: { name: 'Streeters', slug: 'streeters' },
    updated_at: '2026-12-18T20:00:00Z',
    categories: [{ name: 'Tonight', items: [{ type: 'cocktail', slug: 'final-ward', name: 'Final Ward', description: null, image: null, price: null }] }],
  },
};

// Fake Bar Assistant. Set `down = true` to simulate the homelab being offline.
export function mockBa(state = { down: false }) {
  const calls: string[] = [];
  const fn = async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (state.down) return new Response('bad gateway', { status: 502 });
    const path = url.replace('https://ba.test/api', '');
    const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    if (path === '/public/bars/streeters/menu') return ok(MENU);
    if (path === '/public/bars/streeters') return ok({ data: { name: 'Streeters', images: [] } });
    if (path === '/public/bars/streeters/cocktails/final-ward') return ok({ data: SPEC_COCKTAIL });
    if (path.startsWith('/public/bars/streeters/cocktails?')) {
      return ok({ data: [SPEC_COCKTAIL], meta: { current_page: 1, last_page: 1, total: 1, filters: { collections: [{ id: 3, name: 'Seasonal Menu' }] } } });
    }
    return new Response('{}', { status: 404 });
  };
  return { fn, calls, state };
}
