#!/usr/bin/env node
// Post-deploy smoke test for streeter-api. Read-only unless --order is passed.
//
//   node scripts/smoke.mjs                                   # public checks against https://streeter.cc/api/v2
//   STAFF_PASSWORD=... node scripts/smoke.mjs                # + staff login, queue, live WebSocket
//   FRIEND_PASSWORD=... node scripts/smoke.mjs               # + friend sees specs
//   STAFF_PASSWORD=... CUSTOMER_PASSWORD=... node scripts/smoke.mjs --order
//                                                            # + places one test order and cancels it (bar must be open)
//
// Env: API_BASE (default https://streeter.cc/api/v2), ORIGIN (default https://streeter.cc; must be in ALLOWED_ORIGINS).
// Needs Node.js 22+ (global fetch and WebSocket). Prints each check as it runs and exits 1 if any fail.

const BASE = (process.env.API_BASE || 'https://streeter.cc/api/v2').replace(/\/+$/, '');
const ORIGIN = process.env.ORIGIN || 'https://streeter.cc';
const PLACE_ORDER = process.argv.includes('--order');
let failures = 0;

function pass(name, detail = '') { console.log(`  PASS  ${name}${detail ? ` - ${detail}` : ''}`); }
function fail(name, detail = '') { failures++; console.log(`  FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }

async function call(path, { method = 'GET', token, body } = {}) {
  const headers = { Origin: ORIGIN };
  if (token) headers.Authorization = `Bearer ${token}`;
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
let firstSlug = null;
await check('GET /cocktails', async () => {
  const r = await call('/cocktails');
  expect(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
  expect(!leaksSpecs(r.json), 'public list leaks specs');
  firstSlug = r.json?.data?.[0]?.slug ?? null;
  return `${r.json?.data?.length ?? 0} on page 1`;
});
if (firstSlug) {
  await check(`GET /cocktails/${firstSlug} (public)`, async () => {
    const r = await call(`/cocktails/${encodeURIComponent(firstSlug)}`);
    expect(r.status === 200, `status ${r.status}`);
    expect(!leaksSpecs(r.json), 'public detail leaks specs');
    return 'names only';
  });
}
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
await check('Bad password is refused', async () => {
  const r = await call('/login', { method: 'POST', body: { password: 'definitely-not-the-password' } });
  expect(r.status === 401, `status ${r.status}`);
  return '401';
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
      expect(r.status === 200, `status ${r.status}`);
      return `${r.json?.orders?.length ?? 0} open orders`;
    });
    await check('Live queue WebSocket', () => socketCheck(staffToken));
  }
}

if (PLACE_ORDER) {
  console.log('\nOrder round trip (--order)');
  await check('Guest order then cancel', async () => {
    expect(process.env.CUSTOMER_PASSWORD, 'set CUSTOMER_PASSWORD');
    const bar = await call('/bar');
    expect(bar.json?.open, 'the bar is closed: open it on /queue/ first');
    const menu = await call('/menu');
    const slug = JSON.stringify(menu.json).match(/"slug"\s*:\s*"([^"]+)"/)?.[1];
    expect(slug, 'tonight\'s menu is empty');
    const { token } = await login('customer', process.env.CUSTOMER_PASSWORD);
    const o = await call('/orders', { method: 'POST', token, body: { name: 'Smoke test', cocktail: slug, qty: 1, notes: 'ignore - automated check' } });
    expect(o.status === 200 || o.status === 201, `order returned ${o.status} ${JSON.stringify(o.json)}`);
    const id = o.json?.order?.id ?? o.json?.id;
    const d = await call(`/orders/${encodeURIComponent(id)}`, { method: 'DELETE', token });
    expect(d.status === 200, `cancel returned ${d.status}`);
    return `order ${id} placed and cancelled`;
  });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
