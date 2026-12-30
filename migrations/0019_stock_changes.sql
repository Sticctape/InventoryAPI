-- Stock on the site and in Bar Assistant, linked both ways (src/ba-shelf.ts, src/inventory.ts).
-- An older Worker runs fine with this.

-- What was last marked in or out on the site. Bar Assistant has the stock itself: this is for the minutes until every saved
-- copy of it knows, and for taking a wrong tap back. One row per ingredient.
CREATE TABLE stock_changes (
  ingredient_id INTEGER PRIMARY KEY,    -- Bar Assistant ingredient
  in_stock INTEGER NOT NULL CHECK (in_stock IN (0, 1)),
  source TEXT NOT NULL,                 -- owner, staff, or shopping (a bottle that was bought)
  at TEXT NOT NULL,                     -- after Bar Assistant said yes
  before TEXT                           -- JSON, what it takes to go back: the bottles that marking it out emptied, or how general entries came along (Before in src/ba-shelf.ts)
);
CREATE INDEX idx_stock_changes_at ON stock_changes (at);

-- What the owner said about an ingredient on the shelf page. Without a row the site decides by itself.
CREATE TABLE shelf_picks (
  ingredient_id INTEGER PRIMARY KEY,
  shown INTEGER CHECK (shown IN (0, 1)),
  kind TEXT,                            -- as in bottles.kind, or '' for "not a bottle"
  updated_at TEXT NOT NULL
);

-- Bar Assistant takes one change to its stock at a time: who is at it, and since when.
CREATE TABLE stock_turn (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT,
  since INTEGER NOT NULL
);
INSERT INTO stock_turn (id, holder, since) VALUES (1, NULL, 0);
