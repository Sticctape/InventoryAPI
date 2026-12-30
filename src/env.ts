export type Role = 'owner' | 'staff' | 'friend' | 'customer';

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  PHOTOS?: R2Bucket;              // durable copy of public cocktail photos (optional: proxy still works without it)
  LOGIN_LIMITER?: RateLimit;
  ORDER_LIMITER?: RateLimit;
  ORDER_IP_LIMITER?: RateLimit;
  PHOTO_LIMITER?: RateLimit;      // photo requests that miss the edge and R2 and go to Bar Assistant, per IP
  TAB_LIMITER?: RateLimit;        // POST /tabs per IP
  PIN_LIMITER?: RateLimit;        // POST /tabs/recover per IP

  // Bar Assistant (v6). The bar stays private; the Worker reads it with a read-only token.
  BA_URL: string;                 // e.g. https://bar-api.streeter.cc
  BA_BAR: string;                 // numeric bar id
  BA_TOKEN: string;               // personal access token: cocktails.read, ingredients.read, bars.read, menu.read
  BA_WRITE_TOKEN?: string;        // optional PAT for "save to Bar Assistant": cocktails.write + cocktails.read
  BA_DRAFT_BAR?: string;          // bar that saved custom drinks go to (default "2", Bar Back)
  BA_SHELF_TOKEN?: string;        // optional, may change the bar's stock and add ingredients (ability *, from a user of its own): see README "Stock"
  BA_RATINGS_TOKEN?: string;      // optional PAT of the "Guests" member, for guest ratings: cocktails.read + cocktails.write
  BA_UI_URL?: string;             // Bar Assistant's own pages, linked for the owner only
  BA_ACCESS_CLIENT_ID?: string;   // optional Cloudflare Access service token, if the API host is ever put behind Access
  BA_ACCESS_CLIENT_SECRET?: string;

  // Auth
  JWT_SECRET: string;
  OWNER_PASSWORD?: string;
  STAFF_PASSWORD?: string;
  FRIEND_PASSWORD?: string;
  CUSTOMER_PASSWORD?: string;
  OWNER_TOKEN_VERSION?: string;
  STAFF_TOKEN_VERSION?: string;
  FRIEND_TOKEN_VERSION?: string;
  CUSTOMER_TOKEN_VERSION?: string;

  // CORS
  ALLOWED_ORIGINS: string;        // comma-separated

  // Realtime queue (Durable Object). Optional only so unit tests can run without it.
  QUEUE_HUB?: DurableObjectNamespace;

  // ntfy alert to the owner on each new order (skipped when NTFY_URL is unset).
  NTFY_URL?: string;              // full topic URL, e.g. https://ntfy.example.com/streeters
  NTFY_TOKEN?: string;            // optional access token, sent as Bearer

  // Cocktail creator (homelab service behind a Cloudflare Access service token). Routes return 503 when unset.
  CREATOR_URL?: string;                  // e.g. https://creator-api.streeter.cc
  CREATOR_TOKEN?: string;                // shared secret, sent as X-Creator-Token
  CREATOR_ACCESS_CLIENT_ID?: string;     // Cloudflare Access service token for the creator hostname
  CREATOR_ACCESS_CLIENT_SECRET?: string;
  CREATOR_LIMITER?: RateLimit;           // POST /creator/creations per requester (tab or login)
  CREATOR_IP_LIMITER?: RateLimit;        // POST /creator/creations per IP (whole party behind one home IP)

  // Now playing (src/spotify.ts). No song is shown when these are unset.
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;

  // Abuse limits (migration 0016). "off" puts that one limit back to how it was; see README "Abuse limits".
  PIN_CODE_LOCK_FAILURES?: string;       // wrong PINs per tab code per hour from everyone together (default 10)
  ALERT_LIMITS?: string;                 // phone alerts for new rounds
  CREATOR_GUEST_POOL?: string;           // the creator's shared pool for guests the bar has not served yet

  // Web Push to guests (push endpoints return 503 when these are unset).
  VAPID_PUBLIC_KEY?: string;      // base64url, 65-byte uncompressed P-256 point
  VAPID_PRIVATE_KEY?: string;     // base64url, 32-byte private scalar
  VAPID_SUBJECT?: string;         // mailto:you@example.com
}

export interface Session {
  role: Role;
  jti: string;
  exp: number;                    // unix seconds
  kiosk?: string;                 // opened with the PIN of this kiosk, and over when that is switched off
}

export type AppEnv = { Bindings: Env; Variables: { session: Session | null } };
