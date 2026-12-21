-- Sponsored apps (ads for other developers' apps). The worker also creates this table automatically.
CREATE TABLE IF NOT EXISTS sponsored_apps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  developer TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  icon_url TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'store',          -- store = Google Play link, apk = file uploaded by admin
  store_url TEXT NOT NULL DEFAULT '',
  package_name TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  apk_key TEXT NOT NULL DEFAULT '',
  apk_size INTEGER NOT NULL DEFAULT 0,
  apk_sha256 TEXT NOT NULL DEFAULT '',
  apk_uploaded_at TEXT NOT NULL DEFAULT '',
  reviewed INTEGER NOT NULL DEFAULT 0,
  button_text TEXT NOT NULL DEFAULT 'همین حالا نصب کنید',
  price_per_click INTEGER NOT NULL DEFAULT 0,
  daily_click_cap INTEGER NOT NULL DEFAULT 0,
  placements TEXT NOT NULL DEFAULT '[]',
  start_day TEXT NOT NULL DEFAULT '',
  end_day TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
