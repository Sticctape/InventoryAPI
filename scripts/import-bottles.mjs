#!/usr/bin/env node
// Copies the bottles of the old inventory Worker (bar.streeter.cc) into streeter-api, photos included.
// It only reads from the old one. Safe to run twice: a bottle that is already here is skipped, and only its
// missing photo or link is filled in.
//
//   OWNER_PASSWORD=... node scripts/import-bottles.mjs            # dry run: prints what it would do
//   OWNER_PASSWORD=... node scripts/import-bottles.mjs --write    # does it
//
// Levels are left as "not counted yet": the old catalog is a year old. Links to Bar Assistant are only made when
// the label matches an ingredient; every one is printed, and can be changed on /bottles/.
//
// Env: API_BASE (default https://streeter.cc/api/v2), OLD_BASE (default https://bar.streeter.cc/api),
// ORIGIN (default https://streeter.cc). Needs `npm install` (sharp shrinks the photos).
import sharp from 'sharp';

const API = (process.env.API_BASE || 'https://streeter.cc/api/v2').replace(/\/+$/, '');
const OLD = (process.env.OLD_BASE || 'https://bar.streeter.cc/api').replace(/\/+$/, '');
const ORIGIN = process.env.ORIGIN || 'https://streeter.cc';
const WRITE = process.argv.includes('--write');
const PHOTO_BOX = 1000; // px: tallest a bottle is ever shown, doubled for sharp screens

// The old catalog's spirit names that are called something else here.
const KIND = { cordial: 'liqueur', bitter: 'bitters', vermouth: 'fortified', whisky: 'whiskey', cognac: 'brandy' };
const KINDS = ['bourbon', 'rye', 'scotch', 'whiskey', 'gin', 'vodka', 'rum', 'tequila', 'mezcal', 'brandy', 'liqueur', 'amaro', 'fortified', 'bitters'];
// Old categories worth keeping as a style. The others were tasting notes (herbal, floral, bitter).
const STYLE = { 'single-malt': 'Single Malt', dark: 'Dark', blanco: 'Blanco', reposado: 'Reposado', anejo: 'Anejo' };

let token;
async function call(path, { method = 'GET', body } = {}) {
  const image = body instanceof Uint8Array;
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { Origin: ORIGIN, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': image ? 'image/webp' : 'application/json' } : {}) },
    body: body && (image ? body : JSON.stringify(body)),
  });
  const json = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${json?.error ?? ''}`);
  return json;
}

function convert(o) {
  const kind = KIND[o.base_spirit] ?? o.base_spirit;
  return {
    legacy_id: o.id, brand: o.brand, name: o.product_name, kind: KINDS.includes(kind) ? kind : 'other',
    style: o.style || STYLE[o.category] || null, abv: o.abv, size_ml: o.volume_ml || 750, spares: Math.max(0, (o.quantity ?? 1) - 1),
    price_cents: o.price_cents, bought_on: o.purchase_date?.slice(0, 10) || null, upc: o.upc || null, notes: o.notes || null,
  };
}

async function photo(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`photo answered ${r.status}`);
  return new Uint8Array(await sharp(await r.arrayBuffer()).rotate()
    .resize({ width: PHOTO_BOX, height: PHOTO_BOX, fit: 'inside', withoutEnlargement: true }).webp({ quality: 84 }).toBuffer());
}

if (!process.env.OWNER_PASSWORD) {
  console.error('Set OWNER_PASSWORD');
  process.exit(1);
}
token = (await call('/login', { method: 'POST', body: { password: process.env.OWNER_PASSWORD } })).token;
// Both Workers sign with the same key, so the new login also opens the old catalog.
const res = await fetch(`${OLD}/bottles`, { headers: { Origin: ORIGIN, Authorization: `Bearer ${token}` } });
if (!res.ok) throw new Error(`The old catalog answered ${res.status}`);
const { bottles: old } = await res.json();
const shelf = await call('/bottles');
const here = new Map(shelf.bottles.filter(b => b.legacy_id).map(b => [b.legacy_id, b]));
console.log(`${old.length} bottles in the old catalog, ${here.size} of them already here.${WRITE ? '' : ' Dry run: nothing is written.'}`);
if (!shelf.stock_checked) console.log("Bar Assistant can't be reached: bottles won't be linked. Run this again later to link them.");

let failed = 0;
for (const [n, o] of old.entries()) {
  const label = `[${n + 1}/${old.length}] ${o.brand} ${o.product_name}`;
  const did = [];
  try {
    let b = here.get(o.id);
    if (!WRITE) {
      console.log(`${label}: ${b ? 'already here' : `would add as ${convert(o).kind}, ${convert(o).size_ml} ml`}${o.image_url && !b?.photo ? ', with its photo' : ''}`);
      continue;
    }
    if (!b) {
      b = (await call('/bottles', { method: 'POST', body: convert(o) })).bottle;
      did.push('added');
    }
    if (!b.ingredient && b.suggestion && shelf.stock_checked) {
      b = (await call(`/bottles/${b.id}`, { method: 'PATCH', body: { version: b.version, ingredient_id: b.suggestion.id } })).bottle;
      did.push(`linked to "${b.ingredient.name}"`);
    } else if (!b.ingredient) did.push('NOT LINKED');
    if (o.image_url && !b.photo) {
      const bytes = await photo(o.image_url);
      b = (await call(`/bottles/${b.id}/photo`, { method: 'POST', body: bytes })).bottle;
      did.push(`photo ${Math.round(bytes.length / 1024)} KB`);
    }
    console.log(`${label}: ${did.join(', ') || 'nothing to do'}`);
  } catch (err) {
    failed++;
    console.log(`${label}: ${[...did, `FAILED: ${err.message}`].join(', ')}`);
  }
}
if (WRITE) {
  const { bottles } = await call('/bottles');
  const mine = bottles.filter(b => b.legacy_id);
  console.log(`\nNow here: ${mine.length} of ${old.length}, ${mine.filter(b => b.photo).length} with a photo, ${mine.filter(b => b.ingredient).length} linked.`);
}
process.exit(failed ? 1 : 0);
