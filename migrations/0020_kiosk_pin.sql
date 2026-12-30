-- A PIN on a kiosk tablet: with it staff open the bar queue there without typing their password (src/kiosk.ts).
-- An older Worker runs fine with this.
ALTER TABLE kiosks ADD COLUMN pin_code TEXT;                             -- made from the PIN and our secret; NULL = no PIN
ALTER TABLE kiosks ADD COLUMN pin_staff TEXT;                            -- made from the staff password of that day: a new one ends the PIN
ALTER TABLE kiosks ADD COLUMN pin_tries INTEGER NOT NULL DEFAULT 0;      -- tries since the last right one
ALTER TABLE kiosks ADD COLUMN pin_wait_until INTEGER NOT NULL DEFAULT 0; -- unix milliseconds
