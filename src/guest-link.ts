// The code inside the QR codes on the cards: whoever scans one is signed in as a guest without typing the password.
// It is worked out from the guest password and our secret, so it stops with that password and the database never holds it.
// The owner can also switch it off, or make a new one, without a new password.
// One more code can be kept for good: the one on something that can't be printed again. It has a switch of its own.
import type { Hono } from 'hono';
import { sameSecret, secretCode, sha256Hex, signToken } from './auth';
import type { AppEnv, Env } from './env';
import { ip, jsonBody, limited } from './http';
import { newId } from './nights';
import { saveSetting } from './pos';
import { fail, needOwner, needStaff, ok } from './pos-routes';

const SWITCH = 'guest_link';      // 'off', else on. Off is off for every code, the keepsake too
const BATCH = 'guest_link_batch'; // changes when the owner wants a new code
const KEEPSAKE = 'guest_link_keepsake'; // SHA-256 of the code that is kept. Set by hand, see "Guest sign-in code" in the README
const KEEPSAKE_SWITCH = 'guest_link_keepsake_switch'; // 'off', else on
const LENGTH = 24;                // 96 bits: nobody guesses that, and the QR code stays easy to scan

interface GuestLink { on: boolean; code: string; keepsake: { hash: string; on: boolean } | null }

/** Null without a guest password: then there is no guest sign-in at all. */
async function guestLink(env: Env): Promise<GuestLink | null> {
  if (!env.CUSTOMER_PASSWORD) return null;
  const { results } = await env.DB.prepare('SELECT key, value FROM settings WHERE key IN (?, ?, ?, ?)')
    .bind(SWITCH, BATCH, KEEPSAKE, KEEPSAKE_SWITCH).all<{ key: string; value: string }>();
  const saved = new Map(results.map(r => [r.key, r.value]));
  const code = (await secretCode(`guest-link:${saved.get(BATCH) ?? ''}:${env.CUSTOMER_PASSWORD}`, env)).slice(0, LENGTH);
  const hash = saved.get(KEEPSAKE);
  return { on: saved.get(SWITCH) !== 'off', code, keepsake: hash ? { hash, on: saved.get(KEEPSAKE_SWITCH) !== 'off' } : null };
}

async function signsIn(env: Env, link: GuestLink, given: unknown): Promise<boolean> {
  if (!link.on || typeof given !== 'string') return false;
  // First, so that its switch counts for this code whatever else it is good for.
  if (link.keepsake && await sameSecret(await sha256Hex(given), link.keepsake.hash, env)) return link.keepsake.on;
  return sameSecret(given, link.code, env);
}

/** No code while it is off: a card printed then should not look like it works. `keepsake` is only there when a code is kept. */
const view = (l: GuestLink) => ({ on: l.on, code: l.on ? l.code : null, ...(l.keepsake ? { keepsake: l.keepsake.on } : {}) });

export function registerGuestLinkRoutes(app: Hono<AppEnv>) {
  // { code } from a scanned card. Counted apart from typed passwords, so the one can't block the other.
  app.post('/login/link', async c => {
    if (await limited(c.env.LOGIN_LIMITER, `link:${ip(c)}`)) return fail(c, 429, 'rate_limited', 'Too many attempts, try again in a minute');
    const given = (await jsonBody(c))?.code;
    const link = await guestLink(c.env);
    if (!link || !await signsIn(c.env, link, given)) return fail(c, 403, 'link_off', 'That code no longer signs you in');
    return ok(c, { ok: true, role: 'customer', token: await signToken('customer', c.env) });
  });

  // For whoever prints the cards.
  app.get('/guest-link', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const link = await guestLink(c.env);
    return link ? ok(c, view(link)) : fail(c, 503, 'not_configured', 'There is no guest password, so guests cannot sign in');
  });

  // { on } switches every printed code off or back on. { renew: true } makes a new one, and the old ones never work again.
  // { keepsake } switches only the code that is kept, which a new one leaves alone.
  app.post('/guest-link', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody(c);
    const renew = body?.renew === true;
    const keepsake = body?.keepsake;
    if (!renew && typeof body?.on !== 'boolean' && typeof keepsake !== 'boolean') return fail(c, 400, 'bad_request', 'Send { on }, { renew: true } or { keepsake }');
    if (renew) await saveSetting(c.env, BATCH, newId(8));
    if (typeof body?.on === 'boolean') await saveSetting(c.env, SWITCH, body.on ? 'on' : 'off');
    if (typeof keepsake === 'boolean') await saveSetting(c.env, KEEPSAKE_SWITCH, keepsake ? 'on' : 'off');
    const link = await guestLink(c.env);
    return link ? ok(c, view(link)) : fail(c, 503, 'not_configured', 'There is no guest password, so guests cannot sign in');
  });
}
