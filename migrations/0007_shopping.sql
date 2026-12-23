-- Shopping list (src/shopping.ts). Bottles below their target are worked out on every read and never stored, so a
-- bottle can only be on the list once and leaves it the moment the shelf is back up.

ALTER TABLE bottles ADD COLUMN target INTEGER CHECK (target BETWEEN 0 AND 24);  -- how many to keep on hand; NULL = don't watch it

-- Lines added by hand or from Best next bottle, and what the owner said about a bottle's line (note, not this week).
CREATE TABLE shopping_items (
  id TEXT PRIMARY KEY,
  bottle_id TEXT UNIQUE REFERENCES bottles (id) ON DELETE CASCADE,  -- NULL: something without a bottle record yet
  label TEXT,                           -- what to buy; NULL for a bottle, which has its own name
  key TEXT UNIQUE,                      -- the label in plain letters, so the same thing isn't added twice
  section TEXT,                         -- SECTIONS in src/shopping.ts; NULL for a bottle, which has a kind
  ingredient_id INTEGER,                -- Bar Assistant ingredient, when it came from Best next bottle
  qty INTEGER CHECK (qty BETWEEN 1 AND 24),  -- NULL on a bottle nobody asked for: its line is there because it is low
  note TEXT,
  skip_until TEXT,                      -- a low bottle waved off for now
  created_at TEXT NOT NULL,
  CHECK ((bottle_id IS NULL) = (label IS NOT NULL)),
  CHECK (bottle_id IS NOT NULL OR qty IS NOT NULL)
);

-- What was bought, so a tap can be undone and a retry on bad store wifi can't put a bottle on the shelf twice.
CREATE TABLE shopping_bought (
  id TEXT PRIMARY KEY,                  -- made up by the phone before it sends
  bottle_id TEXT REFERENCES bottles (id) ON DELETE SET NULL,  -- NULL for groceries
  label TEXT NOT NULL,
  qty INTEGER NOT NULL,
  opened INTEGER NOT NULL DEFAULT 0 CHECK (opened IN (0, 1)),    -- the shelf was empty, so one of them became the open bottle
  created INTEGER NOT NULL DEFAULT 0 CHECK (created IN (0, 1)),  -- buying it made the bottle record
  item TEXT,                            -- the shopping_items row before, as JSON
  bought_at TEXT NOT NULL
);
CREATE INDEX idx_shopping_bought_at ON shopping_bought (bought_at);
