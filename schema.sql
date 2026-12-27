-- 計程車熟客預約系統：D1 資料表（第一、二階段）
-- 資料庫名稱：felix-booking　　Worker binding：DB
-- 套用：npx wrangler d1 execute felix-booking --remote --file=schema.sql
-- 可重複執行（全部 IF NOT EXISTS／OR IGNORE）。

CREATE TABLE IF NOT EXISTS drivers (
  id          TEXT PRIMARY KEY,            -- 司機代號，例如 felix
  status      TEXT NOT NULL DEFAULT 'active', -- active／suspended／pending
  created_at  TEXT NOT NULL
);

-- 司機在後台 LINE Login 頻道下的 userId → 司機代號（取代 KV 的 driver-accounts）
CREATE TABLE IF NOT EXISTS driver_accounts (
  line_user_id TEXT PRIMARY KEY,
  driver_id    TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

-- 管理者（另可用 Worker secret ADMIN_LINE_USER_IDS，兩邊任一列入即為管理者）
CREATE TABLE IF NOT EXISTS admins (
  line_user_id TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL
);

-- 司機設定（品牌、車牌、車速、開放時段、等級 tier…），第一階段整包存 JSON，與 KV 的 driver-settings 相同
CREATE TABLE IF NOT EXISTS driver_settings (
  driver_id  TEXT PRIMARY KEY,
  data       TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT
);

-- 客人（每位司機各自一份；名額以這張表計算）
CREATE TABLE IF NOT EXISTS customers (
  driver_id     TEXT NOT NULL,
  line_user_id  TEXT NOT NULL,
  display_name  TEXT,
  first_seen_at TEXT,
  PRIMARY KEY (driver_id, line_user_id)
);

-- 熟客管理資料（稱呼、備註、黑名單、No-Show、取消計數、凍結）
CREATE TABLE IF NOT EXISTS customer_meta (
  driver_id     TEXT NOT NULL,
  line_user_id  TEXT NOT NULL,
  call_name     TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  blacklisted   INTEGER NOT NULL DEFAULT 0,
  no_show       INTEGER NOT NULL DEFAULT 0,
  cancel_streak INTEGER NOT NULL DEFAULT 0,
  frozen_until  TEXT NOT NULL DEFAULT '',
  updated_at    TEXT,
  PRIMARY KEY (driver_id, line_user_id)
);

-- 訂單。datetime 為台灣時間 'YYYY-MM-DD HH:MM'（與現行相同，字串可直接比大小）
CREATE TABLE IF NOT EXISTS bookings (
  id            TEXT PRIMARY KEY,
  driver_id     TEXT NOT NULL,
  line_user_id  TEXT NOT NULL,
  name          TEXT,
  status        TEXT NOT NULL,
  created_at    TEXT,
  type          TEXT,
  dir           TEXT,
  datetime      TEXT NOT NULL,
  address       TEXT,
  address_label TEXT,
  dest          TEXT,
  pin           TEXT,
  pin_dest      TEXT,
  people        INTEGER,
  bags          INTEGER,
  phone         TEXT,
  cancelled_at  TEXT,
  extra         TEXT           -- 舊訂單裡其他欄位（JSON），搬遷不遺失
);
CREATE INDEX IF NOT EXISTS idx_bookings_active  ON bookings (driver_id, status, datetime);
CREATE INDEX IF NOT EXISTS idx_bookings_user    ON bookings (driver_id, line_user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_created ON bookings (driver_id, created_at);

-- 操作紀錄（登入、改等級、搬遷…）
CREATE TABLE IF NOT EXISTS audit_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  action    TEXT NOT NULL,
  actor     TEXT,
  driver_id TEXT,
  detail    TEXT            -- 其他欄位（JSON）
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log (at);

-- 第二階段：每位司機的 LINE 設定（Login Channel ID、LIFF ID、Messaging token、Channel secret）
-- 整包 AES-GCM 加密（主金鑰 Worker secret SECRETS_KEY），hints 只存「已設定／末 4 碼」給畫面顯示
CREATE TABLE IF NOT EXISTS driver_secrets (
  driver_id   TEXT PRIMARY KEY,
  enc         TEXT NOT NULL,
  iv          TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  hints       TEXT,
  updated_at  TEXT
);

-- 第三階段：司機聯絡資料、城市、到期日、繳費狀態（只有管理者看得到、改得到；不綁金流）
CREATE TABLE IF NOT EXISTS driver_profile (
  driver_id   TEXT PRIMARY KEY,
  contact     TEXT NOT NULL DEFAULT '',
  phone       TEXT NOT NULL DEFAULT '',
  city        TEXT NOT NULL DEFAULT '',
  expires_on  TEXT NOT NULL DEFAULT '',     -- YYYY-MM-DD（台灣日期），空白＝未設定
  billing     TEXT NOT NULL DEFAULT 'none', -- none／trial／paid／overdue
  note        TEXT NOT NULL DEFAULT '',
  updated_at  TEXT
);

-- 第三階段做法 D：司機官方帳號驗證結果與平台替他建的圖文選單（只記平台建的那一個，方便下次更新時刪掉舊的）
CREATE TABLE IF NOT EXISTS driver_line_state (
  driver_id    TEXT PRIMARY KEY,
  bot_name     TEXT NOT NULL DEFAULT '',
  basic_id     TEXT NOT NULL DEFAULT '',
  checked_at   TEXT NOT NULL DEFAULT '',
  rich_menu_id TEXT NOT NULL DEFAULT '',
  rich_menu_at TEXT NOT NULL DEFAULT ''
);

-- 線上申請（免費試用）：司機在官網 /signup 填的資料，管理者在後台建立司機或拒絕
CREATE TABLE IF NOT EXISTS signup_applications (
  id           TEXT PRIMARY KEY,
  plan         TEXT NOT NULL,
  brand        TEXT NOT NULL,
  contact      TEXT NOT NULL,
  phone        TEXT NOT NULL,
  phone_digits TEXT NOT NULL,
  city         TEXT NOT NULL DEFAULT '',
  line_id      TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  driver_type  TEXT NOT NULL DEFAULT '',     -- taxi（小黃）／multi（多元）；2026-12-28 新增
  fleet        TEXT NOT NULL DEFAULT '',     -- 多元司機的車隊名稱
  status       TEXT NOT NULL DEFAULT 'new',  -- new／approved／rejected
  driver_id    TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_signup_status ON signup_applications (status, created_at);

-- 付款紀錄（目前只有模擬付款 provider='mock'；之後接金流用同一張表）
CREATE TABLE IF NOT EXISTS payments (
  id           TEXT PRIMARY KEY,
  driver_id    TEXT NOT NULL,
  plan         TEXT NOT NULL,
  months       INTEGER NOT NULL,
  amount       INTEGER NOT NULL,
  provider     TEXT NOT NULL,
  token        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending／paid／failed／cancelled
  provider_ref TEXT,
  created_at   TEXT NOT NULL,
  paid_at      TEXT,
  updated_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_driver ON payments (driver_id, created_at);

INSERT OR IGNORE INTO drivers (id, status, created_at) VALUES ('felix', 'active', '2026-12-27T00:00:00Z');
