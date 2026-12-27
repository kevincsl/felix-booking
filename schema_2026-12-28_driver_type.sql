-- 2026-12-28 只開放小黃與可指定司機車隊的多元司機：線上申請表加兩個欄位
-- 已經建好的資料庫跑一次就好（再跑會報 duplicate column，可以忽略）：
--   wrangler d1 execute <DB 名稱> --remote --file=schema_2026-12-28_driver_type.sql
ALTER TABLE signup_applications ADD COLUMN driver_type TEXT NOT NULL DEFAULT '';
ALTER TABLE signup_applications ADD COLUMN fleet TEXT NOT NULL DEFAULT '';
