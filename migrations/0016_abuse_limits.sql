-- Abuse limits: who guessed a tab PIN, which order alerts went to the owner's phone, and which creator
-- requests came from guests the bar has not served yet. Additive only: an older Worker runs fine with it.
-- The new Worker needs it for PIN recovery, so apply it before deploying.

-- PIN recovery: the 5-wrong-tries lock is now per guesser (src/tabs.ts). `who` is a short hash of the
-- guesser's login. Rows written before this migration, or by an older Worker, have NULL and count only
-- toward the per-code ceiling.
ALTER TABLE pin_failures ADD COLUMN who TEXT;

-- One row per phone alert about new rounds handed to ntfy (src/alert-limits.ts).
-- Rows older than a day are pruned by the 5-minute cron.
CREATE TABLE IF NOT EXISTS owner_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                   -- 'round' (one new round) or 'digest' (rounds that were held back)
  tab_id TEXT,                          -- the round's tab; NULL for a digest
  newcomer INTEGER NOT NULL DEFAULT 0,  -- 1 = the bar had not served that tab yet
  at INTEGER NOT NULL                   -- unix milliseconds
);
CREATE INDEX IF NOT EXISTS idx_owner_alerts_at ON owner_alerts (at);
CREATE INDEX IF NOT EXISTS idx_owner_alerts_tab ON owner_alerts (tab_id, at);

-- Rounds the phone has not been told about yet: their alert was held back by the limits, is on its way, or
-- failed. The round itself is in the queue as always. A row goes away once an alert that names it was sent.
CREATE TABLE IF NOT EXISTS held_rounds (
  round_id TEXT PRIMARY KEY,
  newcomer INTEGER NOT NULL DEFAULT 0,  -- 1 = the bar had not served the tab yet; those are named last
  at INTEGER NOT NULL,                  -- unix milliseconds
  claim TEXT,                           -- the alert that is about to name it, so two never name the same round
  claimed_at INTEGER                    -- unix milliseconds; an old claim means that alert failed or was cut off
);
CREATE INDEX IF NOT EXISTS idx_held_rounds_order ON held_rounds (newcomer, at);
CREATE INDEX IF NOT EXISTS idx_held_rounds_claim ON held_rounds (claim);

-- Creator requests by guests on a tab the bar had not served yet (src/creator-pool.ts). They share one
-- pool, so a fresh tab is not a fresh allowance. Rows older than a day are pruned by the 5-minute cron.
CREATE TABLE IF NOT EXISTS creator_uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tab_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- 'create' or 'find'
  at INTEGER NOT NULL,                  -- unix milliseconds
  answered INTEGER NOT NULL DEFAULT 1   -- 0 = the creator never answered: counts for 10 minutes, not for the day
);
CREATE INDEX IF NOT EXISTS idx_creator_uses_at ON creator_uses (at);
