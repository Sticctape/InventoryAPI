-- Base spirits the owner switched on or off as a swap on /options/ (src/options.ts). A bottle without a row follows the
-- default there: on, except the few that start off.
CREATE TABLE swap_bottles (
  ingredient_id INTEGER PRIMARY KEY,   -- Bar Assistant id
  allowed INTEGER NOT NULL,            -- 1 = guests may swap it in, 0 = kept back
  updated_at TEXT NOT NULL
);
