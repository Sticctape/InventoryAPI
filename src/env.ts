export type Role = 'owner' | 'staff' | 'friend' | 'customer';

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  LOGIN_LIMITER?: RateLimit;
  ORDER_LIMITER?: RateLimit;
  ORDER_IP_LIMITER?: RateLimit;

  // Bar Assistant (v6) behind Cloudflare Access
  BA_URL: string;                 // e.g. https://bar-api.streeter.cc
  BA_BAR: string;                 // bar slug or id
  BA_ACCESS_CLIENT_ID?: string;   // Cloudflare Access service token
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
