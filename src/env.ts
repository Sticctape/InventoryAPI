export type Role = 'owner' | 'staff' | 'friend' | 'customer';

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  LOGIN_LIMITER?: RateLimit;
  ORDER_LIMITER?: RateLimit;
  ORDER_IP_LIMITER?: RateLimit;

  // Bar Assistant (v6). The bar stays private; the Worker reads it with a read-only token.
  BA_URL: string;                 // e.g. https://bar-api.streeter.cc
  BA_BAR: string;                 // numeric bar id
  BA_TOKEN: string;               // personal access token: cocktails.read, ingredients.read, bars.read, menu.read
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
}

export interface Session {
  role: Role;
  jti: string;
}

export type AppEnv = { Bindings: Env; Variables: { session: Session | null } };
