-- Now playing: the one Spotify account whose current song is shown while the bar is open (src/spotify.ts).
-- Always exactly one row. All times are unix milliseconds.

CREATE TABLE spotify (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- A connect the owner has started and not finished: the OAuth state, good once and for a few minutes.
  state TEXT,
  state_expires INTEGER,
  -- NULL: not connected. Useless without SPOTIFY_CLIENT_SECRET, which is a Worker secret.
  refresh_token TEXT,
  connected_at INTEGER,
  access_token TEXT,
  access_expires INTEGER,
  -- Whoever moves this forward is the one request that asks Spotify.
  next_check INTEGER NOT NULL DEFAULT 0,
  song TEXT,                        -- the public JSON, or NULL when nothing is playing
  song_until INTEGER,               -- when that song should be over, in case nobody asks again
  problem TEXT                      -- why the owner should look: expired | bad_client | refused
);

INSERT INTO spotify (id) VALUES (1);
