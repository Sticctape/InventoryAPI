// Prints a new VAPID key pair for Web Push (base64url, the same format as `npx web-push generate-vapid-keys`).
// Usage: npm run vapid:keys
const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url');
const { d: privateKey } = await crypto.subtle.exportKey('jwk', keys.privateKey);
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
