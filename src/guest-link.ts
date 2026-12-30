// The code inside the QR codes on the cards: whoever scans one is signed in as a guest without typing the password.
// It is worked out from the guest password and our secret, so it stops with that password and the database never holds it.
// The owner can also switch it off, or make a new one, without a new password.
import type { Hono } from 'hono';
import { sameSecret, secretCode, signToken } from './auth';
import type { AppEnv, Env } from './env';
import { ip, jsonBody, limited } from './http';
import { newId } from './nights';
import { saveSetting } from './pos';
import { fail, needOwner, needStaff, ok } from './pos-routes';

const SWITCH = 'guest_link';      // 'off', else on
const BATCH = 'guest_link_batch'; // changes when the owner wants a new code
const LENGTH = 24;                // 96 bits: nobody guesses that, and the QR code stays easy to scan

interface GuestLink { on: boolean; code: string }

/** Null without a guest password: then there is no guest sign-in at all. */
async function guestLink(env: Env): Promise<GuestLink | null> {
  if (!env.CUSTOMER_PASSWORD) return null;
  const { results } = await env.DB.prepare('SELECT key, value FROM settings WHERE key IN (?, ?)').bind(SWITCH, BATCH)
    .all<{ key: string; value: string }>();
  const saved = new Map(results.map(r => [r.key, r.value]));
  const code = (await secretCode(`guest-link:${saved.get(BATCH) ?? ''}:${env.CUSTOMER_PASSWORD}`, env)).slice(0, LENGTH);
  return { on: saved.get(SWITCH) !== 'off', code };
}

/** No code while it is off: a card printed then should not look like it works. */
const view = (l: GuestLink) => ({ on: l.on, code: l.on ? l.code : null });

export function registerGuestLinkRoutes(app: Hono<AppEnv>) {
  // { code } from a scanned card. Counted apart from typed passwords, so the one can't block the other.
  app.post('/login/link', async c => {
    if (await limited(c.env.LOGIN_LIMITER, `link:${ip(c)}`)) return fail(c, 429, 'rate_limited', 'Too many attempts, try again in a minute');
    const given = (await jsonBody(c))?.code;
    const link = await guestLink(c.env);
    if (!link?.on || !await sameSecret(given, link.code, c.env)) return fail(c, 403, 'link_off', 'That code no longer signs you in');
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
  app.post('/guest-link', async c => {
    const r = needOwner(c);
    if (r instanceof Response) return r;
    const body = await jsonBody(c);
    const renew = body?.renew === true;
    if (!renew && typeof body?.on !== 'boolean') return fail(c, 400, 'bad_request', 'Send { on } or { renew: true }');
    if (renew) await saveSetting(c.env, BATCH, newId(8));
    if (typeof body?.on === 'boolean') await saveSetting(c.env, SWITCH, body.on ? 'on' : 'off');
    const link = await guestLink(c.env);
    return link ? ok(c, view(link)) : fail(c, 503, 'not_configured', 'There is no guest password, so guests cannot sign in');
  });
}
