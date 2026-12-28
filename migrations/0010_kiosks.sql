-- Kiosk: a shared tablet that can order and nothing else (src/kiosk.ts).

-- The tablets that are on. Switching one off deletes its row.
CREATE TABLE kiosks (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,    -- SHA-256 of the key the tablet holds
  created_by_role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL       -- unix milliseconds
);

-- Tabs opened on a kiosk. Nobody holds a key to them, so "ready" can't reach a phone: the bar calls the name.
ALTER TABLE tabs ADD COLUMN kiosk INTEGER NOT NULL DEFAULT 0;
