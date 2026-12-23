-- Bottles on the shelf (src/bottles.ts). Bar Assistant still decides which ingredients are in stock; this
-- table knows the actual bottles: size, how full, spares, photo. One row per product, not per physical bottle.

CREATE TABLE bottles (
  id TEXT PRIMARY KEY,
  brand TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- KINDS in src/bottles.ts: how the shelf is grouped
  style TEXT,
  abv REAL,
  size_ml INTEGER NOT NULL CHECK (size_ml > 0),
  level_ml INTEGER,                     -- left in the bottle being poured from; NULL = nobody has counted it yet
  spares INTEGER NOT NULL DEFAULT 0 CHECK (spares >= 0),  -- unopened ones behind it
  counted_at TEXT,                      -- when a person last set the level
  listed INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1)),  -- on the public /shelf/ page
  ingredient_id INTEGER,                -- Bar Assistant ingredient this bottle pours as
  ingredient_name TEXT,                 -- its name when linked, for when Bar Assistant is down
  photo TEXT,                           -- version of the photo in R2 (bottles/<id>/<photo>), NULL = none
  -- Owner only, never in a public response:
  price_cents INTEGER,
  bought_on TEXT,
  upc TEXT,
  notes TEXT,
  legacy_id TEXT UNIQUE,                -- id in the old inventory Worker, so the import can run twice
  version INTEGER NOT NULL DEFAULT 1,   -- counts edits of the details, not of the level
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (level_ml IS NULL OR (level_ml >= 0 AND level_ml <= size_ml))
);

CREATE INDEX idx_bottles_ingredient ON bottles (ingredient_id);
