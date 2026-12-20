-- At most one open bar night, and a per-IP cap on failed PIN recoveries.

-- Two "Open bar" taps at the same moment could create two open nights. Before the unique index can be
-- created, fold any extra open nights into the newest one (their rounds, items, legacy orders and 86
-- list move over: they were the same evening) and close them with closed_reason 'duplicate'.
UPDATE rounds SET night_id = (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1)
  WHERE night_id IN (SELECT id FROM bar_sessions WHERE closed_at IS NULL)
    AND night_id != (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1);
UPDATE items SET night_id = (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1)
  WHERE night_id IN (SELECT id FROM bar_sessions WHERE closed_at IS NULL)
    AND night_id != (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1);
UPDATE orders SET bar_session_id = (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1)
  WHERE bar_session_id IN (SELECT id FROM bar_sessions WHERE closed_at IS NULL)
    AND bar_session_id != (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1);
INSERT OR IGNORE INTO eighty_six (night_id, slug, created_at)
  SELECT (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1), slug, created_at
  FROM eighty_six
  WHERE night_id IN (SELECT id FROM bar_sessions WHERE closed_at IS NULL)
    AND night_id != (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1);
UPDATE bar_sessions SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
  WHERE closed_at IS NULL
    AND id != (SELECT id FROM bar_sessions WHERE closed_at IS NULL ORDER BY opened_at DESC, id DESC LIMIT 1);

-- Every open night has the same key (1), so a second open night is a UNIQUE violation.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_night ON bar_sessions ((closed_at IS NULL)) WHERE closed_at IS NULL;

-- Failed PIN recoveries per client IP (CF-Connecting-IP), for a daily cap across all tab codes.
-- Rows older than 24 h are pruned by the 5-minute cron.
CREATE TABLE IF NOT EXISTS pin_ip_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  at INTEGER NOT NULL                   -- unix milliseconds
);
CREATE INDEX IF NOT EXISTS idx_pin_ip_failures_ip ON pin_ip_failures (ip, at);
