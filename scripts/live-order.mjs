#!/usr/bin/env node
// A real order on the live site after a deploy that touches ordering, then everything cleaned up again.
//
//   node --env-file=<file with the passwords> scripts/live-order.mjs
//
// Needs CUSTOMER_PASSWORD, STAFF_PASSWORD and OWNER_PASSWORD. They are never printed.
// Stops before it changes anything when the bar is already open: guests could be ordering.
//
// It opens the bar, orders one menu drink as a guest with a phone and one on a kiosk, looks for both on the queue, and
// tries a drink that isn't on tonight's menu the same way (the phone may while that is switched on, the kiosk never).
// It starts and cancels them (nothing is marked Ready, so no pour comes off a bottle), deletes its tabs, switches the
// kiosk off and closes the bar. The owner's phone gets an alert or a few. A closed night without drinks stays behind.
//
// Env: API_BASE (default https://streeter.cc/api/v2), ORIGIN (default https://streeter.cc).
// Prints each step as it runs and exits 1 if any fail. Node.js 22+.

const BASE = (process.env.API_BASE || 'https://streeter.cc/api/v2').replace(/\/+$/, '');
const ORIGIN = process.env.ORIGIN || 'https://streeter.cc';
const NAME = 'Live check';
let failures = 0;

async function call(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method, signal: AbortSignal.timeout(20_000), body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: ORIGIN, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
function expect(cond, msg) { if (!cond) throw new Error(msg); }
// What an answer says, without the keys and tokens some answers carry.
const say = r => `${r.status} ${r.json?.code ?? ''} ${r.json?.error ?? ''}`.trim();

async function step(name, fn) {
  try {
    const detail = await fn();
    console.log(`  PASS  ${name}${detail ? ` - ${detail}` : ''}`);
    return true;
  } catch (err) {
    failures++;
    console.log(`  FAIL  ${name} - ${err instanceof Error ? err.message : err}`);
    return false;
  }
}
async function login(role) {
  const r = await call('/login', { method: 'POST', body: { password: process.env[`${role.toUpperCase()}_PASSWORD`] } });
  expect(r.status === 200 && r.json?.token, `login returned ${say(r)}`);
  expect(r.json.role === role, `that password signs in as ${r.json.role}`);
  return r.json.token;
}

for (const role of ['CUSTOMER', 'STAFF', 'OWNER']) {
  if (!process.env[`${role}_PASSWORD`]) { console.log(`${role}_PASSWORD is not set`); process.exit(1); }
}
console.log(`Live order check: ${BASE}\n`);

let guest, staff, owner, drink, other, offMenu, opened = false, kiosk, phoneTab, phoneItem;
const key = `live-${Date.now()}`;
const queue = async () => {
  const r = await call('/queue', { token: staff });
  expect(r.status === 200, `queue returned ${say(r)}`);
  return r.json;
};

/** Send a round twice with the same key: it has to be there once. */
async function order(how, path, options, what = drink) {
  const send = () => call(path, { method: 'POST', ...options, headers: { ...options.headers, 'Idempotency-Key': `${key}-${how}` } });
  const r = await send();
  expect(r.status === 201, `sending returned ${say(r)}`);
  const round = r.json.round;
  const again = await send();
  expect(again.status === 200 && again.json?.round?.id === round.id, `sending it again returned ${say(again)}`);
  const found = (await queue()).open.filter(x => x.id === round.id);
  expect(found.length === 1, `the round is on the queue ${found.length} times`);
  if (how === 'phone') phoneItem = found[0].items[0];
  expect(!!found[0].tab.kiosk === (how === 'kiosk'), 'the queue shows it as the wrong kind of order');
  return `${what.name}, once on the queue`;
}

try {
  const ready = await step('Sign in as guest, staff and owner', async () => {
    guest = await login('customer'); staff = await login('staff'); owner = await login('owner');
  }) && await step('The bar is closed, so nobody is ordering', async () => {
    const r = await call('/bar');
    expect(r.status === 200, `returned ${say(r)}`);
    expect(!r.json.open, 'the bar is open: nothing was changed. Close it first, or run this another time');
  }) && await step('Open the bar', async () => {
    const r = await call('/bar/open', { method: 'POST', token: staff });
    expect(r.status === 200, `returned ${say(r)}`);
    opened = true;
  });
  if (ready && await step('There is a drink to order', async () => {
    const r = await call('/menu', { token: guest });
    const all = (r.json?.categories ?? []).flatMap(x => x.items).filter(x => x.type === 'cocktail' && x.slug);
    drink = all.find(x => !x.eighty_six);
    expect(drink, `no drink on the menu (${r.status}, ${all.length} listed)`);
    const bar = await call('/bar');
    const library = await call('/cocktails?in_stock=true', { token: guest });
    expect(library.status === 200, `the library returned ${library.status}`);
    offMenu = bar.json?.off_menu === true;
    // Set to what it is already. Without its table the switch reads as off, and only this tells the difference.
    const flip = await call('/bar/off-menu', { method: 'POST', token: staff, body: { on: offMenu } });
    expect(flip.status === 200, `the off-menu switch returned ${say(flip)} (is migration 0018 there?)`);
    other = library.json.data.find(x => !all.some(m => m.slug === x.slug) && !bar.json.eighty_six.includes(x.slug));
    return `${all.length} on the menu, ${other ? `and off the menu ${other.name}` : 'NOTHING off the menu to try, so those steps are skipped'}`;
  })) {
    const items = [{ type: 'menu', cocktail: drink.slug }];
    if (await step('Phone: open a tab', async () => {
      const r = await call('/tabs', { method: 'POST', token: guest, body: { name: NAME } });
      expect(r.status === 201 && r.json?.tab_key, `returned ${say(r)}`);
      phoneTab = { id: r.json.tab.id, key: r.json.tab_key };
    })) {
      await step('Phone: send a round', () => order('phone', '/rounds', { token: guest, headers: { 'X-Tab-Key': phoneTab.key }, body: { items } }));
      if (other) {
        const body = { items: [{ type: 'menu', cocktail: other.slug }] };
        await step(`Phone: a drink off the menu is ${offMenu ? 'taken' : 'refused, that is switched off'}`, async () => {
          const ask = { token: guest, headers: { 'X-Tab-Key': phoneTab.key }, body };
          if (offMenu) return order('phone-off-menu', '/rounds', ask, other);
          const r = await call('/rounds', { method: 'POST', ...ask, headers: { ...ask.headers, 'Idempotency-Key': `${key}-phone-off-menu` } });
          expect(r.status === 409 && r.json?.code === 'unavailable', `returned ${say(r)}`);
        });
      }
      await step('Phone: the bar starts it, and My tab shows it', async () => {
        expect(phoneItem, 'no round to start');
        const r = await call(`/items/${phoneItem.id}/status`, { method: 'POST', token: staff, body: { status: 'making', version: phoneItem.version } });
        expect(r.status === 200, `starting it returned ${say(r)}`);
        const tab = await call('/rounds/mine', { token: guest, headers: { 'X-Tab-Key': phoneTab.key } });
        expect(tab.status === 200 && JSON.stringify(tab.json).includes('making'), `My tab returned ${say(tab)}`);
      });
    }
    if (await step('Kiosk: start one', async () => {
      const r = await call('/kiosks', { method: 'POST', token: staff });
      expect(r.status === 201 && r.json?.kiosk_key, `returned ${say(r)}`);
      kiosk = { id: r.json.kiosk.id, key: r.json.kiosk_key };
    })) {
      await step('Kiosk: send a round', () => order('kiosk', '/kiosk/rounds', { headers: { 'X-Kiosk-Key': kiosk.key }, body: { name: NAME, items } }));
      if (other) {
        await step('Kiosk: keeps to the menu', async () => {
          const r = await call('/kiosk/rounds', {
            method: 'POST', headers: { 'X-Kiosk-Key': kiosk.key, 'Idempotency-Key': `${key}-kiosk-off-menu` }, body: { name: NAME, items: [{ type: 'menu', cocktail: other.slug }] },
          });
          expect(r.status === 409 && r.json?.code === 'unavailable', `returned ${say(r)}`);
        });
      }
      await step('Kiosk: its key opens nothing else', async () => {
        for (const path of ['/queue', '/tabs', '/kiosks']) {
          const r = await call(path, { headers: { 'X-Kiosk-Key': kiosk.key } });
          expect(r.status === 401, `${path} returned ${say(r)}`);
        }
      });
    }
  }
} finally {
  console.log('\nClean up');
  const tabs = new Set(phoneTab ? [phoneTab.id] : []);
  if (opened) {
    // Read from the queue, so an order whose step failed halfway is cleaned up too.
    await step('Cancel the drinks', async () => {
      const q = await queue();
      const mine = [...q.open, ...q.done].filter(x => x.tab.name === NAME);
      for (const x of mine) tabs.add(x.tab.id);
      const left = mine.flatMap(x => x.items).filter(x => x.status === 'received' || x.status === 'making');
      for (const item of left) {
        const r = await call(`/items/${item.id}/status`, { method: 'POST', token: staff, body: { status: 'cancelled', version: item.version } });
        expect(r.status === 200, `cancelling returned ${say(r)}`);
      }
      return `${left.length}`;
    });
  }
  if (kiosk) {
    await step('Switch the kiosk off', async () => {
      const r = await call(`/kiosks/${kiosk.id}`, { method: 'DELETE', token: staff });
      expect(r.status === 200, `returned ${say(r)}`);
      const after = await call('/kiosk', { headers: { 'X-Kiosk-Key': kiosk.key } });
      expect(after.status === 401 && after.json?.code === 'kiosk_off', `its key still answers ${say(after)}`);
    });
  }
  if (tabs.size) {
    await step('Delete the test tabs', async () => {
      for (const id of tabs) {
        const r = await call(`/tabs/${id}`, { method: 'DELETE', token: owner });
        expect(r.status === 200, `returned ${say(r)}`);
      }
      return `${tabs.size}`;
    });
  }
  if (opened) {
    await step('Close the bar', async () => {
      // No choice about open drinks: if a real guest ordered meanwhile, this refuses instead of cancelling their drink.
      const r = await call('/bar/close', { method: 'POST', token: staff, body: {} });
      expect(r.status === 200, r.json?.code === 'open_items' ? `the bar stays OPEN: ${r.json.error}. Look at the queue` : `returned ${say(r)}`);
      expect((await call('/bar')).json?.open === false, 'the bar still says it is open');
    });
  }
}
console.log(failures ? `\n${failures} step(s) failed` : '\nAll steps passed');
process.exitCode = failures ? 1 : 0;
