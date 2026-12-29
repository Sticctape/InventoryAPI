-- Switches for the whole bar that stay as they are from one night to the next (src/pos.ts).
-- An older Worker runs fine with this.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Guests may order any drink the bar can make, not only what is on tonight's menu. Staff switch it on /queue/.
INSERT INTO settings (key, value, updated_at) VALUES ('off_menu', 'on', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
