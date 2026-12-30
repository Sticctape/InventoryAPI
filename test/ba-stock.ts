// Bar Assistant 6.17 as far as stock goes: ingredients in a tree, which are in, adding one, pictures. Read from its source.
import { expect } from 'vitest';
import { WEBP } from './helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface Ing { name: string; in: boolean; up?: number; strength?: number; image?: number }

export function fakeStock(ingredients: [number, Ing][]) {
  const fake = {
    all: new Map(ingredients),
    down: false,
    refuse: null as number | null,        // status it answers changes with
    refusePhotos: false,
    slow: null as (() => Promise<void>) | null, // between reading its stock and writing it back
    writes: [] as { path: string; token: string | null; body: any }[],
    reads: 0,
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = new URL(String(input));
      if (fake.down) throw new TypeError('offline');
      const h = new Headers(init?.headers);
      expect(h.get('Bar-Assistant-Bar-Id')).toBe('1');
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        fake.writes.push({ path: url.pathname, token: h.get('Authorization'), body });
        if (fake.refuse) return new Response('{}', { status: fake.refuse });
        if (url.pathname === '/api/images') return fake.refusePhotos ? new Response('{}', { status: 500 }) : Response.json({ data: [{ id: 501 }] }, { status: 201 });
        if (url.pathname === '/api/ingredients') {
          const id = Math.max(...fake.all.keys()) + 1;
          fake.all.set(id, { name: body.name, in: false, strength: body.strength, up: body.parent_ingredient_id, image: body.images?.[0] });
          return new Response('', { status: 201, headers: { Location: `/api/ingredients/${id}` } });
        }
        if (body.ingredients.some((id: number) => !fake.all.has(id))) return new Response('{}', { status: 422 });
        // It reads its whole stock, changes that and writes all of it back.
        const stock = new Set([...fake.all].filter(([, i]) => i.in).map(([id]) => id));
        await fake.slow?.();
        for (const id of body.ingredients) if (url.pathname.endsWith('batch-store')) stock.add(id); else stock.delete(id);
        for (const [id, i] of fake.all) i.in = stock.has(id);
        return new Response(null, { status: 204 });
      }
      expect(h.get('Authorization')).toBe('Bearer ba-token');
      if (/^\/api\/images\/\d+\/thumb$/.test(url.pathname)) return new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } });
      if (url.pathname === '/api/cocktails') return Response.json({ data: [], meta: { last_page: 1 } });
      expect(url.pathname).toBe('/api/ingredients');
      fake.reads++;
      const path = (id: number): string => { const up = fake.all.get(id)?.up; return up ? `${path(up)}${up}/` : ''; };
      const rows = [...fake.all].map(([id, i]) => ({
        id, slug: `${id}`, name: i.name, strength: i.strength ?? 0, in_bar_shelf: i.in, materialized_path: path(id) || null, ingredient_parts: [],
        images: i.image ? [{ id: i.image, file_path: `ingredients/1/${i.image}.png`, placeholder_hash: 'x' }] : [], description: 'Private note',
      }));
      const page = Number(url.searchParams.get('page'));
      // Two per page, so reading every page is part of every test.
      return Response.json({ data: rows.slice((page - 1) * 2, page * 2), meta: { last_page: Math.max(1, Math.ceil(rows.length / 2)) } });
    },
  };
  return fake;
}
