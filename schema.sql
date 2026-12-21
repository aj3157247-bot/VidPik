-- VidPik Analytics / Cloudflare D1 schema
CREATE TABLE IF NOT EXISTS analytics_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  page TEXT NOT NULL DEFAULT '/',
  query_text TEXT NOT NULL DEFAULT '',
  referrer TEXT NOT NULL DEFAULT '',
  referrer_host TEXT NOT NULL DEFAULT 'مستقیم',
  country TEXT NOT NULL DEFAULT 'نامشخص',
  device TEXT NOT NULL DEFAULT 'نامشخص',
  session_id TEXT NOT NULL DEFAULT 'anonymous',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analytics_created ON analytics_events(created_at);
CREATE INDEX IF NOT EXISTS idx_analytics_type_created ON analytics_events(event_type, created_at);
CREATE INDEX IF NOT EXISTS idx_analytics_session ON analytics_events(session_id);
CREATE TABLE IF NOT EXISTS site_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);


-- User feedback and support messages; apply to the existing D1 database.
CREATE TABLE IF NOT EXISTS feedback_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'نظر',
  name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  reply TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL,
  replied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_feedback_session ON feedback_messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_messages(status, id);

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
