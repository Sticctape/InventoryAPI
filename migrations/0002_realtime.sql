-- Phase 4: realtime queue tickets and Web Push subscriptions.

-- One-time tickets for the bar queue WebSocket. Only the SHA-256 of the ticket is stored.
-- Each ticket is valid for 30 seconds and is deleted when used.
CREATE TABLE ws_tickets (
  ticket_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  session_exp INTEGER NOT NULL,        -- unix seconds: the issuing token's exp; the socket closes after it
  expires_at INTEGER NOT NULL          -- unix milliseconds
);
CREATE INDEX idx_ws_tickets_expiry ON ws_tickets (expires_at);

-- Web Push subscriptions, tied to the signed-in session that created them.
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,          -- sha256 of the token's jti, same as orders.session_hash
  p256dh TEXT NOT NULL,                -- base64url client public key
  auth TEXT NOT NULL,                  -- base64url client auth secret
  expires_at INTEGER NOT NULL,         -- unix seconds: the token's exp
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_push_session ON push_subscriptions (session_hash);
CREATE INDEX idx_push_expiry ON push_subscriptions (expires_at);
