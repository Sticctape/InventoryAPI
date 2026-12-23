#!/usr/bin/env node
// Copies the bottles of the old inventory Worker's database into streeter-api, photos included.
// It only reads from the old one. Safe to run twice: a bottle that is already here is skipped, or gets its
// missing photo. Uses wrangler's login (`npx wrangler login`), no site password. Needs `npm install`.
//
//   node scripts/import-bottles.mjs            # dry run: prints what it would do
//   node scripts/import-bottles.mjs --write    # does it
//
// Levels are left as "not counted yet": the old catalog is a year old. Links to Bar Assistant are left to the
// owner too: /bottles/ suggests one per bottle, one tap each.
// For tests: --local writes to `wrangler dev`'s storage, OLD_JSON reads the old rows from a file.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const OLD_DB = 'streetersdistillery_inventory';
const DB = 'streeter-api';
const BUCKET = 'streeter-photos';
const WRITE = process.argv.includes('--write');
const WHERE = process.argv.includes('--local') ? '--local' : '--remote';
const PHOTO_BOX = 1000; // px: tallest a bottle is ever shown, doubled for sharp screens
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

// The old catalog's spirit names that are called something else here.
const KIND = { cordial: 'liqueur', bitter: 'bitters', vermouth: 'fortified', whisky: 'whiskey', cognac: 'brandy' };
const KINDS = ['bourbon', 'rye', 'scotch', 'whiskey', 'gin', 'vodka', 'rum', 'tequila', 'mezcal', 'brandy', 'liqueur', 'amaro', 'fortified', 'bitters'];
// Old categories worth keeping as a style. The others were tasting notes (herbal, floral, bitter).
const STYLE = { 'single-malt': 'Single Malt', dark: 'Dark', blanco: 'Blanco', reposado: 'Reposado', anejo: 'Anejo' };

const wrangler = (...args) => execFileSync(process.execPath, [WRANGLER, ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sql = (db, command) => JSON.parse(wrangler('d1', 'execute', db, WHERE, '--json', '--command', command))[0].results;
const lit = v => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const hex = bytes => randomBytes(bytes).toString('hex').toUpperCase();

function convert(o) {
  const kind = KIND[o.base_spirit] ?? o.base_spirit;
  return {
    legacy_id: o.id, brand: o.brand.trim(), name: o.product_name.trim(), kind: KINDS.includes(kind) ? kind : 'other',
    style: o.style || STYLE[o.category] || null, abv: o.abv ?? null, size_ml: o.volume_ml || 750, spares: Math.max(0, (o.quantity ?? 1) - 1),
    price_cents: o.price_cents ?? null, bought_on: o.purchase_date?.slice(0, 10) || null, upc: o.upc || null, notes: o.notes || null,
  };
}

const tmp = mkdtempSync(join(tmpdir(), 'bottles-'));
/** Shrinks the old photo, stores it for bottle `id` and returns its version. */
async function copyPhoto(url, id) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`the photo answered ${r.status}`);
  const bytes = await sharp(await r.arrayBuffer()).rotate()
    .resize({ width: PHOTO_BOX, height: PHOTO_BOX, fit: 'inside', withoutEnlargement: true }).webp({ quality: 84 }).toBuffer();
  const file = join(tmp, `${id}.webp`);
  writeFileSync(file, bytes);
  const ver = hex(4);
  wrangler('r2', 'object', 'put', `${BUCKET}/bottles/${id}/${ver}`, WHERE, '--file', file, '--content-type', 'image/webp');
  return { ver, kb: Math.round(bytes.length / 1024) };
}

let failed = 0;
try {
  const old = process.env.OLD_JSON ? JSON.parse(readFileSync(process.env.OLD_JSON, 'utf8')) : sql(OLD_DB, 'SELECT * FROM bottles ORDER BY brand, product_name');
  const here = new Map(sql(DB, 'SELECT id, legacy_id, photo FROM bottles WHERE legacy_id IS NOT NULL').map(b => [b.legacy_id, b]));
  console.log(`${old.length} bottles in the old catalog, ${here.size} of them already here.${WRITE ? '' : ' Dry run: nothing is written.'}`);
  for (const [n, o] of old.entries()) {
    const label = `[${n + 1}/${old.length}] ${o.brand} ${o.product_name}`;
    const have = here.get(o.id);
    const b = convert(o);
    const wantsPhoto = !!o.image_url && !have?.photo;
    if (!WRITE) {
      console.log(`${label}: ${have ? 'already here' : `would add as ${b.kind}, ${b.size_ml} ml`}${wantsPhoto ? ', with its photo' : ''}`);
      continue;
    }
    const did = [];
    const id = have?.id ?? hex(5);
    try {
      const at = new Date().toISOString();
      if (!have) {
        const row = { id, ...b, created_at: at, updated_at: at };
        sql(DB, `INSERT INTO bottles (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(lit).join(', ')})`);
        did.push('added');
      }
      if (wantsPhoto) {
        const { ver, kb } = await copyPhoto(o.image_url, id);
        sql(DB, `UPDATE bottles SET photo = ${lit(ver)}, updated_at = ${lit(at)} WHERE id = ${lit(id)} AND photo IS NULL`);
        did.push(`photo ${kb} KB`);
      }
      console.log(`${label}: ${did.join(', ') || 'nothing to do'}`);
    } catch (err) {
      failed++;
      console.log(`${label}: ${[...did, `FAILED: ${err.stderr || err.message}`].join(', ')}`);
    }
  }
  if (WRITE) {
    const [now] = sql(DB, 'SELECT COUNT(*) AS n, COUNT(photo) AS photos FROM bottles WHERE legacy_id IS NOT NULL');
    console.log(`\nNow here: ${now.n} of ${old.length}, ${now.photos} with a photo.`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
