// Minimal in-memory stand-ins for D1 and KV so the Hono app runs under plain Node/Vitest.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Env } from '../src/env';

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Stmt(this.db, this.sql, args); }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.args as never[])) ?? null) as T | null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.args as never[])) as T[], success: true, meta: { changes: 0 } }; }
  // Like D1: run() reports changes; a statement with RETURNING also gives its rows.
  async run<T>() { return this.runSync<T>(); }
  runSync<T>() {
    const st = this.db.prepare(this.sql);
    if (/\bRETURNING\b/i.test(this.sql) || /^\s*SELECT\b/i.test(this.sql)) {
      const results = st.all(...(this.args as never[])) as T[];
      return { success: true, results, meta: { changes: results.length } };
    }
    const r = st.run(...(this.args as never[]));
    return { success: true, results: [] as T[], meta: { changes: Number(r.changes) } };
  }
}

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  const dir = join(import.meta.dirname, '..', 'migrations');
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, f), 'utf8'));
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    // Like D1: a batch is one transaction; any failure rolls the whole batch back.
    batch: async (stmts: Stmt[]) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(s.runSync());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    raw: db,
  };
}

export function makeKV() {
  const m = new Map<string, string>();
  const key = (k: string) => { if (Buffer.byteLength(k) > 512) throw new Error('KV: key too long'); return k; }; // like the real one
  return {
    get: async (k: string) => m.get(key(k)) ?? null,
    put: async (k: string, v: string) => { m.set(key(k), v); },
    delete: async (k: string) => { m.delete(k); },
    list: async ({ prefix = '', limit = 1000 }: { prefix?: string; limit?: number } = {}) => {
      const names = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      return { keys: names.slice(0, limit).map(name => ({ name })), list_complete: names.length <= limit };
    },
    map: m,
  };
}

// In-memory R2 bucket: get / put / list / delete, enough for the photo proxy.
export function makeR2() {
  const m = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  return {
    get: async (k: string) => {
      const o = m.get(k);
      if (!o) return null;
      return { arrayBuffer: async () => o.bytes.slice().buffer, httpMetadata: { contentType: o.contentType } };
    },
    put: async (k: string, v: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => {
      m.set(k, { bytes: new Uint8Array(v), contentType: opts?.httpMetadata?.contentType });
    },
    list: async ({ prefix = '' }: { prefix?: string } = {}) => ({
      objects: [...m.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })),
      truncated: false,
    }),
    delete: async (keys: string | string[]) => { for (const k of [keys].flat()) m.delete(k); },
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
  instructions: 'Shake hard.', garnish: 'Lemon twist', glass: { id: 1, name: 'Coupe' }, method: { id: 1, name: 'Shake', dilution_percentage: 25 }, abv: 24,
  images: [{ id: 9, file_path: 'cocktails/1/final-ward.jpg', url: 'https://ba.test/uploads/cocktails/1/final-ward.jpg', thumb_url: '/api/images/9/thumb', placeholder_hash: 'HBkSHYSIeHiPiHh8eJd4eTN0EEQG', sort: 1 }], tags: [{ id: 1, name: 'sour' }, { id: 2, name: 'herbal' }], in_bar_shelf: true,
  ingredients: [
    { ingredient: { id: 7, name: 'Rye' }, amount: 22.5, units: 'ml', optional: false },
    { ingredient: { id: 8, name: 'Green Chartreuse' }, amount: 22.5, units: 'ml', optional: false },
  ],
};
export const OTHER_BAR_COCKTAIL = { ...SPEC_COCKTAIL, id: 150, bar_id: 2, slug: 'secret-2', images: [{ id: 77, file_path: 'cocktails/2/secret.jpg', url: 'https://ba.test/uploads/cocktails/2/secret.jpg', sort: 1 }] };

// Smallest byte strings that pass the photo proxy's magic-number check.
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3]);
export const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 8, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2]);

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
export function mockBa(state: { down: boolean; photoBody?: Uint8Array | string; photoStatus?: number } = { down: false }) {
  const calls: string[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const h = new Headers(init?.headers);
    if (h.get('Authorization') !== 'Bearer ba-token' || h.get('Bar-Assistant-Bar-Id') !== '1') {
      return new Response('{"message":"Unauthenticated."}', { status: 401 });
    }
    if (state.down) return new Response('bad gateway', { status: 502 });
    if (url === 'https://ba.test/uploads/cocktails/1/final-ward.jpg' || url === 'https://ba.test/uploads/cocktails/2/secret.jpg') {
      return new Response(state.photoBody ?? JPEG, { status: state.photoStatus ?? 200, headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (url === 'https://ba.test/api/images/9/thumb' || url === 'https://ba.test/api/images/77/thumb') {
      return new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } });
    }
    const path = url.replace('https://ba.test/api', '');
    const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    if (path === '/menu?bar_id=1') return ok(MENU);
    if (path === '/bars/1') return ok({ data: { name: 'Streeters', invite_code: 'SECRET', search_token: 'SECRET' } });
    if (path.startsWith('/cocktails/42?') || path.startsWith('/cocktails/final-ward-1?')) return ok({ data: SPEC_COCKTAIL });
    if (path.startsWith('/cocktails/150?') || path.startsWith('/cocktails/secret-2?')) return ok({ data: OTHER_BAR_COCKTAIL });
    if (path.startsWith('/ingredients?')) {
      const data = SPEC_COCKTAIL.ingredients.map(i => ({ ...i.ingredient, in_bar_shelf: true, strength: 40, materialized_path: null, ingredient_parts: [] }));
      return ok({ data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    if (path.startsWith('/cocktails?')) {
      // The list endpoint is scoped to the Bar-Assistant-Bar-Id bar (1), like the real one.
      const id = new URL(url).searchParams.get('filter[id]');
      const data = id && !id.split('|').includes('42') ? [] : [SPEC_COCKTAIL];
      return ok({ data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    return new Response('{}', { status: 404 });
  };
  return { fn, calls, state };
}
