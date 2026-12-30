#!/usr/bin/env node
// Post-deploy smoke test for streeter-api. Read-only unless --pos is passed
// (with CUSTOMER_PASSWORD it also tries one wrong PIN for a made-up tab code).
//
//   node scripts/smoke.mjs                                   # public checks against https://streeter.cc/api/v2
//   STAFF_PASSWORD=... node scripts/smoke.mjs                # + staff login, queue, live WebSocket, bottle shelf
//   FRIEND_PASSWORD=... node scripts/smoke.mjs               # + friend sees specs
//   CUSTOMER_PASSWORD=... [OWNER_PASSWORD=...] node scripts/smoke.mjs --pos
//                                                            # + POS v2: opens a tab, sends one round, cancels it,
//                                                            #   and (with OWNER_PASSWORD) deletes the test tab again
//
// Env: API_BASE (default https://streeter.cc/api/v2), ORIGIN (default https://streeter.cc; must be in ALLOWED_ORIGINS).
// Needs Node.js 22+ (global fetch and WebSocket). Prints each check as it runs and exits 1 if any fail.

const BASE = (process.env.API_BASE || 'https://streeter.cc/api/v2').replace(/\/+$/, '');
const ORIGIN = process.env.ORIGIN || 'https://streeter.cc';
const POS_ROUND = process.argv.includes('--pos');
let failures = 0;

function pass(name, detail = '') { console.log(`  PASS  ${name}${detail ? ` - ${detail}` : ''}`); }
function fail(name, detail = '') { failures++; console.log(`  FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }

async function call(path, { method = 'GET', token, body, tabKey, headers: extra = {} } = {}) {
  const headers = { Origin: ORIGIN, ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (tabKey) headers['X-Tab-Key'] = tabKey;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail);
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
  }
}

function expect(cond, msg) { if (!cond) throw new Error(msg); }

// Anything that looks like a measured spec must never reach a public or guest response.
function leaksSpecs(value) {
  const text = JSON.stringify(value ?? null);
  return /"(amount|amount_max|units|instructions|garnish)"\s*:/.test(text);
}

async function login(label, password) {
  const r = await call('/login', { method: 'POST', body: { password } });
  expect(r.status === 200 && r.json?.token, `login as ${label} returned ${r.status}`);
  return r.json;
}

// The shelf as a signed-in person gets it. A photo only opens at the address handed out with it.
async function shelfCheck(token) {
  const shelf = await call('/shelf', { token });
  expect(shelf.status === 200 && Array.isArray(shelf.json?.bottles), `shelf returned ${shelf.status}`);
  const allowed = new Set(['brand', 'name', 'kind', 'style', 'abv', 'photo']);
  const extra = shelf.json.bottles.flatMap(b => Object.keys(b)).find(k => !allowed.has(k));
  expect(!extra, `the shelf carries "${extra}"`);
  const photos = shelf.json.bottles.map(b => b.photo).filter(Boolean);
  if (photos[0]) {
    expect(/\/bottle-photos\/[^/]+\/[0-9a-f]{40}$/.test(photos[0]), 'photo address has no pass in it');
    const open = async path => {
      const res = await fetch(`${new URL(BASE).origin}${path}`);
      await res.arrayBuffer();
      return res;
    };
    const res = await open(photos[0]);
    expect(res.status === 200 && (res.headers.get('content-type') ?? '').startsWith('image/'), `photo returned ${res.status}`);
    const bare = await open(photos[0].slice(0, photos[0].lastIndexOf('/')));
    expect(bare.status === 404, `photo without its pass returned ${bare.status}`);
  }
  return `${shelf.json.bottles.length} bottles, ${photos.length} with a photo`;
}

async function socketCheck(token) {
  const t = await call('/queue/ticket', { method: 'POST', token });
  expect(t.status === 200 && t.json?.ticket, `ticket returned ${t.status}`);
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/queue/ws?ticket=${encodeURIComponent(t.json.ticket)}`;
  return await new Promise((resolve, reject) => {
    // Node's WebSocket (undici) accepts extra headers; the API checks Origin on the upgrade.
    const ws = new WebSocket(wsUrl, { headers: { Origin: ORIGIN } });
    const timer = setTimeout(() => { ws.close(); reject(new Error('no hello within 10 s')); }, 10_000);
    let gotHello = false;
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'hello') { gotHello = true; ws.send('{"type":"ping"}'); return; }
      if (msg.type === 'pong' && gotHello) { clearTimeout(timer); ws.close(1000); resolve(`hello as ${msg.role ?? 'staff'}, ping answered`); }
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('socket error (check Origin is in ALLOWED_ORIGINS)')); });
  });
}

console.log(`streeter-api smoke test: ${BASE} (Origin ${ORIGIN})`);

console.log('\nPublic');
await check('GET /bar', async () => {
  const r = await call('/bar');
  expect(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
  expect(!/invite|token|search/i.test(Object.keys(r.json).join(',')), 'bar response carries private fields');
  return `${r.json.name ?? '(no name)'}, open=${r.json.open}`;
});
await check('GET /menu', async () => {
  const r = await call('/menu');
  expect(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
  expect(!leaksSpecs(r.json), 'public menu leaks specs');
  return `${JSON.stringify(r.json).length} bytes`;
});
await check('POS v2: GET /bar has bar-night state', async () => {
  const r = await call('/bar');
  for (const k of ['open', 'night_id', 'opened_at', 'paused', 'pause_message', 'eighty_six']) expect(k in (r.json ?? {}), `missing ${k}`);
  expect(Array.isArray(r.json.eighty_six), 'eighty_six is not an array');
  return `paused=${r.json.paused}, 86=${r.json.eighty_six.length}`;
});
await check('POS v2: menu cocktails carry eighty_six', async () => {
  const r = await call('/menu');
  const items = (r.json?.categories ?? []).flatMap(c => c.items).filter(i => i.type === 'cocktail');
  if (!items.length) return 'menu is empty (skipped)';
  expect(items.every(i => typeof i.eighty_six === 'boolean'), 'a cocktail item has no eighty_six flag');
  return `${items.length} cocktails`;
});
await check('POS v2: CORS allows X-Tab-Key, Idempotency-Key and PATCH', async () => {
  const res = await fetch(`${BASE}/tabs/me`, { method: 'OPTIONS', headers: {
    Origin: ORIGIN, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-tab-key,idempotency-key',
  } });
  const allow = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
  const methods = res.headers.get('access-control-allow-methods') ?? '';
  expect(allow.includes('x-tab-key') && allow.includes('idempotency-key'), `allow-headers: ${allow}`);
  expect(methods.includes('PATCH'), `allow-methods: ${methods}`);
  return 'preflight ok';
});

let firstSlug = null;
await check('GET /cocktails', async () => {
  const r = await call('/cocktails');
  expect(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
  expect(!leaksSpecs(r.json), 'public list leaks specs');
  const slugs = r.json.data.map(c => c.slug).join();
  firstSlug = r.json.data[0]?.slug ?? null;
  expect(r.json.meta?.preview === true && r.json.data.length <= 4, `signed-out visitors get ${r.json.data.length} drinks (is the new Worker live?)`);
  for (const q of ['?page=2', '?q=a', '?sort=-name']) {
    const more = await call(`/cocktails${q}`);
    expect(more.json?.data?.map(c => c.slug).join() === slugs, `${q} gets a signed-out visitor other drinks`);
  }
  return `signed out: ${r.json.data.length} of ${r.json.meta.total}`;
});
if (firstSlug) {
  await check(`GET /cocktails/${firstSlug} (public)`, async () => {
    const r = await call(`/cocktails/${encodeURIComponent(firstSlug)}`);
    expect(r.status === 200, `status ${r.status}`);
    expect(!leaksSpecs(r.json), 'public detail leaks specs');
    return 'names only';
  });
}
await check('A drink opens by its name, not by its number, so nobody can count through the library', async () => {
  const item = (await call('/menu')).json?.categories?.flatMap(c => c.items).find(i => i.type === 'cocktail' && /^\d+$/.test(i.id)); // text on a party or seasonal menu
  if (!item) return 'no drink on the menu to try it with';
  const r = await call(`/cocktails/${item.id}`);
  expect(r.status === 404, `/cocktails/${item.id} returned ${r.status} without a login`);
  return '404';
});
await check('Cocktail photos go through the proxy', async () => {
  const r = await call('/cocktails');
  const all = r.json?.data ?? [];
  expect(!JSON.stringify(all).includes('/uploads/'), 'a Bar Assistant upload URL reached the public JSON');
  const c = all.find(x => x.thumb);
  if (!c) return 'no cocktail on page 1 has a photo (skipped)';
  expect(c.thumb.startsWith('/api/v2/photos/'), `unexpected thumb path ${c.thumb}`);
  const origin = new URL(BASE).origin;
  for (const path of [c.thumb, c.image]) {
    const res = await fetch(`${origin}${path}`);
    const type = res.headers.get('content-type') ?? '';
    expect(res.status === 200 && type.startsWith('image/'), `${path} returned ${res.status} ${type}`);
    await res.arrayBuffer();
  }
  const bad = await fetch(`${origin}/api/v2/photos/${c.slug}/999999999-00000000`);
  expect(bad.status === 404, `unknown image id returned ${bad.status}`);
  return `${c.slug}: thumb + full served, unknown id refused`;
});
await check('Off-menu drinks: the switch is on /bar, and staff only', async () => {
  const bar = await call('/bar');
  expect(typeof bar.json?.off_menu === 'boolean', '/bar has no off_menu flag (is the new Worker live?)');
  const flip = await call('/bar/off-menu', { method: 'POST', body: { on: true } });
  expect(flip.status === 401, `the switch returned ${flip.status} without a login`);
  return `off_menu=${bar.json.off_menu}`;
});
await check('Best next bottle: signed-out visitors get nothing', async () => {
  for (const path of ['/unlocks', '/unlocks/bring', '/unlocks/what-if?bottle=gin']) {
    const r = await call(path);
    expect(r.status === 401, `${path} returned ${r.status}`);
  }
  return '401 on all three';
});
await check('Seasonal and party menus: tonight\'s on /bar, an unknown one is 404, list is owner only', async () => {
  const bar = await call('/bar');
  expect('party' in (bar.json ?? {}), '/bar has no party field');
  const missing = await call('/parties/no-such-party/menu');
  expect(missing.status === 404, `unknown menu returned ${missing.status}`);
  const list = await call('/parties');
  expect(list.status === 401, `menu list returned ${list.status} without a login`);
  return bar.json.party ? `on tonight: ${bar.json.party.name}` : 'Bar Assistant\'s own menu is on';
});
await check('Drink of the week: public answer without specs, schedule is owner only', async () => {
  const r = await call('/featured');
  expect(r.status === 200 && 'featured' in (r.json ?? {}), `status ${r.status}`);
  expect(!leaksSpecs(r.json), 'the public featured drink leaks specs');
  const list = await call('/featured/schedule');
  expect(list.status === 401, `schedule returned ${list.status} without a login`);
  return r.json.featured ? r.json.featured.cocktail.name : 'nothing running';
});
await check('Now playing: nothing about it without a login', async () => {
  const { json } = await call('/bar');
  expect(json && !('now_playing' in json), '/bar has a now_playing field');
  const r = await call('/spotify');
  expect(r.status === 401, `/spotify returned ${r.status} without a login`);
});
await check('Bottle shelf: signed-out visitors get nothing', async () => {
  for (const path of ['/shelf', '/bottles', '/stock']) {
    const r = await call(path);
    expect(r.status === 401, `${path} returned ${r.status}`);
  }
  return '401';
});
await check('Shopping list: owner only', async () => {
  const r = await call('/shopping');
  expect(r.status === 401, `status ${r.status} without a login`);
  return '401';
});
await check('Kiosk: off without a key, list is staff only (500 = migration 0020 is missing)', async () => {
  // Only a key that could be one is looked up in the database.
  const headers = { 'X-Kiosk-Key': 'x'.repeat(43) };
  for (const [path, opts] of [['/kiosk'], ['/kiosk', { headers }], ['/kiosk/unlock', { method: 'POST', body: { pin: '0000' } }]]) {
    const k = await call(path, opts);
    expect(k.status === 401 && k.json?.code === 'kiosk_off', `${path} returned ${k.status} ${JSON.stringify(k.json)}`);
  }
  const list = await call('/kiosks');
  expect(list.status === 401, `/kiosks returned ${list.status} without a login`);
  return '401';
});
await check('Bad password is refused', async () => {
  const r = await call('/login', { method: 'POST', body: { password: 'definitely-not-the-password' } });
  expect(r.status === 401, `status ${r.status}`);
  return '401';
});
await check('Guest sign-in code: a made-up one is refused, the real one is staff only', async () => {
  const wrong = await call('/login/link', { method: 'POST', body: { code: 'not-the-code' } });
  expect(wrong.status === 403 && !wrong.json?.token, `a made-up code returned ${wrong.status}`);
  const read = await call('/guest-link');
  expect(read.status === 401, `the code returned ${read.status} without a login`);
  return '403, 401';
});
await check('Foreign Origin is refused', async () => {
  const res = await fetch(`${BASE}/bar`, { headers: { Origin: 'https://evil.example' } });
  expect(res.status === 403, `status ${res.status}`);
  return '403';
});

if (process.env.FRIEND_PASSWORD && firstSlug) {
  console.log('\nFriend');
  await check('Friend sees full spec', async () => {
    const { token, role } = await login('friend', process.env.FRIEND_PASSWORD);
    const r = await call(`/cocktails/${encodeURIComponent(firstSlug)}`, { token });
    expect(r.status === 200 && leaksSpecs(r.json), 'no spec fields in friend response');
    expect(/no-store/.test(r.headers.get('cache-control') ?? ''), 'friend response is cacheable');
    return `role=${role}`;
  });
}

let staffToken = null;
if (process.env.STAFF_PASSWORD) {
  console.log('\nStaff');
  await check('Staff login', async () => {
    const r = await login('staff', process.env.STAFF_PASSWORD);
    staffToken = r.token;
    return `role=${r.role}`;
  });
  if (staffToken) {
    await check('GET /queue', async () => {
      const r = await call('/queue', { token: staffToken });
      expect(r.status === 200 && r.json?.bar && Array.isArray(r.json.open) && Array.isArray(r.json.done), `status ${r.status}`);
      return `${r.json.open.length} open rounds, ${r.json.done.length} done`;
    });
    await check('Live queue WebSocket', () => socketCheck(staffToken));
    await check('Bottle shelf: no prices, levels or notes, photos need their pass', () => shelfCheck(staffToken));
    await check('Stock: the whole bar, and Bar Assistant can be changed (500 = migration 0019 is missing)', async () => {
      const r = await call('/stock', { token: staffToken });
      expect(r.status === 200 && r.json?.items?.length, `status ${r.status} ${r.json?.code ?? ''}`);
      expect(r.json.checked, 'Bar Assistant is down, this is the last copy');
      expect(r.json.can_mark, 'BA_SHELF_TOKEN is not set, so nothing can be marked');
      expect(!r.json.can_add && !r.json.ba_url && r.json.items.every(i => i.bottles === null), 'staff get something that is for the owner');
      return `${r.json.items.filter(i => i.in_stock).length} of ${r.json.items.length} in stock`;
    });
  }
}

if (process.env.CUSTOMER_PASSWORD) {
  console.log('\nGuest (POS v2)');
  await check('GET /tabs/me without a tab key is 401 tab_required', async () => {
    const { token } = await login('customer', process.env.CUSTOMER_PASSWORD);
    const r = await call('/tabs/me', { token });
    expect(r.status === 401 && r.json?.code === 'tab_required', `status ${r.status} ${JSON.stringify(r.json)}`);
    return '401';
  });
  await check('Bottle shelf: a guest login is enough', async () => shelfCheck((await login('customer', process.env.CUSTOMER_PASSWORD)).token));
  await check('Library: a guest gets all of it, and it knows what we can make', async () => {
    const { token } = await login('customer', process.env.CUSTOMER_PASSWORD);
    const all = await call('/cocktails', { token });
    expect(all.status === 200 && !all.json.meta.preview && all.json.data.length === Math.min(24, all.json.meta.total), `status ${all.status}, ${all.json?.data?.length} drinks`);
    const r = await call('/cocktails?in_stock=true', { token });
    expect(r.status === 200 && r.json.data.every(c => c.in_stock), `the in-stock list returned ${r.status}, or drinks we can't make`);
    return `${all.json.meta.total} drinks, ${r.json.meta.total} we can make`;
  });
  await check('Stock: not for guests', async () => {
    const r = await call('/stock', { token: (await login('customer', process.env.CUSTOMER_PASSWORD)).token });
    expect(r.status === 403, `status ${r.status}`);
    return '403';
  });
  await check('POST /tabs/recover for a made-up code is 401 bad_pin (500 = migration 0016 is missing)', async () => {
    const { token } = await login('customer', process.env.CUSTOMER_PASSWORD);
    const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
    const r = await call('/tabs/recover', { method: 'POST', token, body: { code, pin: '0000' } });
    expect(r.status === 401 && r.json?.code === 'bad_pin', `status ${r.status} ${JSON.stringify(r.json)}`);
    return '401';
  });
}

if (POS_ROUND) {
  console.log('\nPOS v2 round trip (--pos)');
  await check('Tab, round, cancel', async () => {
    expect(process.env.CUSTOMER_PASSWORD, 'set CUSTOMER_PASSWORD');
    const bar = await call('/bar');
    expect(bar.json?.open && !bar.json?.paused, 'the bar is closed or paused: open it on /queue/ first');
    const { token } = await login('customer', process.env.CUSTOMER_PASSWORD);
    const t = await call('/tabs', { method: 'POST', token, body: { name: 'Smoke test' } });
    expect(t.status === 201 && t.json?.tab_key, `tab returned ${t.status} ${JSON.stringify(t.json)}`);
    const custom = { base: null, vibes: [], strength: null, avoid: '', description: 'ignore - automated check', bartenders_choice: false, no_alcohol: true };
    const key = `smoke-${Date.now()}`;
    const send = () => call('/rounds', { method: 'POST', token, tabKey: t.json.tab_key, headers: { 'Idempotency-Key': key }, body: { items: [{ type: 'custom', custom }] } });
    const r = await send();
    expect(r.status === 201, `round returned ${r.status} ${JSON.stringify(r.json)}`);
    const again = await send();
    expect(again.status === 200 && again.json?.round?.id === r.json.round.id, `retry returned ${again.status}`);
    const item = r.json.round.items[0];
    const d = await call(`/items/${item.id}`, { method: 'DELETE', token, tabKey: t.json.tab_key });
    expect(d.status === 200 && d.json?.item?.status === 'cancelled', `cancel returned ${d.status}`);
    let cleanup = 'tab left in place (set OWNER_PASSWORD to delete it)';
    if (process.env.OWNER_PASSWORD) {
      const { token: ownerToken } = await login('owner', process.env.OWNER_PASSWORD);
      const del = await call(`/tabs/${t.json.tab.id}`, { method: 'DELETE', token: ownerToken });
      expect(del.status === 200, `delete tab returned ${del.status}`);
      cleanup = 'test tab deleted';
    }
    return `round ${r.json.round.id} sent, deduped, cancelled; ${cleanup}`;
  });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
