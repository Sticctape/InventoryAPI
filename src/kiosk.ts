// Kiosk: a shared tablet by the bar. Staff trade their login for a kiosk key, which can send rounds and nothing else.
// The key travels in its own header and never becomes a session, so every other route sees a signed-out visitor.
import type { Context, Hono } from 'hono';
import { QUEUE_ROLES, b64url, roleForPassword, sha256Hex } from './auth';
import type { AppEnv, Env } from './env';
import { ip, jsonBody, limited } from './http';
import { newId } from './nights';
import { barState } from './pos';
import { fail, needStaff, ok, parseRoundItems, submitRound } from './pos-routes';
import { TAB_NAME_MAX, dropUnusedTab, insertTab, isTabKey } from './tabs';
import { cleanText } from './text';

type C = Context<AppEnv>;

export const KIOSK_TTL_MS = 18 * 3600_000; // one party, with time to set up before it

export const MAX_KIOSKS = 5;
// A phone's tab may have 8 drinks on the way. Every kiosk round is a new tab, so the kiosks share one limit instead:
// drinks from all of them that nobody has started on yet.
export const KIOSK_MAX_WAITING = 30;

interface KioskRow { id: string; created_at: string; expires_at: number }

const view = (k: KioskRow) => ({ id: k.id, created_at: k.created_at, expires_at: new Date(k.expires_at).toISOString() });

async function needKiosk(c: C): Promise<KioskRow | Response> {
  const key = c.req.header('X-Kiosk-Key');
  const row = isTabKey(key)
    ? await c.env.DB.prepare('SELECT id, created_at, expires_at FROM kiosks WHERE key_hash = ? AND expires_at > ?')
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

const switchOff = async (env: Env, id: string) => (await env.DB.prepare('DELETE FROM kiosks WHERE id = ?').bind(id).run()).meta.changes > 0;

export function registerKioskRoutes(app: Hono<AppEnv>) {
  // ---- Staff ----

  app.post('/kiosks', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const key = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const at = Date.now();
    const on = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM kiosks WHERE expires_at > ?').bind(at).first<{ n: number }>();
    if ((on?.n ?? 0) >= MAX_KIOSKS) return fail(c, 409, 'too_many_kiosks', `${MAX_KIOSKS} kiosks are on already. Switch one off from the queue first.`);
    const kiosk: KioskRow = { id: newId(8), created_at: new Date(at).toISOString(), expires_at: at + KIOSK_TTL_MS };
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM kiosks WHERE expires_at <= ?').bind(at),
      c.env.DB.prepare('INSERT INTO kiosks (id, key_hash, created_by_role, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(kiosk.id, await sha256Hex(key), r, kiosk.created_at, kiosk.expires_at),
    ]);
    return ok(c, { kiosk: view(kiosk), kiosk_key: key }, 201);
  });

  app.get('/kiosks', async c => {
    const r = needStaff(c);
    if (r instanceof Response) return r;
    const rows = (await c.env.DB.prepare('SELECT id, created_at, expires_at FROM kiosks WHERE expires_at > ? ORDER BY created_at')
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

  app.post('/kiosk/leave', async c => {
    const k = await needKiosk(c);
    if (k instanceof Response) return k;
    if (await limited(c.env.LOGIN_LIMITER, `login:${ip(c)}`)) return fail(c, 429, 'rate_limited', 'Too many attempts, try again in a minute');
    const who = await roleForPassword((await jsonBody(c))?.password, c.env);
    if (!who || !QUEUE_ROLES.includes(who)) return fail(c, 403, 'bad_password', 'That is not the staff password');
    await switchOff(c.env, k.id);
    return ok(c, { ok: true });
  });
}
