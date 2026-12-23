-- Party menus: themed menus the owner builds ahead of time and switches on for a night.
-- While one is live it replaces Bar Assistant's menu everywhere (src/menu.ts).

CREATE TABLE parties (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,            -- in the link and QR code: /menu/?m=<slug>
  name TEXT NOT NULL,
  tagline TEXT,
  theme TEXT NOT NULL DEFAULT 'house',  -- THEMES in src/parties.ts
  starts_on TEXT,                       -- YYYY-MM-DD, shown to guests; nothing switches on by date
  ends_on TEXT,
  listed INTEGER NOT NULL DEFAULT 0 CHECK (listed IN (0, 1)),  -- guests may see it before it is live
  live INTEGER NOT NULL DEFAULT 0 CHECK (live IN (0, 1)),
  -- [{ name, items: [{ id, slug, name, blurb, cocktail }] }]. `cocktail` is the full recipe as it was when
  -- the menu was saved: the copy of last resort when Bar Assistant is down. Never sent out unfiltered.
  menu TEXT NOT NULL DEFAULT '[]',
  drinks INTEGER NOT NULL DEFAULT 0,    -- number of items in `menu`
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (live = 0 OR drinks > 0)        -- an empty menu can never replace tonight's menu
);

-- At most one live party.
CREATE UNIQUE INDEX one_live_party ON parties (live) WHERE live = 1;
