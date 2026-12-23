-- Drink of the week: one drink in the home page's featured spot, queued by start date.
-- A drink runs for 7 days, or until the next one starts (src/featured.ts).

CREATE TABLE featured (
  id TEXT PRIMARY KEY,
  starts_on TEXT NOT NULL UNIQUE,   -- YYYY-MM-DD in the bar's time zone
  cocktail_id TEXT NOT NULL,        -- Bar Assistant id
  slug TEXT NOT NULL,
  blurb TEXT,                       -- NULL: the site shows the drink's own description
  -- The full recipe as it was when this was saved: the copy of last resort when Bar Assistant is down.
  -- Never sent out unfiltered.
  cocktail TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
