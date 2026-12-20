-- POS v2: tabs, rounds of items, custom requests, 86 list, pause, audit log.
-- The legacy `orders` / `order_events` tables are left untouched (removed in a later PR).
-- All timestamps are ISO-8601 UTC strings written by the Worker (same format as strftime('%Y-%m-%dT%H:%M:%fZ')).

-- Bar nights reuse bar_sessions.
ALTER TABLE bar_sessions ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bar_sessions ADD COLUMN pause_message TEXT;
ALTER TABLE bar_sessions ADD COLUMN last_activity_at TEXT;     -- open / pause / 86 actions (auto-close looks at it)
ALTER TABLE bar_sessions ADD COLUMN closed_reason TEXT;        -- NULL (staff) or 'auto'

-- Drinks marked out for one night.
CREATE TABLE eighty_six (
  night_id TEXT NOT NULL REFERENCES bar_sessions (id),
  slug TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (night_id, slug)
);

-- A guest's identity across logins and nights.
CREATE TABLE tabs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,            -- 4 chars from ABCDEFGHJKMNPQRSTUVWXYZ23456789
  pin_hash TEXT,                        -- hex PBKDF2-SHA256 (100k iterations), NULL = no PIN
  pin_salt TEXT,                        -- hex, per tab
  banned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_tabs_seen ON tabs (last_seen_at);

-- Device keys of a tab. Only the SHA-256 of the key is stored.
CREATE TABLE tab_keys (
  key_hash TEXT PRIMARY KEY,
  tab_id TEXT NOT NULL REFERENCES tabs (id),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tab_keys_tab ON tab_keys (tab_id);

-- Failed PIN recoveries, for the 5-per-hour lockout per tab code.
CREATE TABLE pin_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  at INTEGER NOT NULL                   -- unix milliseconds
);
CREATE INDEX idx_pin_failures_code ON pin_failures (code, at);

-- One submit from a tab: 1-6 items.
CREATE TABLE rounds (
  id TEXT PRIMARY KEY,
  night_id TEXT NOT NULL REFERENCES bar_sessions (id),
  tab_id TEXT NOT NULL REFERENCES tabs (id),
  priority INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,                 -- NULL after 24 h or after a merge
  created_by_role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tab_id, idempotency_key)
);
CREATE INDEX idx_rounds_night ON rounds (night_id, created_at);
CREATE INDEX idx_rounds_tab ON rounds (tab_id, created_at);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  round_id TEXT NOT NULL REFERENCES rounds (id),
  night_id TEXT NOT NULL,               -- copied from the round for the queue / stats queries
  tab_id TEXT NOT NULL,                 -- copied from the round for per-tab limits and history
  position INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('menu', 'custom')),
  cocktail_slug TEXT,
  cocktail_name TEXT NOT NULL,
  custom TEXT,                          -- CustomSpec JSON for custom items
  made_slug TEXT,
  made_name TEXT,
  for_name TEXT,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('received', 'making', 'needs_reply', 'ready', 'completed', 'declined', 'cancelled')),
  status_reason TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  rating INTEGER NOT NULL DEFAULT 0 CHECK (rating IN (-1, 0, 1)),
  ba_cocktail_id INTEGER,
  ba_cocktail_slug TEXT,                -- 'pending' while a save-to-BA call is in flight
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status_at TEXT NOT NULL,              -- time of the last status change (undo windows, auto-close)
  ready_at TEXT,
  completed_at TEXT
);
CREATE INDEX idx_items_round ON items (round_id, position);
CREATE INDEX idx_items_night_status ON items (night_id, status);
CREATE INDEX idx_items_tab_status ON items (tab_id, status);
CREATE INDEX idx_items_ready ON items (status, ready_at);
CREATE INDEX idx_items_created ON items (created_at);

-- Audit log of every status change.
CREATE TABLE item_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  by_role TEXT NOT NULL,                -- owner / staff / friend / customer / guest / system
  reason TEXT,
  at TEXT NOT NULL
);
CREATE INDEX idx_item_events_item ON item_events (item_id);

-- Questions from the bar and guest replies on custom items.
CREATE TABLE item_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL,
  from_side TEXT NOT NULL CHECK (from_side IN ('bar', 'guest')),
  body TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX idx_item_messages_item ON item_messages (item_id, id);

-- Web Push subscriptions can be bound to a tab (POST /push/subscribe with X-Tab-Key).
ALTER TABLE push_subscriptions ADD COLUMN tab_id TEXT;
CREATE INDEX idx_push_tab ON push_subscriptions (tab_id);
