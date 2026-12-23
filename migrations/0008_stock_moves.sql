-- Stock that counts itself down (src/stock.ts): what each drink took from which bottle.

CREATE TABLE stock_moves (
  item_id TEXT NOT NULL,                -- items.id; the row stays when a tab is deleted, the drink was still poured
  bottle_id TEXT NOT NULL,              -- bottles.id
  ml INTEGER NOT NULL CHECK (ml > 0),   -- what really left the bottle, so undo gives back exactly that
  at TEXT NOT NULL,                     -- when the drink was ready
  PRIMARY KEY (item_id, bottle_id)      -- a drink can't pour twice from the same bottle
);
CREATE INDEX idx_stock_moves_bottle ON stock_moves (bottle_id, at);

-- Recipe slug this drink was counted for, '' when there was no recipe to count, NULL when it isn't counted.
ALTER TABLE items ADD COLUMN poured TEXT;
-- Drinks from before this never took anything from a bottle.
UPDATE items SET poured = '' WHERE status IN ('ready', 'completed');
