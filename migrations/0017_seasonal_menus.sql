-- Seasonal menus: a menu is now for a party or for a season. One of each can be on. The party goes on top, and the
-- seasonal menu is back once the party is off (src/parties.ts).
-- An older Worker runs fine with this: every menu made before it, or by an older Worker, is a party.

ALTER TABLE parties ADD COLUMN kind TEXT NOT NULL DEFAULT 'party' CHECK (kind IN ('party', 'season'));

-- When it was switched on. A party with a date ends by itself the morning after, but not one that was switched on
-- after its date had already passed.
ALTER TABLE parties ADD COLUMN live_since TEXT;
UPDATE parties SET live_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE live = 1;

-- At most one of each kind is on. Reading "the live one" through this index finds the party before the season.
DROP INDEX one_live_party;
CREATE UNIQUE INDEX one_live_per_kind ON parties (kind) WHERE live = 1;
