// Kiosk: a shared tablet by the bar. Staff trade their login for a kiosk key, which can send rounds and nothing else.
// The key travels in its own header and never becomes a session, so every other route sees a signed-out visitor.
//
// Staff can give the tablet a PIN. The key and the PIN together open the bar queue on it, so the staff password is typed
// once. The PIN is short because it is worth nothing anywhere else: without the key of that one tablet nobody can try it.
import type { Context, Hono } from 'hono';
import { QUEUE_ROLES, b64url, roleForPassword, sameSecret, secretCode, sha256Hex, signToken, tokenVersion } from './auth';
import type { AppEnv, Env } from './env';
import { ip, jsonBody, limited } from './http';
import { newId } from './nights';
import { barState } from './pos';
import { fail, needStaff, ok, parseRoundItems, submitRound } from './pos-routes';
import { TAB_NAME_MAX, dropUnusedTab, insertTab, isPin, isTabKey } from './tabs';
import { cleanText } from './text';

type C = Context<AppEnv>;

export const KIOSK_TTL_MS = 18 * 3600_000; // one party, with time to set up before it
const DAY_MS = 24 * 3600_000;
/** With a PIN the tablet is there to stay (the kitchen panel): it goes off when it hasn't been used for this long. */
export const KIOSK_PIN_TTL_MS = 90 * DAY_MS;

// Guests hold this tablet. After every fifth wrong PIN it waits a minute, and after 20 in a row the PIN is off until
// somebody types the staff password.
export const PIN_TRIES = 5;
export const PIN_WAIT_MS = 60_000;
export const PIN_TRIES_MAX = 20;

export const MAX_KIOSKS = 5;
// A phone's tab may have 8 drinks on the way. Every kiosk round is a new tab, so the kiosks share one limit instead:
// drinks from all of them that nobody has started on yet.
export const KIOSK_MAX_WAITING = 30;

interface KioskRow { id: string; created_at: string; expires_at: number; pin_code: string | null; pin_staff: string | null; pin_tries: number }
const COLUMNS = 'id, created_at, expires_at, pin_code, pin_staff, pin_tries';

const view = (k: KioskRow) => ({ id: k.id, created_at: k.created_at, expires_at: new Date(k.expires_at).toISOString(), pin: !!k.pin_code });

async function needKiosk(c: C): Promise<KioskRow | Response> {
  const key = c.req.header('X-Kiosk-Key');
  const row = isTabKey(key)
    ? await c.env.DB.prepare(`SELECT ${COLUMNS} FROM kiosks WHERE key_hash = ? AND expires_at > ?`)
      .bind(await sha256Hex(key), Date.now()).first<KioskRow>()
    : null;
  return row ?? fail(c, 401, 'kiosk_off', 'This kiosk is switched off');
}

async function tooManyWaiting(env: Env, adding: number) {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM items i JOIN tabs t ON t.id = i.tab_id
     WHERE t.kiosk = 1 AND i.status = 'received' AND i.night_id IN (SELECT id FROM bar_sessions WHERE closed_at IS NULL)`,
  ).first<{ n: number }>();
  return (r?.n ?? 0) + adding > KIOSK_MAX_WAITING ? 'The bar has a lot of orders waiting. Give it a few minutes and try again.' : null;
}

/** Asked for every request of a login that a PIN opened, so switching the tablet off ends that login too. */
export const kioskIsOn = async (env: Env, id: string) =>
  !!await env.DB.prepare('SELECT id FROM kiosks WHERE id = ? AND expires_at > ?').bind(id, Date.now()).first();

const switchOff = async (env: Env, id: string) => (await env.DB.prepare('DELETE FROM kiosks WHERE id = ?').bind(id).run()).meta.changes > 0;

// ---- The PIN

// A database copy gives away neither: both are made with our secret. A new staff password, or signing all staff out, ends every PIN.
const staffMark = (env: Env, id: string) => secretCode(`kiosk-staff:${id}:${tokenVersion('staff', env)}:${env.STAFF_PASSWORD ?? ''}`, env);
const pinCode = (env: Env, id: string, pin: string) => secretCode(`kiosk-pin:${id}:${pin}`, env);

/** What a guest tries first: 1111, 1234, 9876. */
function easyPin(pin: string): boolean {
  const steps = [1, 2, 3].map(i => Number(pin[i]) - Number(pin[i - 1]));
  return steps.every(s => s === steps[0]) && Math.abs(steps[0]!) <= 1;
}

/** The PIN in `body`, or the refusal. */
function newPin(c: C, pin: unknown): string | Response {
  if (!isPin(pin)) return fail(c, 400, 'bad_request', 'Choose a PIN of 4 digits');
  return easyPin(pin) ? fail(c, 400, 'easy_pin', 'That PIN is too easy to guess. Choose another one.') : pin;
}

/** Always as staff, also for the owner: a tablet in the kitchen never holds the owner's login. */
const openQueue = async (c: C, k: KioskRow) => ok(c, { role: 'staff', token: await signToken('staff', c.env, k.id) });

async function staffPassword(c: C, password: unknown): Promise<Response | null> {
  if (await limited(c.env.LOGIN_LIMITER, `login:${ip(c)}`)) return fail(c, 429, 'rate_limited', 'Too many attempts, try again in a minute');
  const who = await roleForPassword(password, c.env);
  return who && QUEUE_ROLES.includes(who) ? null : fail(c, 403, 'bad_password', 'That is not the staff password');
}

export function registerKioskRoutes(app: Hono<AppEnv>) {
  // ---- Staff ----

  // { pin } is optional.
  app.post('/kiosks', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const wanted = (await jsonBody(c))?.pin;
    const pin = wanted === undefined || wanted === null ? null : newPin(c, wanted);
    if (pin instanceof Response) return pin;
    const key = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const at = Date.now();
    const on = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM kiosks WHERE expires_at > ?').bind(at).first<{ n: number }>();
    if ((on?.n ?? 0) >= MAX_KIOSKS) return fail(c, 409, 'too_many_kiosks', `${MAX_KIOSKS} kiosks are on already. Switch one off from the queue first.`);
    const id = newId(8);
    const kiosk: KioskRow = {
      id, created_at: new Date(at).toISOString(), expires_at: at + (pin ? KIOSK_PIN_TTL_MS : KIOSK_TTL_MS),
      pin_code: pin && await pinCode(c.env, id, pin), pin_staff: pin && await staffMark(c.env, id), pin_tries: 0,
    };
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM kiosks WHERE expires_at <= ?').bind(at),
      c.env.DB.prepare('INSERT INTO kiosks (id, key_hash, created_by_role, created_at, expires_at, pin_code, pin_staff) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(id, await sha256Hex(key), r, kiosk.created_at, kiosk.expires_at, kiosk.pin_code, kiosk.pin_staff),
    ]);
    return ok(c, { kiosk: view(kiosk), kiosk_key: key }, 201);
  });

  app.get('/kiosks', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const rows = (await c.env.DB.prepare(`SELECT ${COLUMNS} FROM kiosks WHERE expires_at > ? ORDER BY created_at`)
      .bind(Date.now()).all<KioskRow>()).results;
    return ok(c, { kiosks: rows.map(view) });
  });

  app.delete('/kiosks/:id', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    if (!(await switchOff(c.env, c.req.param('id')))) return fail(c, 404, 'not_found', 'That kiosk is already off');
    return ok(c, { ok: true });
  });

  // ---- The tablet ----

  // What the kiosk page polls: am I still on, and what is the bar doing?
  app.get('/kiosk', async c => {
    const k = await needKiosk(c);
    if (k instanceof Response) return k;
    const at = Date.now();
    if (k.pin_code && k.expires_at < at + KIOSK_PIN_TTL_MS - DAY_MS) { // written once a day, however often it asks
      k.expires_at = at + KIOSK_PIN_TTL_MS;
      await c.env.DB.prepare('UPDATE kiosks SET expires_at = ? WHERE id = ?').bind(k.expires_at, k.id).run();
    }
    return ok(c, { kiosk: view(k), bar: await barState(c.env) });
  });

  // One guest's round: { name, items }. Each round gets a tab of its own.
  app.post('/kiosk/rounds', async c => {
    const k = await needKiosk(c);
    if (k instanceof Response) return k;
    const body = await jsonBody(c);
    const name = cleanText(body?.name, TAB_NAME_MAX);
    let items = parseRoundItems(body);
    // The bartender may have a question about a custom drink, and nobody could answer it here.
    if (typeof items !== 'string' && items.some(i => i.type === 'custom')) items = 'Custom drinks are ordered from your own phone or at the bar';
    // Refusals travel as text, so that a retry of a round that was already sent gets that round before any of them.
    if (!name) items = 'Enter a name for the order';
    // The tab's id comes from the round's Idempotency-Key, so a retry finds the same tab and with it the same round.
    const tabId = (await sha256Hex(`${k.id}:${c.req.header('Idempotency-Key')?.trim() ?? ''}`)).slice(0, 16).toUpperCase();
    const openTab = () => insertTab(c.env, { id: tabId, name, pin: null, kiosk: true });
    return submitRound(c, {
      tabId, role: 'customer', limiterKey: `kiosk:${k.id}`, items, openTab,
      known: async () => true, // staff set it up, and it has the limits of its own above and below
      dropTab: () => dropUnusedTab(c.env, tabId),
      full: adding => tooManyWaiting(c.env, adding),
      // A second request with the same key was refused and dropped the tab in between: open it again.
      elsewhere: async () => { await openTab(); return tabId; },
    });
  });

  // { pin } opens the queue on this tablet.
  app.post('/kiosk/unlock', async c => {
    const k = await needKiosk(c);
    if (k instanceof Response) return k;
    const pin = (await jsonBody(c))?.pin;
    if (!isPin(pin)) return fail(c, 400, 'bad_request', 'The PIN is 4 digits');
    const off = () => fail(c, 403, 'pin_off', 'The PIN is off. Type the staff password.');
    if (!k.pin_code || !await sameSecret(k.pin_staff, await staffMark(c.env, k.id), c.env)) return off();
    // Counted before it is checked, so many at once can't get past the limit.
    const at = Date.now();
    const tried = await c.env.DB.prepare(
      `UPDATE kiosks SET pin_tries = pin_tries + 1, pin_wait_until = CASE WHEN (pin_tries + 1) % ?1 = 0 THEN ?2 ELSE pin_wait_until END
       WHERE id = ?3 AND pin_wait_until <= ?4 AND pin_tries < ?5 RETURNING pin_tries`,
    ).bind(PIN_TRIES, at + PIN_WAIT_MS, k.id, at, PIN_TRIES_MAX).first<{ pin_tries: number }>();
    const right = !!tried && await sameSecret(await pinCode(c.env, k.id, pin), k.pin_code, c.env);
    if (!right) {
      if ((tried ?? k).pin_tries >= PIN_TRIES_MAX) return off();
      return tried && tried.pin_tries % PIN_TRIES ? fail(c, 403, 'bad_pin', 'Wrong PIN')
        : fail(c, 429, 'pin_wait', 'Too many wrong PINs. Wait a minute, or type the staff password.');
    }
    await c.env.DB.prepare('UPDATE kiosks SET pin_tries = 0, pin_wait_until = 0 WHERE id = ?').bind(k.id).run();
    return openQueue(c, k);
  });

  // { password, pin }: gives this tablet a (new) PIN and opens the queue. For a forgotten one, or a kiosk that has none yet.
  app.post('/kiosk/pin', async c => {
    const k = await needKiosk(c);
    if (k instanceof Response) return k;
    const body = await jsonBody(c);
    const pin = newPin(c, body?.pin);
    if (pin instanceof Response) return pin;
    const refused = await staffPassword(c, body?.password);
    if (refused) return refused;
    await c.env.DB.prepare('UPDATE kiosks SET pin_code = ?, pin_staff = ?, pin_tries = 0, pin_wait_until = 0, expires_at = ? WHERE id = ?')
      .bind(await pinCode(c.env, k.id, pin), await staffMark(c.env, k.id), Date.now() + KIOSK_PIN_TTL_MS, k.id).run();
    return openQueue(c, k);
  });

  app.post('/kiosk/leave', async c => {
    const k = await needKiosk(c);
    if (k instanceof Response) return k;
    const refused = await staffPassword(c, (await jsonBody(c))?.password);
    if (refused) return refused;
    await switchOff(c.env, k.id);
    return ok(c, { ok: true });
  });
}
