-- One row per page view. Engagement (time, scroll) is filled in as the reader leaves.
CREATE TABLE IF NOT EXISTS views (
  id       TEXT PRIMARY KEY,         -- random id the page made for this view
  ts       INTEGER NOT NULL,         -- ms since epoch (UTC)
  path     TEXT NOT NULL,
  title    TEXT,
  ref      TEXT,                     -- referring site's host (external only), or NULL
  visitor  TEXT NOT NULL,            -- salted hash of IP + browser: unique, not reversible
  session  TEXT,                     -- per-tab session id (sessionStorage; no cookies)
  country  TEXT,
  region   TEXT,
  city     TEXT,
  network  TEXT,                     -- ISP / organization
  device   TEXT,                     -- Desktop / Mobile / Tablet
  browser  TEXT,
  os       TEXT,
  width    INTEGER,                  -- viewport width
  dur      INTEGER NOT NULL DEFAULT 0, -- seconds the page was actually visible
  scroll   INTEGER NOT NULL DEFAULT 0  -- deepest point reached, % of the page
);
CREATE INDEX IF NOT EXISTS views_ts ON views (ts);
CREATE INDEX IF NOT EXISTS views_path ON views (path, ts);
