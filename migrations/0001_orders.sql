-- Bar nights: ordering is only possible while a session is open.
CREATE TABLE bar_sessions (
  id TEXT PRIMARY KEY,
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT,
  opened_by TEXT NOT NULL
);
CREATE INDEX idx_bar_sessions_open ON bar_sessions (closed_at);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  bar_session_id TEXT NOT NULL REFERENCES bar_sessions (id),
  session_hash TEXT NOT NULL,          -- sha256 of the ordering token's jti
  guest_name TEXT NOT NULL,
  cocktail_slug TEXT NOT NULL,
  cocktail_name TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty BETWEEN 1 AND 4),
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('Received', 'Making', 'Ready', 'Picked Up', 'Declined', 'Cancelled')),
  status_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_orders_session ON orders (bar_session_id, status);
CREATE INDEX idx_orders_owner ON orders (session_hash);

CREATE TABLE order_events (
  order_id TEXT NOT NULL REFERENCES orders (id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  by_role TEXT NOT NULL
);
CREATE INDEX idx_order_events_order ON order_events (order_id);
