-- Bottles the owner never wants suggested on the Best next bottle page.
-- 0006 to 0012 are reserved for other roadmap tasks and may be applied after this one: nothing here depends on them.
CREATE TABLE unlock_hidden (
  source TEXT NOT NULL CHECK (source IN ('ours', 'books')),
  key TEXT NOT NULL,                    -- ours: Bar Assistant ingredient id; books: the creator's bottle key
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (source, key)
);
