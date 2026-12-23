-- Drink options (src/options.ts): less sweet, stronger or lighter, another base spirit.

-- What the guest asked for, as JSON, or NULL. Written once with the order, so the ticket stays right when the menu changes.
ALTER TABLE items ADD COLUMN options TEXT;

-- Drinks the owner doesn't want changed. '*' switches options off for the whole menu.
CREATE TABLE options_off (
  cocktail_id TEXT PRIMARY KEY,   -- Bar Assistant id: unlike the slug it survives a rename
  created_at TEXT NOT NULL
);
