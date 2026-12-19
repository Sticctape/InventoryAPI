// Web Push with Web Crypto only (no Node APIs):
//   RFC 8291 message encryption (aes128gcm content coding, RFC 8188)
//   RFC 8292 VAPID (ES256 JWT in the Authorization header)
import { b64url, fromB64url } from './auth';

const enc = new TextEncoder();

export interface PushTarget {
  endpoint: string;
  p256dh: string; // base64url, 65-byte uncompressed P-256 point
  auth: string;   // base64url, 16 bytes
}

export interface VapidKeys {
  publicKey: string;  // base64url, 65-byte uncompressed P-256 point
  privateKey: string; // base64url, 32-byte scalar
  subject: string;    // mailto: or https: contact
}

// Push services we will deliver to. Endpoints come from browsers, so anything else is refused
// at subscribe time; this keeps the Worker from being used to POST to arbitrary URLs.
const PUSH_HOST_SUFFIXES = [
  'fcm.googleapis.com',            // Chrome, Edge on Android, most Android browsers
  'android.googleapis.com',
  'push.services.mozilla.com',     // Firefox
  'push.apple.com',                // Safari / iOS home screen apps (web.push.apple.com)
  'notify.windows.com',            // Edge on Windows (WNS)
];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOST_SUFFIXES.some(s => host === s || host.endsWith(`.${s}`));
}

function bytes(b64: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(fromB64url(b64));
}

export function validKey(b64: unknown, length: number, firstByte?: number): b64 is string {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(b64) || b64.length > 200) return false;
  try {
    const b = bytes(b64.replace(/=+$/, ''));
    return b.length === length && (firstByte === undefined || b[0] === firstByte);
  } catch {
    return false;
  }
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

export const RECORD_SIZE = 4096;
// One record: plaintext + 1 delimiter byte + 16 byte tag must fit in RECORD_SIZE.
export const MAX_PAYLOAD = RECORD_SIZE - 17;

export interface EncryptOptions {
  // For tests only: fixed salt and sender key pair.
  salt?: Uint8Array<ArrayBuffer>;
  senderKeys?: CryptoKeyPair;
}

// RFC 8291 section 3.4 / RFC 8188: a single aes128gcm record with header
// salt(16) || rs(4, big endian) || idlen(1) || keyid(65 = sender public key) || ciphertext.
export async function encryptPayload(target: PushTarget, plaintext: Uint8Array, opts: EncryptOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  if (plaintext.length > MAX_PAYLOAD) throw new Error('Push payload too large');
  const uaPublic = bytes(target.p256dh);
  const authSecret = bytes(target.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error('Invalid subscription keys');

  const sender = opts.senderKeys ?? await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', sender.publicKey) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  // The runtime property is `public` (workers-types spells it `$public` because it is a reserved word).
  const ecdh = { name: 'ECDH', public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdh, sender.privateKey, 256));

  // IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info" || 0x00 || ua_public || as_public, 32)
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);

  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  // Last (and only) record: plaintext followed by the 0x02 delimiter, no extra padding.
  const record = concat(plaintext, new Uint8Array([2]));
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aes, record));

  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = asPublic.length;
  return concat(header, asPublic, ciphertext);
}

// RFC 8292: Authorization: vapid t=<ES256 JWT>, k=<public key>
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const pub = bytes(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('Invalid VAPID public key');
  const jwk: JsonWebKey = {
    kty: 'EC', crv: 'P-256', ext: false,
    x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), d: keys.privateKey.replace(/=+$/, ''),
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: now + 12 * 3600, sub: keys.subject })));
  // Web Crypto ECDSA signatures are already IEEE P1363 (r || s), which is what JWS ES256 uses.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${b64url(pub)}`;
}

export interface SendOptions {
  ttl?: number;                               // seconds the push service may hold the message
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  topic?: string;                             // replaces an undelivered message with the same topic
}

export async function sendPush(target: PushTarget, payload: unknown, keys: VapidKeys, opts: SendOptions = {}): Promise<Response> {
  if (!isAllowedPushEndpoint(target.endpoint)) throw new Error('Push endpoint not allowed');
  const body = await encryptPayload(target, enc.encode(JSON.stringify(payload)));
  const headers: Record<string, string> = {
    Authorization: await vapidAuthorization(target.endpoint, keys),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 3600),
    Urgency: opts.urgency ?? 'high',
  };
  if (opts.topic && /^[A-Za-z0-9_-]{1,32}$/.test(opts.topic)) headers.Topic = opts.topic;
  return fetch(target.endpoint, { method: 'POST', headers, body });
}
