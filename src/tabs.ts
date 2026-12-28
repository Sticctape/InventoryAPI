// Tabs: a guest's identity across logins, devices and nights.
//   - tab key: 32 random bytes (43 chars base64url) kept on the phone; only its SHA-256 is stored.
//   - code: 4 chars shown as "#K7QD"; with an optional 4-digit PIN it recovers the tab on a new device.
import { b64url, sha256Hex } from './auth';
import type { Env } from './env';
import { newId } from './nights';

export const TAB_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0 O 1 I L
export const TAB_NAME_MAX = 40;
export const PIN_ITERATIONS = 20_000;
export const LEGACY_PIN_ITERATIONS = 100_000;
export const PIN_LOCK_FAILURES = 5;                // wrong tries one guesser gets per tab code per hour
export const PIN_CODE_LOCK_FAILURES = 10;          // wrong tries per tab code per hour from everyone together
export const PIN_LOCK_WINDOW_MS = 3600_000;
export const PIN_IP_FAILURES = 100;              // failed recoveries per client IP (IPv6: per /64), across all tab codes.
                                                 // A whole party shares one home IPv4, so keep this generous.
export const PIN_IP_WINDOW_MS = 24 * 3600_000;
export const LAST_SEEN_EVERY_MS = 5 * 60_000;

export interface TabRow {
  id: string;
  name: string;
  code: string;
  pin_hash: string | null;
  pin_salt: string | null;
  banned: number;
  created_at: string;
  last_seen_at: string;
  kiosk: number; // opened on a kiosk (src/kiosk.ts): no phone holds its key
}

export interface Tab {
  id: string;
  name: string;
  code: string;
  has_pin: boolean;
  banned: boolean;
  created_at: string;
  drinks_tonight: number;
  kiosk: boolean;
}

const enc = new TextEncoder();
const now = () => new Date().toISOString();

export function isTabKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(key);
}

export function isPin(pin: unknown): pin is string {
  return typeof pin === 'string' && /^\d{4}$/.test(pin);
}

export function normalizeCode(code: unknown): string {
  return typeof code === 'string' ? code.trim().replace(/^#/, '').toUpperCase() : '';
}

export function isTabCode(code: string): boolean {
  return code.length === 4 && [...code].every(ch => TAB_CODE_ALPHABET.includes(ch));
}

export function randomCode(): string {
  // Rejection sampling keeps every character equally likely.
  const out: string[] = [];
  while (out.length < 4) {
    for (const b of crypto.getRandomValues(new Uint8Array(8))) {
      if (b < 248 && out.length < 4) out.push(TAB_CODE_ALPHABET[b % 31]!);
    }
  }
  return out.join('');
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], h => Number.parseInt(h, 16));

// Stored as "pbkdf2$<iterations>$<hex>" so the cost can change without breaking stored hashes. A
// 4-digit PIN's real protection is the lockouts in recoverTab(), not hash cost, and Workers
// CPU time is limited, so 20k iterations. A bare 64-char hex hash is the earlier 100k format.
export async function pinHash(pin: string, saltHex: string, iterations = PIN_ITERATIONS): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations }, key, 256,
  );
  return `pbkdf2$${iterations}$${hex(new Uint8Array(bits))}`;
}

// The iteration count of a stored hash, or null if the format is unknown.
export function pinIterations(stored: string): number | null {
  if (/^[0-9a-f]{64}$/.test(stored)) return LEGACY_PIN_ITERATIONS;
  const m = /^pbkdf2\$(\d{4,7})\$[0-9a-f]{64}$/.exec(stored);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1000 && n <= 1_000_000 ? n : null;
}

export async function newPin(pin: string) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { pin_salt: salt, pin_hash: await pinHash(pin, salt) };
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Always runs PBKDF2 once, also for tabs without a PIN, so timing does not tell them apart.
export async function pinMatches(tab: TabRow | null, pin: string): Promise<boolean> {
  const salt = tab?.pin_salt ?? '00'.repeat(16);
  const stored = tab?.pin_hash ?? null;
  const iterations = (stored && pinIterations(stored)) || PIN_ITERATIONS;
  const got = await pinHash(pin, salt, iterations);
  if (!stored) return false;
  const want = stored.startsWith('pbkdf2$') ? stored : `pbkdf2$${iterations}$${stored}`;
  return timingSafeEqual(got, want);
}

// Phones ask for this every 5 seconds and D1 bills every row it looks at. So one guest's drinks are counted from that
// guest's own: the "+" rules out the night index, which would read every drink of the night.
export async function drinksTonight(env: Env, tabIds: string[]): Promise<Map<string, number>> {
  if (!tabIds.length) return new Map();
  const night = await env.DB.prepare('SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC LIMIT 1').first<{ id: string }>();
  if (!night) return new Map();
  if (tabIds.length === 1) {
    const mine = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM items WHERE tab_id = ? AND +night_id = ? AND status NOT IN ('declined','cancelled')",
    ).bind(tabIds[0], night.id).first<{ n: number }>();
    return new Map([[tabIds[0]!, mine?.n ?? 0]]);
  }
  const all = (await env.DB.prepare(
    "SELECT tab_id, COUNT(*) AS n FROM items WHERE night_id = ? AND status NOT IN ('declined','cancelled') GROUP BY tab_id",
  ).bind(night.id).all<{ tab_id: string; n: number }>()).results;
  return new Map(all.map(r => [r.tab_id, r.n]));
}

export function publicTab(t: TabRow, drinks = 0): Tab {
  return {
    id: t.id, name: t.name, code: t.code, has_pin: !!t.pin_hash, banned: !!t.banned,
    created_at: t.created_at, drinks_tonight: drinks, kiosk: !!t.kiosk,
  };
}

export async function tabView(env: Env, t: TabRow): Promise<Tab> {
  return publicTab(t, (await drinksTonight(env, [t.id])).get(t.id) ?? 0);
}

export async function getTab(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM tabs WHERE id = ?').bind(id).first<TabRow>();
}

export async function tabByCode(env: Env, code: string) {
  return env.DB.prepare('SELECT * FROM tabs WHERE code = ?').bind(code).first<TabRow>();
}

export async function tabByKey(env: Env, key: string) {
  return env.DB.prepare('SELECT t.* FROM tab_keys k JOIN tabs t ON t.id = k.tab_id WHERE k.key_hash = ?')
    .bind(await sha256Hex(key)).first<TabRow>();
}

// Adds a device key to the tab and returns it (the only time the raw key exists server-side).
export async function issueKey(env: Env, tabId: string): Promise<string> {
  const key = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare('INSERT INTO tab_keys (key_hash, tab_id, created_at) VALUES (?, ?, ?)')
    .bind(await sha256Hex(key), tabId, now()).run();
  return key;
}

export async function createTab(env: Env, name: string, pin: string | null): Promise<{ tab: TabRow; key: string }> {
  const id = newId(8);
  if (!(await insertTab(env, { id, name, pin, kiosk: false }))) throw new Error('tab id already in use');
  return { tab: (await getTab(env, id))!, key: await issueKey(env, id) };
}

// Leaves a tab that already has this id as it is, and says whether a tab was added.
export async function insertTab(env: Env, t: { id: string; name: string; pin: string | null; kiosk: boolean }): Promise<boolean> {
  const at = now();
  const p = t.pin ? await newPin(t.pin) : { pin_hash: null, pin_salt: null };
  for (let attempt = 0; ; attempt++) {
    const code = randomCode();
    try {
      const res = await env.DB.prepare(
        `INSERT INTO tabs (id, name, code, pin_hash, pin_salt, banned, created_at, last_seen_at, kiosk)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      ).bind(t.id, t.name, code, p.pin_hash, p.pin_salt, at, at, t.kiosk ? 1 : 0).run();
      return res.meta.changes > 0;
    } catch (err) {
      // Code collision: try another. 31^4 = 923k codes, so this is rare.
      if (attempt >= 20 || !/UNIQUE/i.test(String(err))) throw err;
    }
  }
}

export async function dropUnusedTab(env: Env, id: string) {
  await env.DB.prepare('DELETE FROM tabs WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM rounds WHERE tab_id = ?1)').bind(id).run();
}

export async function touchTab(env: Env, tabId: string) {
  const at = new Date();
  await env.DB.prepare('UPDATE tabs SET last_seen_at = ? WHERE id = ? AND last_seen_at < ?')
    .bind(at.toISOString(), tabId, new Date(at.getTime() - LAST_SEEN_EVERY_MS).toISOString()).run();
}

// Forgets this device: its tab key, the push subscription it names (when bound to this tab), and every
// subscription of this tab registered by the same login, so the tab's drink updates stop arriving here.
export async function forgetKey(env: Env, key: string, tabId: string, sessionHash: string, endpoint: string | null) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM tab_keys WHERE key_hash = ?').bind(await sha256Hex(key)),
    env.DB.prepare('DELETE FROM push_subscriptions WHERE tab_id = ? AND (session_hash = ? OR endpoint = ?)')
      .bind(tabId, sessionHash, endpoint ?? ''),
  ]);
}

export async function updateTab(env: Env, id: string, patch: { name?: string; pin?: string | null; banned?: boolean }) {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) { sets.push('name = ?'); args.push(patch.name); }
  if (patch.banned !== undefined) { sets.push('banned = ?'); args.push(patch.banned ? 1 : 0); }
  if (patch.pin !== undefined) {
    const p = patch.pin ? await newPin(patch.pin) : { pin_hash: null, pin_salt: null };
    sets.push('pin_hash = ?', 'pin_salt = ?');
    args.push(p.pin_hash, p.pin_salt);
  }
  if (sets.length) await env.DB.prepare(`UPDATE tabs SET ${sets.join(', ')} WHERE id = ?`).bind(...args, id).run();
  return getTab(env, id);
}

export type RecoverResult =
  | { ok: true; tab: TabRow }
  | { ok: false; reason: 'locked' | 'code_locked' | 'ip_locked' | 'bad_pin' };

// The per-code ceiling: PIN_CODE_LOCK_FAILURES unless the var of that name says otherwise. "off" (or 5)
// brings back the earlier rule: 5 wrong tries from anyone lock the tab's PIN for everyone.
export function codeLockFailures(env: Env): number {
  const v = (env.PIN_CODE_LOCK_FAILURES ?? '').trim().toLowerCase();
  if (v === 'off') return PIN_LOCK_FAILURES;
  const n = Number(v);
  return Number.isInteger(n) && n >= PIN_LOCK_FAILURES && n <= 1000 ? n : PIN_CODE_LOCK_FAILURES;
}

// Who is guessing: a short hash of the login's id, so one guest's wrong tries are counted apart from
// everyone else's. A new login is a new guesser, which is why the per-code ceiling below still exists.
export async function guesser(jti: string): Promise<string> {
  return (await sha256Hex(`pin-guesser:${jti}`)).slice(0, 32);
}

// IPv6 clients can rotate addresses within their /64, so the per-IP cap counts the /64 prefix.
export function ipBucket(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${full.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// PIN recovery, with three limits on wrong tries:
//   - per guesser and tab code: PIN_LOCK_FAILURES an hour. Only that guesser is locked, so someone who
//     keeps typing wrong PINs against a code (their own typo, or on purpose) cannot lock its owner out.
//   - per tab code, everyone together: codeLockFailures() an hour. Logins are free to make, so this is
//     what keeps a 4-digit PIN from being walked through with a fresh login every 5 tries. It leaves the
//     tab's owner their own 5 tries after one other login has used up its 5.
//   - per client IP, all codes: PIN_IP_FAILURES a day (so one client cannot walk through many tabs).
// The attempt is recorded before the PIN is checked, so parallel guesses cannot get past a limit. A
// refused attempt is removed again: retrying while locked neither extends a lock nor counts toward the
// other limits. A success removes this guesser's tries for the code (nobody else's) and this attempt
// of the IP's.
export async function recoverTab(env: Env, code: string, pin: string, rawIp: string, who: string): Promise<RecoverResult> {
  const t = Date.now();
  const ip = ipBucket(rawIp);
  const since = t - PIN_LOCK_WINDOW_MS;
  const [mine, mineIp, byWho, byCode, byIp] = await env.DB.batch([
    env.DB.prepare('INSERT INTO pin_failures (code, at, who) VALUES (?, ?, ?) RETURNING id').bind(code, t, who),
    env.DB.prepare('INSERT INTO pin_ip_failures (ip, at) VALUES (?, ?) RETURNING id').bind(ip, t),
    env.DB.prepare('SELECT COUNT(*) AS n FROM pin_failures WHERE code = ? AND who = ? AND at > ?').bind(code, who, since),
    env.DB.prepare('SELECT COUNT(*) AS n FROM pin_failures WHERE code = ? AND at > ?').bind(code, since),
    env.DB.prepare('SELECT COUNT(*) AS n FROM pin_ip_failures WHERE ip = ? AND at > ?').bind(ip, t - PIN_IP_WINDOW_MS),
  ]);
  const id = (r: typeof mine) => (r?.results as { id: number }[] | undefined)?.[0]?.id ?? null;
  const count = (r: typeof mine) => (r?.results as { n: number }[] | undefined)?.[0]?.n ?? 0;
  const forget = (mineToo: boolean) => env.DB.batch([
    env.DB.prepare('DELETE FROM pin_ip_failures WHERE id = ?').bind(id(mineIp)),
    mineToo
      ? env.DB.prepare('DELETE FROM pin_failures WHERE code = ? AND who = ?').bind(code, who)
      : env.DB.prepare('DELETE FROM pin_failures WHERE id = ?').bind(id(mine)),
  ]);
  const reason = count(byIp) > PIN_IP_FAILURES ? 'ip_locked'
    : count(byWho) > PIN_LOCK_FAILURES ? 'locked'
    : count(byCode) > codeLockFailures(env) ? 'code_locked' : null;
  if (reason) {
    await forget(false);
    return { ok: false, reason };
  }
  const tab = isTabCode(code) ? await tabByCode(env, code) : null;
  if (!(await pinMatches(tab, pin))) return { ok: false, reason: 'bad_pin' };
  await forget(true);
  return { ok: true, tab: tab! };
}

// Moves rounds, items, device keys and push subscriptions to `into`, then deletes the source tab.
export async function mergeTabs(env: Env, fromId: string, intoId: string) {
  await env.DB.batch([
    env.DB.prepare('UPDATE rounds SET tab_id = ?, idempotency_key = NULL WHERE tab_id = ?').bind(intoId, fromId),
    env.DB.prepare('UPDATE items SET tab_id = ? WHERE tab_id = ?').bind(intoId, fromId),
    env.DB.prepare('UPDATE tab_keys SET tab_id = ? WHERE tab_id = ?').bind(intoId, fromId),
    env.DB.prepare('UPDATE push_subscriptions SET tab_id = ? WHERE tab_id = ?').bind(intoId, fromId),
    env.DB.prepare('DELETE FROM tabs WHERE id = ?').bind(fromId),
  ]);
}

// Deletes the tab and everything that belongs to it.
export async function deleteTab(env: Env, id: string) {
  const items = 'SELECT id FROM items WHERE tab_id = ?';
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM item_messages WHERE item_id IN (${items})`).bind(id),
    env.DB.prepare(`DELETE FROM item_events WHERE item_id IN (${items})`).bind(id),
    env.DB.prepare('DELETE FROM items WHERE tab_id = ?').bind(id),
    env.DB.prepare('DELETE FROM rounds WHERE tab_id = ?').bind(id),
    env.DB.prepare('DELETE FROM tab_keys WHERE tab_id = ?').bind(id),
    env.DB.prepare('DELETE FROM push_subscriptions WHERE tab_id = ?').bind(id),
    env.DB.prepare('DELETE FROM pin_failures WHERE code = (SELECT code FROM tabs WHERE id = ?)').bind(id),
    env.DB.prepare('DELETE FROM tabs WHERE id = ?').bind(id),
  ]);
}

export async function listTabs(env: Env, q: string): Promise<Tab[]> {
  const like = `%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`;
  const rows = (await env.DB.prepare(
    `SELECT * FROM tabs WHERE (? = '' OR name LIKE ? ESCAPE '\\' OR code LIKE ? ESCAPE '\\')
     ORDER BY last_seen_at DESC LIMIT 200`,
  ).bind(q, like, like).all<TabRow>()).results;
  const counts = await drinksTonight(env, rows.map(r => r.id));
  return rows.map(r => publicTab(r, counts.get(r.id) ?? 0));
}
