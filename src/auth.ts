import type { Env, Role, Session } from './env';

export const ROLES: Role[] = ['owner', 'staff', 'friend', 'customer'];
export const SPEC_ROLES: Role[] = ['owner', 'staff', 'friend'];
export const QUEUE_ROLES: Role[] = ['owner', 'staff'];

const TTL: Record<Role, number> = {
  owner: 24 * 3600,
  staff: 24 * 3600,
  friend: 7 * 24 * 3600,
  customer: 8 * 3600,
};

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(str: string): Uint8Array {
  const pad = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
  return Uint8Array.from(atob(pad), c => c.charCodeAt(0));
}

function key(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

export function tokenVersion(role: Role, env: Env): string {
  const v = (env as unknown as Record<string, string | undefined>)[`${role.toUpperCase()}_TOKEN_VERSION`];
  return String(v || '1');
}

/** `kiosk`: the login belongs to that tablet and ends when it is switched off (src/kiosk.ts). */
export async function signToken(role: Role, env: Env, kiosk?: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = b64url(enc.encode(JSON.stringify({
    sub: role,
    jti: b64url(crypto.getRandomValues(new Uint8Array(12))),
    v: tokenVersion(role, env),
    iat: now,
    exp: now + TTL[role],
    kiosk, // left out of the JSON when there is none
  })));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await key(env.JWT_SECRET, 'sign'), enc.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${b64url(sig)}`;
}

export async function verifyToken(token: string | null, env: Env): Promise<Session | null> {
  if (!token || !env.JWT_SECRET) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    if (JSON.parse(dec.decode(fromB64url(h))).alg !== 'HS256') return null;
    const ok = await crypto.subtle.verify('HMAC', await key(env.JWT_SECRET, 'verify'), fromB64url(s), enc.encode(`${h}.${p}`));
    if (!ok) return null;
    const payload = JSON.parse(dec.decode(fromB64url(p)));
    if (!payload.exp || Date.now() / 1000 > payload.exp) return null;
    if (!ROLES.includes(payload.sub)) return null;
    if (String(payload.v ?? '') !== tokenVersion(payload.sub, env)) return null;
    return { role: payload.sub, jti: String(payload.jti ?? ''), exp: Number(payload.exp), ...(payload.kiosk ? { kiosk: String(payload.kiosk) } : {}) };
  } catch {
    return null;
  }
}

/** A 160-bit hex code for `text` that nobody can work out without our secret. Name the use in `text` ("song-art:..."). */
export async function secretCode(text: string, env: Env): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await key(env.JWT_SECRET, 'sign'), enc.encode(text)));
  return [...mac.subarray(0, 20)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function extractToken(req: Request): string | null {
  const staff = req.headers.get('X-Staff-Token');
  if (staff) return staff.trim();
  const auth = req.headers.get('Authorization') || '';
  return auth.replace(/^Bearer\s+/i, '').trim() || null;
}

// Constant-time comparison via HMAC digests.
export async function sameSecret(given: unknown, expected: string | undefined, env: Env): Promise<boolean> {
  if (!expected || typeof given !== 'string' || !given) return false;
  const k = await key(env.JWT_SECRET, 'sign');
  const [a, b] = await Promise.all([
    crypto.subtle.sign('HMAC', k, enc.encode(given)),
    crypto.subtle.sign('HMAC', k, enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

// Checks every password (so timing doesn't reveal which matched) and returns the role, or null.
export async function roleForPassword(password: unknown, env: Env): Promise<Role | null> {
  const candidates: [Role, string | undefined][] = [
    ['owner', env.OWNER_PASSWORD],
    ['staff', env.STAFF_PASSWORD],
    ['friend', env.FRIEND_PASSWORD],
    ['customer', env.CUSTOMER_PASSWORD],
  ];
  let matched: Role | null = null;
  for (const [role, pw] of candidates) {
    if ((await sameSecret(password, pw, env)) && !matched) matched = role;
  }
  return matched;
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}
