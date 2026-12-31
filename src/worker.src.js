// 計程車熟客預約系統 API — Cloudflare Worker + KV (BOOKINGS) + D1 (DB)，多司機版
// 原始檔：src/worker.src.js。請用 tools/build.py 產生根目錄的 worker.js，不要手改 worker.js。
// 客人請求一律用「該司機」的 LINE Login Channel ID 驗證 ID token。
const PAGE_B64="@@PAGE_B64@@";
const PAGE=new TextDecoder().decode(Uint8Array.from(atob(PAGE_B64),c=>c.charCodeAt(0)));
const ADMIN_PAGE_B64="@@ADMIN_B64@@";
const ADMIN_PAGE=new TextDecoder().decode(Uint8Array.from(atob(ADMIN_PAGE_B64),c=>c.charCodeAt(0)));
const ICON_B64="@@ICON_B64@@";
const RICHMENU_B64="@@RICHMENU_B64@@"; // 預設圖文選單圖片 2500x843
const SITE_B64="@@SITE_B64@@"; // 官網首頁 src/site.html
const SITE_PAGE=new TextDecoder().decode(Uint8Array.from(atob(SITE_B64),c=>c.charCodeAt(0)));
const SIGNUP_B64="@@SIGNUP_B64@@"; // 線上申請頁 src/signup.html
const SIGNUP_PAGE=new TextDecoder().decode(Uint8Array.from(atob(SIGNUP_B64),c=>c.charCodeAt(0)));
const CLIENT_ID = "2013437791";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...CORS } });
// 後台 API 回應：不帶 CORS、不快取
const ajson = (o, s = 200, extra = {}) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra } });

// ---------- 輸入驗證 ----------
const TYPES = { "機場接送": ["送機", "接機"], "高鐵接送": ["送站", "接站"], "長程接送": [""] };
const ADDR_LABELS = ["上車地址", "目的地地址"];
// 方案（使用者 2026-12-27 22:31 定案）：Free 20、Lite 100、Plus 300、Premium 2,000（原 Pro 改名）
const TIER_LIMIT = { Free: 20, Lite: 100, Plus: 300, Premium: 2000 };
const TIER_ALIAS = { Pro: "Premium" }; // 舊資料相容：存著 Pro 的一律當 Premium
const normTier = t => TIER_LIMIT[t] ? t : (TIER_ALIAS[t] || "");
const tierOf = s => normTier(s && s.tier) || "Lite"; // 缺值一律 Lite
function normPin(v) {
  if (typeof v !== "string" || !v) return "";
  const p = v.split(",");
  if (p.length !== 2) return "";
  const la = Number(p[0]), lo = Number(p[1]);
  if (!isFinite(la) || !isFinite(lo) || la < 21 || la > 27 || lo < 118 || lo > 123) return "";
  return la.toFixed(6) + "," + lo.toFixed(6);
}
// 'YYYY-MM-DD HH:MM'（台灣時間）加減天數，回傳同格式
function shiftDays(dt, days) {
  const d = new Date(dt.replace(" ", "T") + ":00+08:00");
  const t = new Date(d.getTime() + days * 86400000 + 8 * 3600000).toISOString();
  return t.slice(0, 10) + " " + t.slice(11, 16);
}

// =====================================================================
// 資料層
//   DATA_MODE（Worker 變數）：
//     kv     讀寫都用 KV（現行，預設；沒綁 D1 時一律當 kv）
//     dual   讀 KV，寫 KV＋D1（搬遷期）
//     d1     讀 D1，寫 D1＋KV（切換期；KV 留著可隨時切回 dual／kv）
//     d1only 只用 D1（KV 保留 30 天、確認不回退後才改）
//   單人版只有 felix 一位司機；多司機版由路由給 driverId。
// =====================================================================
const DRIVER_ID = "felix";
const MODES = ["kv", "dual", "d1", "d1only"];
function dataMode(env) {
  const m = MODES.includes(env.DATA_MODE) ? env.DATA_MODE : "kv";
  return (m !== "kv" && !env.DB) ? "kv" : m;
}
const META_DEFAULT = { callName: "", note: "", blacklisted: false, noShow: 0, cancelStreak: 0, frozenUntil: "" };
const normMeta = m => ({ callName: (m && m.callName) || "", note: (m && m.note) || "", blacklisted: !!(m && m.blacklisted), noShow: Number(m && m.noShow) || 0, cancelStreak: Number(m && m.cancelStreak) || 0, frozenUntil: (m && m.frozenUntil) || "" });

// ---------- KV ----------
function kvStore(env) {
  const K = env.BOOKINGS;
  const J = async (k, d) => JSON.parse((await K.get(k)) || d);
  return {
    name: "kv",
    getSettings: () => J("driver-settings", "{}"),
    putSettings: s => K.put("driver-settings", JSON.stringify(s)),
    getAllMeta: () => J("customer-meta", "{}"),
    async getMeta(uid) { return (await J("customer-meta", "{}"))[uid] || {}; },
    async putMeta(uid, m) { const all = await J("customer-meta", "{}"); all[uid] = m; await K.put("customer-meta", JSON.stringify(all)); },
    async listBookings() { const ids = await J("all-bookings", "[]"); return (await Promise.all(ids.map(id => K.get("booking:" + id)))).filter(Boolean).map(r => JSON.parse(r)); },
    async listUserBookings(uid) { const ids = await J("user:" + uid, "[]"); return (await Promise.all(ids.map(id => K.get("booking:" + id)))).filter(Boolean).map(r => JSON.parse(r)); },
    async getBooking(id) { const r = await K.get("booking:" + id); return r ? JSON.parse(r) : null; },
    updateBooking: rec => K.put("booking:" + rec.id, JSON.stringify(rec)),
    // 預約前置資料：進行中訂單（衝突檢查用）、是不是舊客人、目前客人數
    async bookingContext(uid) {
      const all = await this.listBookings();
      return { active: all.filter(o => o.status === "pending" || o.status === "confirmed"), known: !!(await K.get("user:" + uid)), customerCount: new Set(all.map(o => o.userId)).size };
    },
    // limit：新客人時的名額上限（KV 做不到原子操作，名額已在 bookingContext 檢查過）
    async addBooking(rec) {
      await K.put("booking:" + rec.id, JSON.stringify(rec));
      const list = await J("user:" + rec.userId, "[]"); list.unshift(rec.id);
      await K.put("user:" + rec.userId, JSON.stringify(list.slice(0, 2000)));
      const all = await J("all-bookings", "[]"); all.unshift(rec.id);
      await K.put("all-bookings", JSON.stringify(all.slice(0, 20000)));
      return { ok: true };
    },
    async isAdmin() { return false; },
    async driverOf(sub) { const map = await J("driver-accounts", "{}"); return typeof map[sub] === "string" ? map[sub] : null; },
    async audit(entry) { const log = await J("audit-log", "[]"); log.unshift(entry); await K.put("audit-log", JSON.stringify(log.slice(0, 500))); },
  };
}

// ---------- D1 ----------
const BK_COLS = ["id","userId","name","status","createdAt","type","dir","datetime","address","addressLabel","dest","pin","pinDest","people","bags","phone","cancelledAt"];
// 訂單物件 → 寫入用的扁平物件（未知欄位放 extra）
function flatBooking(r) {
  const extra = {};
  for (const k of Object.keys(r)) if (!BK_COLS.includes(k)) extra[k] = r[k];
  const o = {};
  for (const k of BK_COLS) o[k] = r[k] === undefined ? null : r[k];
  o.extra = Object.keys(extra).length ? JSON.stringify(extra) : null;
  return o;
}
function rowToBooking(r) {
  const rec = { id: r.id, userId: r.line_user_id, name: r.name, status: r.status, createdAt: r.created_at, type: r.type, dir: r.dir, datetime: r.datetime,
    address: r.address, addressLabel: r.address_label, dest: r.dest, pin: r.pin, pinDest: r.pin_dest, people: r.people, bags: r.bags, phone: r.phone, cancelledAt: r.cancelled_at };
  for (const k of Object.keys(rec)) if (rec[k] === null || rec[k] === undefined) delete rec[k];
  if (r.extra) Object.assign(rec, JSON.parse(r.extra));
  return rec;
}
const rowToMeta = r => ({ callName: r.call_name || "", note: r.note || "", blacklisted: !!r.blacklisted, noShow: r.no_show || 0, cancelStreak: r.cancel_streak || 0, frozenUntil: r.frozen_until || "" });
// 以一個 JSON 參數寫入多筆訂單（D1 每次查詢最多 100 個參數，用 json_each 避開）
const UPSERT_BOOKINGS_SQL = `INSERT OR REPLACE INTO bookings
  (id,driver_id,line_user_id,name,status,created_at,type,dir,datetime,address,address_label,dest,pin,pin_dest,people,bags,phone,cancelled_at,extra)
  SELECT json_extract(value,'$.id'), ?2, json_extract(value,'$.userId'), json_extract(value,'$.name'), json_extract(value,'$.status'),
    json_extract(value,'$.createdAt'), json_extract(value,'$.type'), json_extract(value,'$.dir'), json_extract(value,'$.datetime'),
    json_extract(value,'$.address'), json_extract(value,'$.addressLabel'), json_extract(value,'$.dest'), json_extract(value,'$.pin'),
    json_extract(value,'$.pinDest'), json_extract(value,'$.people'), json_extract(value,'$.bags'), json_extract(value,'$.phone'),
    json_extract(value,'$.cancelledAt'), json_extract(value,'$.extra')
  FROM json_each(?1)`;
// 搬遷用：客人第一次出現時間取最早的那筆訂單
const INSERT_CUSTOMERS_SQL = `INSERT INTO customers (driver_id,line_user_id,display_name,first_seen_at)
  SELECT ?2, json_extract(value,'$.userId'), json_extract(value,'$.name'), json_extract(value,'$.createdAt') FROM json_each(?1) WHERE true
  ON CONFLICT (driver_id,line_user_id) DO UPDATE SET first_seen_at = min(coalesce(first_seen_at, excluded.first_seen_at), coalesce(excluded.first_seen_at, first_seen_at))`;
const UPSERT_META_SQL = `INSERT OR REPLACE INTO customer_meta (driver_id,line_user_id,call_name,note,blacklisted,no_show,cancel_streak,frozen_until,updated_at)
  SELECT ?2, key, coalesce(json_extract(value,'$.callName'),''), coalesce(json_extract(value,'$.note'),''),
    CASE WHEN json_extract(value,'$.blacklisted') THEN 1 ELSE 0 END, coalesce(json_extract(value,'$.noShow'),0),
    coalesce(json_extract(value,'$.cancelStreak'),0), coalesce(json_extract(value,'$.frozenUntil'),''), ?3
  FROM json_each(?1)`;

function d1Store(env, driverId) {
  const DB = env.DB;
  const now = () => new Date().toISOString();
  return {
    name: "d1",
    async getSettings() { const r = await DB.prepare("SELECT data FROM driver_settings WHERE driver_id=?").bind(driverId).first(); return r ? JSON.parse(r.data) : {}; },
    putSettings: s => DB.prepare("INSERT OR REPLACE INTO driver_settings (driver_id,data,updated_at) VALUES (?,?,?)").bind(driverId, JSON.stringify(s), now()).run(),
    async getAllMeta() { const { results } = await DB.prepare("SELECT * FROM customer_meta WHERE driver_id=?").bind(driverId).all(); const o = {}; for (const r of results) o[r.line_user_id] = rowToMeta(r); return o; },
    async getMeta(uid) { const r = await DB.prepare("SELECT * FROM customer_meta WHERE driver_id=? AND line_user_id=?").bind(driverId, uid).first(); return r ? rowToMeta(r) : {}; },
    putMeta: (uid, m) => DB.prepare(UPSERT_META_SQL).bind(JSON.stringify({ [uid]: normMeta(m) }), driverId, now()).run(),
    async listBookings() { const { results } = await DB.prepare("SELECT * FROM bookings WHERE driver_id=? ORDER BY created_at DESC, id DESC").bind(driverId).all(); return results.map(rowToBooking); },
    async listUserBookings(uid) { const { results } = await DB.prepare("SELECT * FROM bookings WHERE driver_id=? AND line_user_id=? ORDER BY created_at DESC, id DESC LIMIT 2000").bind(driverId, uid).all(); return results.map(rowToBooking); },
    async getBooking(id) { const r = await DB.prepare("SELECT * FROM bookings WHERE id=? AND driver_id=?").bind(id, driverId).first(); return r ? rowToBooking(r) : null; },
    updateBooking: rec => DB.prepare(UPSERT_BOOKINGS_SQL).bind(JSON.stringify([flatBooking(rec)]), driverId).run(),
    // 衝突檢查只查這位司機前後 2 天內的進行中訂單
    async bookingContext(uid, datetime) {
      const [act, known, cnt] = await DB.batch([
        DB.prepare("SELECT * FROM bookings WHERE driver_id=? AND status IN ('pending','confirmed') AND datetime BETWEEN ? AND ?").bind(driverId, shiftDays(datetime, -2), shiftDays(datetime, 2)),
        DB.prepare("SELECT 1 AS k FROM customers WHERE driver_id=? AND line_user_id=?").bind(driverId, uid),
        DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE driver_id=?").bind(driverId),
      ]);
      return { active: act.results.map(rowToBooking), known: known.results.length > 0, customerCount: cnt.results[0].n };
    },
    // 名額檢查與新增客人、新增訂單放在同一個 batch（交易）：
    //   新客人且名額已滿 → 客人與訂單都不會寫入，回 { ok:false, reason:"limit" }
    async addBooking(rec, limit) {
      const f = flatBooking(rec);
      const res = await DB.batch([
        DB.prepare(`INSERT OR IGNORE INTO customers (driver_id,line_user_id,display_name,first_seen_at)
          SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM customers WHERE driver_id=?1) < ?5`).bind(driverId, rec.userId, rec.name || "", rec.createdAt, limit),
        DB.prepare(UPSERT_BOOKINGS_SQL + " WHERE EXISTS (SELECT 1 FROM customers WHERE driver_id=?2 AND line_user_id=?3)").bind(JSON.stringify([f]), driverId, rec.userId),
      ]);
      return res[1].meta.changes > 0 ? { ok: true } : { ok: false, reason: "limit" };
    },
    async isAdmin(sub) { return !!(await DB.prepare("SELECT 1 FROM admins WHERE line_user_id=?").bind(sub).first()); },
    async driverOf(sub) { const r = await DB.prepare("SELECT driver_id FROM driver_accounts WHERE line_user_id=?").bind(sub).first(); return r ? r.driver_id : null; },
    async audit(entry) {
      const { at, action, actor, driverId: d, ...rest } = entry;
      await DB.prepare("INSERT INTO audit_log (at,action,actor,driver_id,detail) VALUES (?,?,?,?,?)").bind(at, action, actor || null, d || null, Object.keys(rest).length ? JSON.stringify(rest) : null).run();
    },
  };
}

// ---------- 依模式組合：讀主要那邊，寫兩邊（次要那邊失敗只記錄，不影響客人） ----------
const WRITE_METHODS = ["putSettings", "putMeta", "updateBooking", "audit"];
function makeStore(env, driverId = DRIVER_ID) {
  const mode = dataMode(env);
  // 其他司機的資料只存在 D1（KV 的鍵沒有分司機），需要 DATA_MODE 為 d1 或 d1only
  if (driverId !== DRIVER_ID) {
    if (!env.DB || (mode !== "d1" && mode !== "d1only")) return null;
    return Object.assign(Object.create(d1Store(env, driverId)), { mode: "d1only" });
  }
  const kv = kvStore(env);
  if (mode === "kv") return Object.assign(kv, { mode });
  const d1 = d1Store(env, driverId);
  const primary = mode === "dual" ? kv : d1;
  const secondary = mode === "d1only" ? null : (mode === "dual" ? d1 : kv);
  const logSync = async (method, err) => {
    try {
      const k = "sync-errors"; const list = JSON.parse((await env.BOOKINGS.get(k)) || "[]");
      list.unshift({ at: new Date().toISOString(), mode, side: secondary.name, method, error: String(err && err.message || err).slice(0, 300) });
      await env.BOOKINGS.put(k, JSON.stringify(list.slice(0, 100)));
    } catch (_) {}
  };
  const store = Object.create(primary);
  store.mode = mode;
  if (secondary) {
    for (const m of WRITE_METHODS) store[m] = async (...a) => { const r = await primary[m](...a); try { await secondary[m](...a); } catch (e) { await logSync(m, e); } return r; };
    // 新增訂單：主要那邊成功才寫次要那邊（名額不足時兩邊都不寫）
    store.addBooking = async (rec, limit) => {
      const r = await primary.addBooking(rec, limit);
      if (r.ok) { try { const s = await secondary.addBooking(rec, 1e9); if (!s.ok) throw new Error("secondary rejected"); } catch (e) { await logSync("addBooking", e); } }
      return r;
    };
  }
  return store;
}

// ---------- KV → D1 搬遷與比對（只有管理者能用） ----------
const MIGRATE_BATCH = 150; // 每次請求搬幾筆訂單（KV 每次請求上限 1,000 次操作）
async function migrateStep(env, cursor) {
  const K = env.BOOKINGS, DB = env.DB, at = new Date().toISOString();
  const ids = JSON.parse((await K.get("all-bookings")) || "[]");
  const stmts = [];
  if (cursor === 0) {
    const settings = JSON.parse((await K.get("driver-settings")) || "{}");
    const meta = JSON.parse((await K.get("customer-meta")) || "{}");
    const norm = {}; for (const [k, v] of Object.entries(meta)) norm[k] = normMeta(v);
    const accounts = JSON.parse((await K.get("driver-accounts")) || "{}");
    const audit = JSON.parse((await K.get("audit-log")) || "[]");
    stmts.push(DB.prepare("INSERT OR IGNORE INTO drivers (id,status,created_at) VALUES (?,'active',?)").bind(DRIVER_ID, at));
    stmts.push(DB.prepare("INSERT OR REPLACE INTO driver_settings (driver_id,data,updated_at) VALUES (?,?,?)").bind(DRIVER_ID, JSON.stringify(settings), at));
    stmts.push(DB.prepare(UPSERT_META_SQL).bind(JSON.stringify(norm), DRIVER_ID, at));
    stmts.push(DB.prepare(`INSERT OR REPLACE INTO driver_accounts (line_user_id,driver_id,created_at) SELECT key, value, ?2 FROM json_each(?1) WHERE type='text'`).bind(JSON.stringify(accounts), at));
    // 舊操作紀錄只搬一次（表內已有 migrated 標記就跳過）
    stmts.push(DB.prepare(`INSERT INTO audit_log (at,action,actor,driver_id,detail)
      SELECT json_extract(value,'$.at'), coalesce(json_extract(value,'$.action'),'unknown'), json_extract(value,'$.actor'), json_extract(value,'$.driverId'), json_remove(value,'$.at','$.action','$.actor','$.driverId')
      FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE action='kv_audit_migrated')`).bind(JSON.stringify(audit.slice().reverse())));
    stmts.push(DB.prepare(`INSERT INTO audit_log (at,action,driver_id,detail) SELECT ?1,'kv_audit_migrated',?2,?3 WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE action='kv_audit_migrated')`).bind(at, DRIVER_ID, JSON.stringify({ count: audit.length })));
  }
  const slice = ids.slice(cursor, cursor + MIGRATE_BATCH);
  const recs = (await Promise.all(slice.map(id => K.get("booking:" + id)))).filter(Boolean).map(r => JSON.parse(r));
  if (recs.length) {
    stmts.push(DB.prepare(UPSERT_BOOKINGS_SQL).bind(JSON.stringify(recs.map(flatBooking)), DRIVER_ID));
    stmts.push(DB.prepare(INSERT_CUSTOMERS_SQL).bind(JSON.stringify(recs.map(r => ({ userId: r.userId, name: r.name || "", createdAt: r.createdAt || null }))), DRIVER_ID));
  }
  if (stmts.length) await DB.batch(stmts);
  const next = cursor + slice.length;
  return { total: ids.length, migrated: next, done: next >= ids.length, next };
}
const normBooking = b => { const o = {}; for (const k of Object.keys(b).sort()) if (b[k] !== null && b[k] !== undefined) o[k] = (k === "people" || k === "bags") ? String(b[k]) : b[k]; return JSON.stringify(o); };
const sortedJSON = o => JSON.stringify(o, Object.keys(o).sort());
async function verifyMigration(env) {
  const kv = kvStore(env), d1 = d1Store(env, DRIVER_ID);
  const [kb, db] = await Promise.all([kv.listBookings(), d1.listBookings()]);
  const km = new Map(kb.map(b => [b.id, b])), dm = new Map(db.map(b => [b.id, b]));
  const missingInD1 = kb.filter(b => !dm.has(b.id)).map(b => b.id);
  const extraInD1 = db.filter(b => !km.has(b.id)).map(b => b.id);
  const different = kb.filter(b => dm.has(b.id) && normBooking(b) !== normBooking(dm.get(b.id))).map(b => b.id);
  const byStatus = list => list.reduce((o, b) => (o[b.status] = (o[b.status] || 0) + 1, o), {});
  const isActive = b => b.status === "pending" || b.status === "confirmed";
  const [kmeta, dmeta, ks, ds] = await Promise.all([kv.getAllMeta(), d1.getAllMeta(), kv.getSettings(), d1.getSettings()]);
  const metaDiff = [...new Set([...Object.keys(kmeta), ...Object.keys(dmeta)])].filter(u => JSON.stringify(normMeta(kmeta[u])) !== JSON.stringify(normMeta(dmeta[u])));
  const dCust = (await env.DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE driver_id=?").bind(DRIVER_ID).first()).n;
  const r = {
    bookings: { kv: kb.length, d1: db.length },
    byStatus: { kv: byStatus(kb), d1: byStatus(db) },
    active: { kv: kb.filter(isActive).length, d1: db.filter(isActive).length },
    customers: { kv: new Set(kb.map(b => b.userId)).size, d1: dCust },
    missingInD1: missingInD1.slice(0, 20), extraInD1: extraInD1.slice(0, 20), different: different.slice(0, 20),
    metaDiff: metaDiff.slice(0, 20),
    settingsEqual: sortedJSON(ks) === sortedJSON(ds),
  };
  r.ok = !missingInD1.length && !extraInD1.length && !different.length && !metaDiff.length && r.settingsEqual && r.customers.kv === r.customers.d1;
  return r;
}

// =====================================================================
// 司機（多司機核心）
//   每位司機：drivers 表（狀態）、driver_settings（品牌、車型…、tier）、driver_secrets（LINE 設定，AES-GCM 加密）
//   路由：客人表單 /d/<driverId>/，API /d/<driverId>/bookings…；舊的 / 與 /bookings 視為 felix
// =====================================================================
const DRIVER_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
// Felix 的舊設定（D1 裡還沒填時才用），其他司機沒有任何預設值
const FELIX_FALLBACK = {
  settings: { brand: "Felix Taxi", headline: "Felix 多元計程車", plate: "TEH-5858", carModel: "Corolla Cross 油電車", carColor: "白色",
    driverType: "multi", fleet: "國通", phone1: "0800-058-383", phone2: "04-2375-8383",
    // 人數行李與司機特色（2026-12-28 小豬交接：Felix 預設 4 人座 1-2人4件/3人3件/4人3件；特色照舊選單「無菸・無毒、無酒味・無檳榔」，付款方式照接力棒已定案）
    maxPassengers: 4, luggage: [{ from: 1, to: 2, bags: 4, note: "3 件後廂＋1 件前座" }, { from: 3, to: 3, bags: 3, note: "後廂" }, { from: 4, to: 4, bags: 3, note: "後廂" }],
    noSmoke: true, noDrug: true, noAlcohol: true, noBetel: true, payments: "現金、TWQR、台灣Pay、全支付、街口支付" }, // 使用者 2026-12-28：Felix 是國通車隊多元；駕駛編號不給預設，沒填就不顯示進線那段
  creds: { loginChannelId: CLIENT_ID, liffId: "2013437791-xZNCtVXy" },
};
const SECRET_FIELDS = ["loginChannelId", "liffId", "messagingToken", "channelSecret"];
// 做法 D：平台共用的 LINE Login 頻道＋LIFF（Worker 變數 SHARED_LOGIN_CHANNEL_ID、SHARED_LIFF_ID）。
// 司機的官方帳號由平台用管理員權限開 Messaging API、接到同一個 Provider，客人 userId 才對得上。
function sharedLiff(env) {
  const ch = String(env.SHARED_LOGIN_CHANNEL_ID || "").trim(), liff = String(env.SHARED_LIFF_ID || "").trim();
  return /^\d{6,20}$/.test(ch) && /^\d+-[A-Za-z0-9]+$/.test(liff) ? { loginChannelId: ch, liffId: liff } : null;
}
const felixFallbackOn = env => String(env.FELIX_FALLBACK || "").toLowerCase() !== "off";
// felix 還在沿用舊值的欄位（給管理者看，全部填好、驗證過才把 FELIX_FALLBACK 設成 off）
function felixFallbackFields(rawSettings, hints) {
  const out = [];
  for (const k of Object.keys(FELIX_FALLBACK.settings)) if (!rawSettings || rawSettings[k] === "" || rawSettings[k] == null) out.push(k);
  for (const k of ["loginChannelId", "liffId", "messagingToken"]) if (!hints || !hints[k]) out.push(k);
  return out;
}

// ---------- AES-GCM 加密（主金鑰：Worker secret SECRETS_KEY，base64 32 bytes） ----------
const b64e = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function aesKey(env, version) {
  const raw = version === 1 ? env.SECRETS_KEY : env["SECRETS_KEY_V" + version];
  if (!raw) throw new Error("missing SECRETS_KEY" + (version === 1 ? "" : "_V" + version));
  const bytes = b64d(raw);
  if (bytes.length !== 32) throw new Error("SECRETS_KEY must be 32 bytes (base64)");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const keyVersion = env => Number(env.SECRETS_KEY_VERSION) || 1;
async function encryptJSON(env, obj, aad) {
  const v = keyVersion(env), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) }, await aesKey(env, v), new TextEncoder().encode(JSON.stringify(obj)));
  return { v, iv: b64e(iv), ct: b64e(ct) };
}
async function decryptJSON(env, row, aad) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(row.iv), additionalData: new TextEncoder().encode(aad) }, await aesKey(env, row.key_version), b64d(row.enc));
  return JSON.parse(new TextDecoder().decode(pt));
}
const hintOf = v => v ? "已設定（末 4 碼 " + String(v).slice(-4) + "）" : "";

async function getSecrets(env, driverId) {
  if (env.DB) {
    const row = await env.DB.prepare("SELECT * FROM driver_secrets WHERE driver_id=?").bind(driverId).first();
    if (row) return await decryptJSON(env, row, "driver:" + driverId);
  }
  return {};
}
async function putSecrets(env, driverId, patch) {
  const cur = await getSecrets(env, driverId);
  for (const f of SECRET_FIELDS) if (typeof patch[f] === "string" && patch[f].trim()) cur[f] = patch[f].trim().slice(0, 400);
  const e = await encryptJSON(env, cur, "driver:" + driverId);
  const hints = {}; for (const f of SECRET_FIELDS) hints[f] = hintOf(cur[f]);
  await env.DB.prepare("INSERT OR REPLACE INTO driver_secrets (driver_id,enc,iv,key_version,hints,updated_at) VALUES (?,?,?,?,?,?)")
    .bind(driverId, e.ct, e.iv, e.v, JSON.stringify(hints), new Date().toISOString()).run();
  return hints;
}

// 讀一位司機的完整資料。找不到回 null。
async function loadDriver(env, driverId) {
  if (!DRIVER_ID_RE.test(driverId || "")) return null;
  const store = makeStore(env, driverId);
  if (!store) return null;
  let status = "active";
  if (env.DB) {
    const row = await env.DB.prepare("SELECT status FROM drivers WHERE id=?").bind(driverId).first();
    if (row) status = row.status; else if (driverId !== DRIVER_ID) return null;
  } else if (driverId !== DRIVER_ID) return null;
  const isFelix = driverId === DRIVER_ID && felixFallbackOn(env); // FELIX_FALLBACK=off 時 felix 跟其他司機一樣，只讀 D1
  const raw = await store.getSettings();
  const settings = isFelix ? { ...FELIX_FALLBACK.settings, ...Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "" && v != null)) } : raw;
  let secrets = {};
  try { secrets = await getSecrets(env, driverId); } catch (e) { secrets = {}; } // 主金鑰沒設或解不開時視為未設定
  // 司機自己有 LIFF 就用自己的（Login 與 LIFF 成對），沒有就用平台共用的
  const own = { loginChannelId: secrets.loginChannelId || (isFelix ? FELIX_FALLBACK.creds.loginChannelId : ""), liffId: secrets.liffId || (isFelix ? FELIX_FALLBACK.creds.liffId : "") };
  const sh = sharedLiff(env), useShared = !own.liffId && !!sh;
  const creds = {
    loginChannelId: useShared ? sh.loginChannelId : own.loginChannelId,
    liffId: useShared ? sh.liffId : own.liffId,
    shared: useShared,
    messagingToken: secrets.messagingToken || (isFelix ? (env.LINE_TOKEN || "") : ""),
    channelSecret: secrets.channelSecret || (isFelix ? (env.LINE_CHANNEL_SECRET || "") : ""),
  };
  return { id: driverId, status, settings, rawSettings: raw, creds, store };
}

async function verify(req, clientId) {
  const auth = req.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token || !clientId) return null;
  const r = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: token, client_id: clientId }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return j.sub ? { userId: j.sub, name: j.name || "" } : null;
}

// ---------- 後台登入（LINE Login＋session cookie） ----------
// 需要的設定（wrangler secret）：
//   ADMIN_LOGIN_CHANNEL_ID、ADMIN_LOGIN_CHANNEL_SECRET：平台自己的 LINE Login 頻道（後台專用）
//   ADMIN_LINE_USER_IDS：管理者的 LINE userId，逗號分隔；D1 admins 表也算
//   司機帳號：D1 driver_accounts 表（KV 模式時用 KV "driver-accounts"）
//   舊的管理密碼（ADMIN_KEY、x-admin-key）已移除，後台只能用 LINE 登入（使用者 2026-12-27 定案）
// Session 存在 KV（有到期時間）。
const SESSION_TTL = 30 * 24 * 3600; // 登入維持 30 天（2026-12-29 林老師核准）
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
const randToken = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256hex = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256hex(String(a)), sha256hex(String(b))]);
  let r = 0; for (let i = 0; i < x.length; i++) r |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return r === 0;
}
function getCookie(req, name) {
  for (const part of (req.headers.get("Cookie") || "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return "";
}
const setCookie = (name, val, maxAge, sameSite = "Strict") =>
  `${name}=${encodeURIComponent(val)}; Path=/admin; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAge}`;
const lineLoginOn = env => !!(env.ADMIN_LOGIN_CHANNEL_ID && env.ADMIN_LOGIN_CHANNEL_SECRET);
// 管理者入口網址由 Worker 變數 ADMIN_PATH 決定；沒設時照舊（管理者在 /admin 登入）
const adminPath = env => { const v = String(env.ADMIN_PATH || "").trim(); return /^\/[A-Za-z0-9_-]{8,64}$/.test(v) && !/^\/admin/i.test(v) ? v : ""; };
async function roleFor(env, platform, sub) {
  const admins = String(env.ADMIN_LINE_USER_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (admins.includes(sub) || await platform.isAdmin(sub)) return { role: "admin", driverId: "" };
  const d = await platform.driverOf(sub);
  return d ? { role: "driver", driverId: d } : null;
}
async function getAuth(req, env) {
  const t = getCookie(req, "fs");
  if (t) {
    const raw = await env.BOOKINGS.get("session:" + await sha256hex(t));
    if (raw) { const s = JSON.parse(raw); if (s.exp > Date.now()) {
      // 設了管理者入口後，不是從那裡登入的管理者帳號只有司機視角
      const canAdmin = !!s.canAdmin || s.role === "admin";
      if (s.role === "admin" && !s.adm && adminPath(env)) return { ...s, role: "driver", driverId: s.ownDriverId || s.driverId || DRIVER_ID, canAdmin };
      return { ...s, canAdmin }; } }
  }
  return null;
}
const audit = (store, entry) => store.audit({ at: new Date().toISOString(), ...entry }).catch(() => {});
const escHtml = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const htmlMsg = (title, body, s = 200, back = "/admin") => new Response(
  `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title></head><body style="font-family:sans-serif;padding:24px;line-height:1.7"><h2>${escHtml(title)}</h2>${body}${back ? `<p><a href="${back}">回後台</a></p>` : ""}</body></html>`,
  { status: s, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

async function handleLogin(req, env, url, platform) {
  if (url.pathname === "/admin/whoami") {
    const a = await getAuth(req, env);
    return ajson({ loggedIn: !!a, role: a ? a.role : "", name: a ? a.name : "", driverId: a ? a.driverId : "", canAdmin: !!(a && a.canAdmin), via: a ? "line" : "", lineLogin: lineLoginOn(env), contact: contactUrl(env) });
  }
  const ap = adminPath(env), viaAdm = !!ap && url.pathname === ap;
  if ((url.pathname === "/admin/login" || viaAdm) && req.method === "GET") {
    if (!lineLoginOn(env)) return htmlMsg("LINE 登入尚未設定", "<p>請先設定後台專用的 LINE Login 頻道。</p>", 404);
    const state = randToken(16) + (viaAdm ? "a" : ""), nonce = randToken(16);
    const q = new URLSearchParams({ response_type: "code", client_id: env.ADMIN_LOGIN_CHANNEL_ID, redirect_uri: url.origin + "/admin/callback", state, scope: "openid profile", nonce });
    return new Response(null, { status: 302, headers: { Location: "https://access.line.me/oauth2/v2.1/authorize?" + q, "Set-Cookie": setCookie("fl", state + "." + nonce, 600, "Lax"), "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/admin/callback" && req.method === "GET") {
    if (!lineLoginOn(env)) return htmlMsg("LINE 登入尚未設定", "", 404);
    const [state, nonce] = getCookie(req, "fl").split(".");
    const code = url.searchParams.get("code") || "";
    if (!state || !code || url.searchParams.get("state") !== state) return htmlMsg("登入失敗", "<p>登入逾時或連結不正確，請重新登入。</p>", 400);
    const tr = await fetch("https://api.line.me/oauth2/v2.1/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: url.origin + "/admin/callback", client_id: env.ADMIN_LOGIN_CHANNEL_ID, client_secret: env.ADMIN_LOGIN_CHANNEL_SECRET }),
    });
    const tj = tr.ok ? await tr.json() : {};
    if (!tj.id_token) return htmlMsg("登入失敗", "<p>LINE 沒有回傳登入資料，請重新登入。</p>", 400);
    const vr = await fetch("https://api.line.me/oauth2/v2.1/verify", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id_token: tj.id_token, client_id: env.ADMIN_LOGIN_CHANNEL_ID, nonce }),
    });
    const vj = vr.ok ? await vr.json() : {};
    if (!vj.sub) return htmlMsg("登入失敗", "<p>登入資料驗證失敗，請重新登入。</p>", 400);
    let r = await roleFor(env, platform, vj.sub);
    const canAdmin = !!(r && r.role === "admin");
    const ownDriverId = canAdmin ? ((await platform.driverOf(vj.sub)) || DRIVER_ID) : "";
    const adm = !!ap && state.endsWith("a");
    // 管理者帳號從 /admin 登入：只進司機視角（自己綁的司機，沒有就是 Felix）
    if (r && r.role === "admin" && ap && !adm) r = { role: "driver", driverId: ownDriverId };
    if (!r) {
      await audit(platform, { action: "login_denied", actor: vj.sub });
      return htmlMsg("此 LINE 帳號沒有後台權限", `<p>請把下面這串代碼傳給客服開通：</p><p><code style="font-size:18px">${escHtml(vj.sub)}</code></p>`, 403);
    }
    const token = randToken(32);
    const sess = { sub: vj.sub, name: String(vj.name || "").slice(0, 50), role: r.role, driverId: r.driverId, ...(canAdmin ? { canAdmin: true, ownDriverId } : {}), ...(r.role === "admin" && adm ? { adm: true } : {}), exp: Date.now() + SESSION_TTL * 1000 };
    await env.BOOKINGS.put("session:" + await sha256hex(token), JSON.stringify(sess), { expirationTtl: SESSION_TTL });
    await audit(platform, { action: "login", actor: vj.sub, role: r.role, driverId: r.driverId });
    const h = new Headers({ Location: "/admin", "Cache-Control": "no-store" });
    h.append("Set-Cookie", setCookie("fs", token, SESSION_TTL));
    h.append("Set-Cookie", setCookie("fl", "", 0, "Lax"));
    return new Response(null, { status: 302, headers: h });
  }
  if (url.pathname === "/admin/switch" && req.method === "POST") {
    const a = await getAuth(req, env);
    if (!a || !a.canAdmin) return ajson({ error: "forbidden" }, 403);
    const body = await req.json().catch(() => ({}));
    const t = getCookie(req, "fs"), key = "session:" + await sha256hex(t);
    const raw = await env.BOOKINGS.get(key); if (!raw) return ajson({ error: "unauthorized" }, 401);
    const sess = JSON.parse(raw);
    if (body.to === "admin") { sess.role = "admin"; sess.adm = true; sess.driverId = ""; }
    else { sess.role = "driver"; sess.adm = false; sess.driverId = sess.ownDriverId || DRIVER_ID; }
    sess.canAdmin = true;
    const remain = Math.max(60, Math.floor((sess.exp - Date.now()) / 1000));
    await env.BOOKINGS.put(key, JSON.stringify(sess), { expirationTtl: remain });
    return ajson({ ok: true, role: sess.role });
  }
  if (url.pathname === "/admin/logout" && req.method === "POST") {
    const t = getCookie(req, "fs");
    if (t) await env.BOOKINGS.delete("session:" + await sha256hex(t));
    return ajson({ ok: true }, 200, { "Set-Cookie": setCookie("fs", "", 0) });
  }
  return null;
}

// ---------- 司機類型（使用者 2026-12-28 定案：只開放小黃、可指定司機車隊的多元司機） ----------
const DRIVER_TYPES = { taxi: "小黃", multi: "多元" };
const normType = v => Object.prototype.hasOwnProperty.call(DRIVER_TYPES, v) ? v : "";
const fleetLabel = f => { f = String(f || "").trim(); return !f ? "所屬車隊" : /(車隊|車行)$/.test(f) ? f : f + "車隊"; };
// 給客人看的車資說明；類型未設定就不顯示
const fareLine = st => st.driverType === "taxi" ? "車資：依計費表（跳錶）收費" : st.driverType === "multi" ? "車資：依" + fleetLabel(st.fleet) + "規定收費" : "";
// 多元司機確認接單後，請客人進線車隊指定駕駛編號（舊版 Felix 確認訊息，2026-12-26 1f7cd9e 之前）；缺叫車電話或駕駛編號就不顯示
// callStep：每位司機可關掉這段（預設開）
const callStepOn = st => st.driverType === "multi" && st.callStep !== false && !!String(st.phone1 || st.phone2 || "").trim() && !!String(st.driverNo || "").trim();
// 客人表單用：車資說明＋多元的派單提醒
const fareView = st => ({ type: st.driverType || "", fare: fareLine(st),
  call: callStepOn(st) ? "司機確認接單後，會請你撥打" + fleetLabel(st.fleet) + "叫車電話、指定駕駛編號，完成正式派單。" : "" });

// ---------- 人數行李、司機特色（每位司機自己設定；2026-12-28 小豬交接） ----------
// 沒設定的司機沿用原本表單上的規範（4 人座），行為跟以前一樣
const DEFAULT_LUGGAGE = { maxPassengers: 4, luggage: [{ from: 1, to: 2, bags: 4, note: "3 件後廂＋1 件前座" }, { from: 3, to: 3, bags: 3, note: "後廂" }, { from: 4, to: 4, bags: 3, note: "後廂" }],
  luggageNote: "21–29 吋行李箱計 1 件；貼身小包 30cm 內免計；21 吋以下隨身包袋 2 件計 1 件；高爾夫球袋計 1 件；折疊輪椅計 2 件；單車拆輪組計 3 件。輪椅請折疊，特殊行李請先留言詢問。" };
const FEATURE_FLAGS = { noSmoke: "無菸", noDrug: "無毒", noAlcohol: "無酒味", noBetel: "無檳榔" };
const MAX_PASSENGERS = 9, MAX_BAGS = 20;
function luggageOf(st) {
  const m = Number(st.maxPassengers);
  const max = Number.isInteger(m) && m >= 1 && m <= MAX_PASSENGERS ? m : DEFAULT_LUGGAGE.maxPassengers;
  const src = Array.isArray(st.luggage) && st.luggage.length ? st.luggage : DEFAULT_LUGGAGE.luggage;
  const rows = src.filter(r => r && r.from >= 1 && r.from <= max).map(r => ({ from: r.from, to: Math.min(r.to, max), bags: r.bags, note: String(r.note || "") }));
  return { max, rows, note: st.luggageNote != null ? String(st.luggageNote) : DEFAULT_LUGGAGE.luggageNote, car: [st.carColor, st.carModel].filter(Boolean).join(" ") };
}
const bagsFor = (lg, people) => { const r = lg.rows.find(r => people >= r.from && people <= r.to); return r ? r.bags : -1; };
const peopleLabel = r => r.from === r.to ? r.from + " 人" : r.from + "–" + r.to + " 人";
// 司機後台填的行李規範：一行一組「人數 件數 說明」，例：1-2 4 3 件後廂＋1 件前座
function parseLuggage(text, max) {
  const rows = [];
  for (const line of String(text || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const m = line.match(/^(\d{1,2})\s*(?:[-–~～到至]\s*(\d{1,2}))?\s*人?\s+(\d{1,2})\s*件?\s*(.*)$/);
    if (!m) return { error: "看不懂這一行：「" + line.slice(0, 30) + "」，格式是「人數 件數 說明」，例：1-2 4 3 件後廂＋1 件前座" };
    const from = Number(m[1]), to = Number(m[2] || m[1]), bags = Number(m[3]);
    if (from < 1 || to < from || to > MAX_PASSENGERS || bags > MAX_BAGS) return { error: "這一行的數字不合理：「" + line.slice(0, 30) + "」" };
    rows.push({ from, to, bags, note: m[4].replace(/^[（(]|[）)]$/g, "").trim().slice(0, 40) });
  }
  if (!rows.length) return { error: "行李規範至少要填一組" };
  rows.sort((a, b) => a.from - b.from);
  for (let n = 1; n <= max; n++) { const hit = rows.filter(r => n >= r.from && n <= r.to).length;
    if (hit === 0) return { error: "行李規範沒有涵蓋 " + n + " 人，要涵蓋 1 到 " + max + " 人" };
    if (hit > 1) return { error: n + " 人出現在兩組規範裡，請合併成一組" }; }
  return { rows: rows.filter(r => r.from <= max) };
}
const luggageText = rows => rows.map(r => (r.from === r.to ? r.from : r.from + "-" + r.to) + " " + r.bags + (r.note ? " " + r.note : "")).join("\n");
// 客人表單用
const luggageView = st => { const lg = luggageOf(st); return { max: lg.max, rows: lg.rows, note: lg.note, maxBags: Math.max(0, ...lg.rows.map(r => r.bags)) }; };
function featureLines(st) {
  const flags = Object.keys(FEATURE_FLAGS).filter(k => st[k] === true).map(k => FEATURE_FLAGS[k]);
  const car = [st.carColor, st.carModel].filter(Boolean).join(" ");
  const out = [];
  if (flags.length) out.push("✅ " + flags.join("・"));
  if (car || st.plate) out.push("🚗 車輛：" + [car, st.plate ? "車牌 " + st.plate : ""].filter(Boolean).join("（") + (car && st.plate ? "）" : ""));
  if (st.driverType === "taxi") out.push("🚕 小黃計程車，依計費表（跳錶）收費");
  else if (st.driverType === "multi") out.push("🚕 多元計程車，" + fleetLabel(st.fleet));
  if (String(st.disinfect || "").trim()) out.push("🧼 消毒：" + String(st.disinfect).trim());
  if (String(st.payments || "").trim()) out.push("💳 付款方式：" + String(st.payments).trim());
  if (String(st.featureNote || "").trim()) out.push("💬 " + String(st.featureNote).trim());
  return out;
}
function bookButton(drv) { const links = menuLinks(drv); return links ? [{ type: "button", style: "primary", color: "#06C755", action: { type: "uri", label: "我要預約", uri: links.book } }] : []; }
function luggageCard(drv) {
  const st = drv.settings, lg = luggageOf(st), brand = st.brand || "司機";
  const contents = [
    { type: "text", text: "🧳 人數與行李規範", weight: "bold", size: "lg", wrap: true },
    { type: "text", text: (lg.car ? lg.car + "，" : "") + "最多 " + lg.max + " 位乘客", size: "sm", color: "#555555", wrap: true },
    { type: "box", layout: "vertical", spacing: "sm", backgroundColor: "#FFF8E6", cornerRadius: "12px", paddingAll: "12px", contents:
      lg.rows.map(r => ({ type: "box", layout: "baseline", spacing: "md", contents: [
        { type: "text", text: peopleLabel(r), weight: "bold", flex: 2 },
        { type: "text", text: r.bags + " 件" + (r.note ? "（" + r.note + "）" : ""), flex: 5, wrap: true }] })) },
    ...(lg.note ? [{ type: "text", text: lg.note, size: "sm", color: "#777777", wrap: true }] : []),
  ];
  return { type: "flex", altText: brand + " 人數與行李規範", contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "md", contents },
    ...(bookButton(drv).length ? { footer: { type: "box", layout: "vertical", contents: bookButton(drv) } } : {}) } };
}
function featuresCard(drv) {
  const st = drv.settings, brand = st.brand || "司機", lines = featureLines(st);
  const contents = [
    { type: "text", text: "✨ " + brand + " 司機特色", weight: "bold", size: "lg", wrap: true },
    ...(lines.length ? lines.map(t => ({ type: "text", text: t, wrap: true })) : [{ type: "text", text: "司機還沒填寫特色，歡迎直接留言詢問。", wrap: true, color: "#777777" }]),
  ];
  return { type: "flex", altText: brand + " 司機特色", contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "md", contents },
    ...(bookButton(drv).length ? { footer: { type: "box", layout: "vertical", contents: bookButton(drv) } } : {}) } };
}
// 圖文選單送出的文字（setupRichMenu）與客人自己打的關鍵字都會觸發
const KEYWORDS = [[["人數與行李規範", "人數行李", "行李規範"], luggageCard], [["司機特色"], featuresCard]];
async function lineSigOk(secret, body, sig) {
  if (!secret || !sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return await safeEqual(btoa(String.fromCharCode(...mac)), sig);
}
// LINE webhook：/line/webhook/<司機代號>，用該司機的 Channel secret 驗簽，只回上面兩個關鍵字
async function handleWebhook(req, env, driverId) {
  const drv = await loadDriver(env, driverId);
  if (!drv) return new Response("not found", { status: 404 });
  const body = await req.text();
  if (!(await lineSigOk(drv.creds.channelSecret, body, req.headers.get("x-line-signature") || ""))) return new Response("bad signature", { status: 401 });
  let events = []; try { events = JSON.parse(body).events || []; } catch (_) { return new Response("bad body", { status: 400 }); }
  if (drv.status !== "active" || !drv.creds.messagingToken) return new Response("ok");
  for (const ev of events.slice(0, 5)) {
    if (ev.type !== "message" || !ev.message || ev.message.type !== "text" || !ev.replyToken) continue;
    const text = String(ev.message.text || "").trim().replace(/\s+/g, "");
    const hit = KEYWORDS.find(([words]) => words.includes(text));
    if (!hit) continue;
    await fetch(LINE_API + "/message/reply", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + drv.creds.messagingToken },
      body: JSON.stringify({ replyToken: ev.replyToken, messages: [hit[1](drv)] }) }).catch(() => {});
  }
  return new Response("ok");
}

// ---------- LINE 推播（用該司機自己的 Messaging API token） ----------
const CONFIRM_NOTE = brand => "本趟為預約載客，由 " + brand + " 合格計程車駕駛為您服務，車輛依規定投保相關保險 🛡️";
// 取消規則文案跟著司機設定的 cancelCutoffMin（預設 30 分鐘）；設 0 = 出發前隨時可系統取消，不出現「0 分鐘」
function cancelRuleText(st){ const m = cancelRule(st).cutoff;
  return m > 0
    ? "如需取消，請於出發前 " + m + " 分鐘以上於系統取消；" + m + " 分鐘內請直接致電司機人工取消；若未取消直接 No-Show，將取消您的預約資格。"
    : "如需取消，請於出發前於系統取消；若未取消直接 No-Show，將取消您的預約資格。"; }
// 確認單與取消單共用同一模板（使用者 2026-12-30：取消訊息要與確定單相同規格），只差標題與結尾文案；不露出內部訂單代碼
// 車輛資訊（使用者 2026-12-31：確定單要有車牌/車型）：來源是司機設定 plate/carColor/carModel（後台司機設定可填）；
// 有填才顯示，沒填不顯示空欄（新司機如 Taxi1 未填就整段不出現）。佔位車牌照設定值顯示，不寫死。
const vehicleOf = st => ({ plate: String(st.plate || "").trim(), color: String(st.carColor || "").trim(), model: String(st.carModel || "").trim() });
function vehicleText(st) {
  const v = vehicleOf(st), lines = [];
  if (v.plate) lines.push("車牌：" + v.plate);
  if (v.model) lines.push("車型：" + v.model);
  if (v.color) lines.push("車色：" + v.color);
  return lines.length ? "\n\n🚗 車輛\n" + lines.join("\n") : "";
}
function vehicleBox(st) {
  const v = vehicleOf(st), car = [v.color, v.model].filter(Boolean).join(" ");
  if (!v.plate && !car) return [];
  return [
    { type: "text", text: "🚗 車輛", weight: "bold", size: "sm", color: "#555555" },
    { type: "box", layout: "vertical", backgroundColor: "#FDECEA", cornerRadius: "12px", paddingAll: "12px", contents: [
      ...(v.plate ? [{ type: "text", text: "車牌 " + v.plate, align: "center", color: "#E53935", weight: "bold", size: "xl" }] : []), // 車號紅字（使用者 2026-12-28）
      ...(car ? [{ type: "text", text: car, align: "center", color: "#555555", size: "sm", wrap: true }] : []),
    ]},
  ];
}
function bookingDetailText(drv, rec) {
  const fare = fareLine(drv.settings);
  return rec.type + (rec.dir ? "・" + rec.dir : "") + (placeLine(rec) ? "\n地點：" + placeLine(rec) : "") + "\n日期時間：" + rec.datetime + "\n" + (rec.addressLabel || "地址") + "：" + rec.address + (rec.dest ? "\n目的地：" + rec.dest : "") + (rec.people ? "\n人數：" + rec.people + " 人　行李：" + rec.bags + " 件" : "") + (fare ? "\n" + fare : "");
}
function bookingText(drv, rec, kind, note) {
  const brand = drv.settings.brand || "司機";
  const head = kind === "cancel" ? "❌ " + brand + " 已取消預約" : "✅ " + brand + " 已確認接單 🚕✨";
  const tail = kind === "cancel"
    ? "💛 暖心提醒\n" + (note || "這筆預約已取消，不會派車，也不會收取費用。") + "\n" + cancelRuleText(drv.settings) + "\n有其他時間需求，歡迎再預約，謝謝您！🙏"
    : "💛 暖心提醒\n" + CONFIRM_NOTE(brand) + "\n" + cancelRuleText(drv.settings) + "\n謝謝您的信任預約！🙏";
  return head + "\n" + bookingDetailText(drv, rec) + vehicleText(drv.settings) + "\n\n" + tail;
}
function bookingCard(drv, rec, kind, note) {
  const st = drv.settings, brand = st.brand || "司機";
  const detail = { type: "text", text: bookingDetailText(drv, rec), wrap: true };
  let contents;
  if (kind === "cancel") {
    contents = [
      { type: "text", text: "❌ " + brand + " 已取消預約", weight: "bold", size: "lg", wrap: true },
      { type: "separator" },
      { type: "text", text: "預約內容", weight: "bold", size: "sm", color: "#555555" },
      { ...detail, size: "sm", color: "#555555" },
      ...vehicleBox(st),
      { type: "text", text: "💛 暖心提醒", weight: "bold" },
      { type: "text", text: (note || "這筆預約已取消，不會派車，也不會收取費用。") + "\n" + cancelRuleText(st) + "\n有其他時間需求，歡迎再預約，謝謝您！🙏", wrap: true },
    ];
    return { type: "flex", altText: brand + " 已取消預約 " + rec.datetime + " " + rec.type,
      contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "md", contents } } };
  }
  if (callStepOn(st)) {
    // 多元：請客人進線車隊、指定駕駛編號完成正式派單（文字沿用舊版 Felix 確認訊息）
    const fleet = String(st.fleet || "").trim() || "所屬車隊", phone1 = String(st.phone1 || st.phone2).trim(), phone2 = st.phone1 ? String(st.phone2 || "").trim() : "";
    const custIsMobile = /^09/.test(String(rec.phone || "").replace(/\D/g, ""));
    const callNum = custIsMobile ? (phone2 || phone1) : phone1;
    contents = [
      { type: "text", text: "✅ " + brand + " 已確認接單 🚕✨\n剩最後一步，完成正式派單 👇", weight: "bold", size: "lg", wrap: true },
      { type: "text", text: "👇 請按下方綠色按鈕，撥打" + fleet + "派遣平台，告訴客服指定駕駛編號，完成正式派單", wrap: true },
      { type: "text", text: "叫車電話：" + phone1 + (phone2 ? "\n叫車電話：" + phone2 : ""), wrap: true },
      { type: "box", layout: "vertical", backgroundColor: "#FDECEA", cornerRadius: "12px", paddingAll: "12px", contents: [
        { type: "text", text: "指定駕駛編號", align: "center", color: "#B03A2E", weight: "bold" },
        { type: "text", text: String(st.driverNo).trim(), align: "center", color: "#E53935", weight: "bold", size: "4xl" },
      ]},
      { type: "button", style: "primary", color: "#06C755", action: { type: "uri", label: ("📞 現在就撥 " + callNum).slice(0, 40), uri: "tel:" + callNum.replace(/[^0-9+]/g, "") } },
      ...(phone2 ? [{ type: "text", text: custIsMobile ? "（免付費 " + phone1 + " 限市話撥打）" : "（市話撥打免付費專線）", size: "sm", color: "#888888", align: "center", wrap: true }] : []),
      { type: "separator" },
      { type: "text", text: "預約內容", weight: "bold", size: "sm", color: "#555555" },
      { ...detail, size: "sm", color: "#555555" },
      ...vehicleBox(st),
      { type: "text", text: "💛 暖心提醒", weight: "bold" },
      { type: "text", text: "透過合法車隊系統正式派單，不僅能留下完整的乘車紀錄 📋，還享有高額乘客險保障 🛡️，對您的搭車安全更有保障，謝謝您！🙏", wrap: true },
      { type: "text", text: cancelRuleText(st), size: "sm", color: "#888888", wrap: true },
    ];
  } else {
    contents = [
      { type: "text", text: "✅ " + brand + " 已確認接單 🚕✨", weight: "bold", size: "lg", wrap: true },
      detail,
      ...vehicleBox(st),
      { type: "text", text: "💛 暖心提醒", weight: "bold" },
      { type: "text", text: CONFIRM_NOTE(brand) + "\n" + cancelRuleText(st) + "\n謝謝您的信任預約！🙏", wrap: true },
    ];
  }
  const call = callStepOn(st);
  return { type: "flex", altText: brand + (call ? " 已確認接單，請進線" + (String(st.fleet || "").trim() || "所屬車隊") + "指定駕駛編號 " + String(st.driverNo).trim() : " 已確認接單 " + rec.datetime + " " + rec.type),
    contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "md", contents } } };
}
async function pushBookingCard(drv, rec, kind, note) {
  const token = drv.creds.messagingToken; if (!token) return false;
  try {
    const r = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ to: rec.userId, messages: [bookingCard(drv, rec, kind, note)] }),
    });
    return r.ok;
  } catch (_) { return false; }
}
async function pushConfirm(drv, rec) { await pushBookingCard(drv, rec, "confirm"); }
async function pushCancel(drv, rec, note) { return pushBookingCard(drv, rec, "cancel", note); }
async function pushText(drv, userId, text) {
  const token = drv.creds.messagingToken; if (!token) return;
  await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ to: userId, messages: [{ type: "text", text }] }),
  }).catch(() => {});
}

function distKm(a,b){if(!a||!b)return null;const[x1,y1]=a.split(",").map(Number),[x2,y2]=b.split(",").map(Number);
if(![x1,y1,x2,y2].every(isFinite))return null;
const R=6371,dLa=(x2-x1)*Math.PI/180,dLo=(y2-y1)*Math.PI/180;
const h=Math.sin(dLa/2)**2+Math.cos(x1*Math.PI/180)*Math.cos(x2*Math.PI/180)*Math.sin(dLo/2)**2;
return 2*R*Math.asin(Math.sqrt(h));}
const PLACE={"機場接送":"24.25383,120.59968","高鐵接送":"24.112129,120.616321"}; // 舊訂單沒有 place 時用（台中）
// ---------- 全國版：高鐵站、機場、牌照縣市（使用者 2026-12-27 核准規劃） ----------
// 座標：台中機場、台中高鐵站沿用舊值；其他取自地圖搜尋（Google 地點），部署前請小豬抽查。
const PLACES = {
  "h-ngg": { kind: "hsr", name: "高鐵南港站", pin: "25.053464,121.606862" },
  "h-tpe": { kind: "hsr", name: "高鐵台北站", pin: "25.047279,121.517643" },
  "h-bq":  { kind: "hsr", name: "高鐵板橋站", pin: "25.014051,121.463750" },
  "h-ty":  { kind: "hsr", name: "高鐵桃園站", pin: "25.013048,121.214782" },
  "h-hc":  { kind: "hsr", name: "高鐵新竹站", pin: "24.808165,121.040245" },
  "h-ml":  { kind: "hsr", name: "高鐵苗栗站", pin: "24.605824,120.825265" },
  "h-tc":  { kind: "hsr", name: "高鐵台中站", pin: "24.112129,120.616321" },
  "h-ch":  { kind: "hsr", name: "高鐵彰化站", pin: "23.874302,120.572162" },
  "h-yl":  { kind: "hsr", name: "高鐵雲林站", pin: "23.736300,120.416500" },
  "h-cy":  { kind: "hsr", name: "高鐵嘉義站", pin: "23.459250,120.322820" },
  "h-tn":  { kind: "hsr", name: "高鐵台南站", pin: "22.924637,120.285660" },
  "h-zy":  { kind: "hsr", name: "高鐵左營站", pin: "22.687210,120.308593" },
  // 桃園、松山、高雄接機不擋，但司機後台那張單會顯示警語，由司機自己決定接不接（使用者 2026-12-27 23:43／23:50 定案）。
  // 其他機場查不到明文規定，不顯示警語（使用者：沒查到的就不寫）。
  "a-tpe": { kind: "air", name: "桃園國際機場", pin: "25.081425,121.237503", pickupWarn: "桃園機場接客僅限機場排班計程車，違規可罰 9,000 至 90,000 元" },
  "a-tsa": { kind: "air", name: "臺北松山機場", pin: "25.067566,121.552699", pickupWarn: "松山機場接客僅限機場排班計程車，違規可罰 9,000 至 90,000 元。送客後只能在巡迴計程車指定上客處順道載客，不能停留等客" },
  "a-rmq": { kind: "air", name: "台中國際機場", pin: "24.25383,120.59968" },
  "a-cyi": { kind: "air", name: "嘉義機場", pin: "23.454597,120.403888" },
  "a-tnn": { kind: "air", name: "臺南機場", pin: "22.948145,120.216182" },
  "a-khh": { kind: "air", name: "高雄國際機場", pin: "22.571063,120.341946", pickupWarn: "高雄機場接客僅限機場排班計程車，或高雄機場核准的預約平台派出的單（車門須貼識別標誌）。本系統的預約單不在核准範圍，違規可罰 9,000 至 90,000 元" },
  "a-hun": { kind: "air", name: "花蓮機場", pin: "24.025265,121.614602" },
  "a-ttt": { kind: "air", name: "臺東機場", pin: "22.756299,121.107123" },
};
// 牌照縣市 → [高鐵站, 機場]，第一個是預設；離島先不開放
const CITY_PLACES = {
  "基隆市": [["h-ngg", "h-tpe"], ["a-tsa", "a-tpe"]],
  "臺北市": [["h-tpe", "h-ngg", "h-bq"], ["a-tsa", "a-tpe"]],
  "新北市": [["h-bq", "h-tpe", "h-ngg"], ["a-tsa", "a-tpe"]],
  "桃園市": [["h-ty", "h-hc", "h-bq"], ["a-tpe", "a-tsa"]],
  "新竹市": [["h-hc", "h-ml", "h-ty"], ["a-tpe", "a-tsa"]],
  "新竹縣": [["h-hc", "h-ml", "h-ty"], ["a-tpe", "a-tsa"]],
  "苗栗縣": [["h-ml", "h-hc", "h-tc"], ["a-rmq", "a-tpe"]],
  "臺中市": [["h-tc", "h-ch", "h-ml"], ["a-rmq", "a-tpe", "a-khh"]],
  "彰化縣": [["h-ch", "h-tc", "h-yl"], ["a-rmq", "a-tpe"]],
  "南投縣": [["h-tc", "h-ch"], ["a-rmq", "a-tpe"]],
  "雲林縣": [["h-yl", "h-ch", "h-cy"], ["a-rmq", "a-cyi", "a-tpe"]],
  "嘉義市": [["h-cy", "h-yl", "h-tn"], ["a-cyi", "a-tnn", "a-rmq"]],
  "嘉義縣": [["h-cy", "h-yl", "h-tn"], ["a-cyi", "a-tnn", "a-rmq"]],
  "臺南市": [["h-tn", "h-cy", "h-zy"], ["a-tnn", "a-khh"]],
  "高雄市": [["h-zy", "h-tn"], ["a-khh", "a-tnn"]],
  "屏東縣": [["h-zy", "h-tn"], ["a-khh"]],
  "宜蘭縣": [["h-ngg", "h-tpe"], ["a-tsa", "a-tpe"]],
  "花蓮縣": [[], ["a-hun"]],
  "臺東縣": [[], ["a-ttt"]],
};
// 「台中」「台中市」「臺中」都認得
function normCity(v) {
  const c = String(v || "").trim().replace(/^台/, "臺");
  if (CITY_PLACES[c]) return c;
  for (const suf of ["市", "縣"]) if (CITY_PLACES[c + suf]) return c + suf;
  return "";
}
const kindIds = (arr, kind) => Array.isArray(arr) ? [...new Set(arr.filter(id => PLACES[id] && PLACES[id].kind === kind))] : null;
// 縣市中心（縣市政府約略座標），只用來把站點清單由近到遠排序
const CITY_CENTER = {
  "基隆市": [25.128, 121.742], "臺北市": [25.033, 121.565], "新北市": [25.012, 121.465],
  "桃園市": [24.994, 121.301], "新竹市": [24.814, 120.967], "新竹縣": [24.827, 121.012],
  "苗栗縣": [24.565, 120.822], "臺中市": [24.138, 120.687], "彰化縣": [24.081, 120.538],
  "南投縣": [23.915, 120.684], "雲林縣": [23.709, 120.431], "嘉義市": [23.480, 120.449],
  "嘉義縣": [23.459, 120.293], "臺南市": [22.999, 120.227], "高雄市": [22.620, 120.312],
  "屏東縣": [22.677, 120.489], "宜蘭縣": [24.757, 121.753], "花蓮縣": [23.987, 121.602],
  "臺東縣": [22.758, 121.144],
};
// 站點依距司機縣市中心由近到遠排（使用者 2026-12-30 定案）；第一個＝預設選的最近站
function sortNear(ids, city) {
  const c = CITY_CENTER[city]; if (!c) return ids;
  const d = id => { const [la, ln] = PLACES[id].pin.split(",").map(Number);
    return (la - c[0]) ** 2 + ((ln - c[1]) * 0.91) ** 2; }; // 經度一度較短，粗算即可
  return [...ids].sort((a, b) => d(a) - d(b));
}
// 新司機（有牌照縣市）預設開：預設站＋建議鄰近站
const cityDefaults = city => { const c = CITY_PLACES[city]; return c ? { plateCity: city, hsrStations: [...c[0]], airports: [...c[1]] } : {}; };
// 這位司機的營業站點。沒設牌照縣市的舊司機（Felix）＝臺中市、只有台中高鐵站與台中機場，跟以前一樣
function driverPlaces(s) {
  s = s || {};
  const plateCity = CITY_PLACES[s.plateCity] ? s.plateCity : "";
  const city = plateCity || "臺中市";
  const def = plateCity ? CITY_PLACES[plateCity] : [["h-tc"], ["a-rmq"]];
  const hsr = sortNear(kindIds(s.hsrStations, "hsr") || def[0], city);
  const air = sortNear(kindIds(s.airports, "air") || def[1], city);
  const noPickup = kindIds(s.noPickup, "air") || []; // 預設每個機場都能接機；管理者可替個別司機設「只送機」
  return { plateCity, city, hsr, air, noPickup: noPickup.filter(id => air.includes(id)) };
}
const placeView = dp => ({ city: dp.city, plateCity: dp.plateCity,
  hsr: dp.hsr.map(id => ({ id, name: PLACES[id].name, pin: PLACES[id].pin })),
  air: dp.air.map(id => ({ id, name: PLACES[id].name, pin: PLACES[id].pin, noPickup: dp.noPickup.includes(id) })) });
const placeOf = b => (b.place && PLACES[b.place]) ? PLACES[b.place] : null;
const placePin = b => { const pl = placeOf(b); return pl ? pl.pin : PLACE[b.type]; };
const placeName = b => { const pl = placeOf(b); return pl ? pl.name : (b.type === "機場接送" ? "台中國際機場" : b.type === "高鐵接送" ? "高鐵台中站" : ""); };
const FLIGHT_RE = /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/;
const normFlight = v => String(v == null ? "" : v).toUpperCase().replace(/[\s-]/g, "").slice(0, 10);
// 給客人與司機看的一行：例「桃園國際機場・班機 BR61」
const placeLine = b => { const n = placeName(b); if (!n) return "";
  return n + (b.flightNo ? "・班機 " + b.flightNo : b.flightLater ? "・班機待補" : "") + (b.trainNo ? "・車次 " + b.trainNo : ""); };
function endPin(b){if(b.type==="長程接送")return b.pinDest||b.pin;
const going=b.dir==="送機"||b.dir==="送站";return going?placePin(b):b.pin;}
function startPin(b){if(b.type==="長程接送")return b.pin;
const going=b.dir==="送機"||b.dir==="送站";return going?b.pin:placePin(b);}
const DEFAULTS=Object.freeze({speed:35,buffer:15,travelSpeed:30,travelBuffer:10,travelDefault:30,airportMin:60,hsrMin:40,longMin:90,days:7,start:"05:30",end:"21:00"});
// 取消規則（司機可設定）：客人自己取消累計 cancelLimit 次凍結 freezeDays 天（任一設 0 = 不凍結，預設 3 次／14 天）；
// 出發前 cancelCutoffMin 分鐘內不能系統取消（預設 30，設 0 = 隨時可取消，司機自己願意承擔）
function cancelRule(st){ const n=(v,d,hi)=>{ if(v===""||v==null) return d; const x=Number(v); return Number.isInteger(x)&&x>=0&&x<=hi?x:d; };
  return { limit: n(st&&st.cancelLimit,3,20), days: n(st&&st.freezeDays,14,365), cutoff: n(st&&st.cancelCutoffMin,30,1440) }; }
function tripMin(b,cfg){const d=distKm(startPin(b),endPin(b));
return d==null?(b.type==="機場接送"?cfg.airportMin:b.type==="高鐵接送"?cfg.hsrMin:cfg.longMin):Math.ceil(d/cfg.speed*60)+cfg.buffer;}
function conflictBetween(a,b,cfg){ // a before b
const gap=(new Date(b.datetime.replace(" ","T"))-new Date(a.datetime.replace(" ","T")))/60000;
const d=distKm(endPin(a),startPin(b));
const travel=d==null?cfg.travelDefault:Math.ceil(d/cfg.travelSpeed*60)+cfg.travelBuffer;
return gap<tripMin(a,cfg)+travel;}

// ---------- 客人表單頁（每位司機一份設定，同一套程式） ----------
function renderForm(drv) {
  const liff = /^\d+-[A-Za-z0-9]+$/.test(drv.creds.liffId || "") ? drv.creds.liffId : "";
  const brand = drv.settings.brand || "預約接送", headline = drv.settings.headline || brand;
  const html = PAGE
    .replace('const API="__API_URL__";', "const API=" + JSON.stringify("/d/" + drv.id) + ";")
    .replace('const LIFF_ID = "__LIFF_ID__";', "const LIFF_ID = " + JSON.stringify(liff) + ";")
    .replace("__PLACES__", JSON.stringify(placeView(driverPlaces(drv.rawSettings || drv.settings))).replace(/</g, "\\u003c"))
    .replace("__FARE__", JSON.stringify(fareView(drv.settings)).replace(/</g, "\\u003c"))
    .replace("__LUGGAGE__", JSON.stringify(luggageView(drv.settings)).replace(/</g, "\\u003c"))
    .split("__BRAND__").join(escHtml(brand))
    .split("__HEADLINE__").join(escHtml(headline));
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

// ---------- 客人 API ----------
async function handleCustomer(req, env, ctx, drv, sub) {
  const store = drv.store;
  const user = await verify(req, drv.creds.loginChannelId);
  if (!user) return json({ error: "unauthorized" }, 401);
  const brand = drv.settings.brand || "司機";
  if (req.method === "POST" && sub === "/bookings") {
    if (drv.status !== "active") return json({ error: "suspended", message: "目前暫停接受線上預約 🙏 請直接留言聯絡司機。" }, 403);
    const b = await req.json().catch(() => null);
    if (!b || typeof b !== "object") return json({ error: "missing fields" }, 400);
    const str = (v, n) => typeof v === "string" ? v.trim().slice(0, n) : "";
    const bad = message => json({ error: "bad_input", message }, 400);
    const type = str(b.type, 20), dir = str(b.dir, 10), datetime = str(b.datetime, 16), address = str(b.address, 200), phone = str(b.phone, 20);
    if (!type || !datetime || !address || !phone) return json({ error: "missing fields" }, 400);
    if (!TYPES[type] || !TYPES[type].includes(dir)) return bad("預約類型不正確，請重新整理頁面後再試 🙏");
    const addressLabel = str(b.addressLabel, 20);
    if (addressLabel && !ADDR_LABELS.includes(addressLabel)) return bad("地址欄位不正確，請重新整理頁面後再試 🙏");
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(datetime)) return bad("日期時間格式不正確 🙏");
    if (!/^[0-9+\-() ]{9,20}$/.test(phone) || phone.replace(/\D/g, "").length < 9) return bad("電話格式不正確，請再確認一次 🙏");
    const pin = normPin(b.pin), pinDest = normPin(b.pinDest);
    if ((b.pin && !pin) || (b.pinDest && !pinDest)) return bad("地圖位置不正確，請重新點選地圖 🙏");
    // 全國版：站點、班機號碼、高鐵車次
    const extra = {};
    if (type !== "長程接送") {
      const dp = driverPlaces(drv.rawSettings || drv.settings), list = type === "機場接送" ? dp.air : dp.hsr;
      const place = str(b.place, 10) || list[0] || "";
      if (!list.includes(place)) return bad(list.length ? "接送地點不正確，請重新整理頁面後再試 🙏" : "司機目前沒有提供這種接送 🙏");
      if (dir === "接機" && dp.noPickup.includes(place)) return bad(PLACES[place].name + " 目前只提供送機 🙏");
      extra.place = place;
      if (dir === "接機") {
        const fn = normFlight(b.flightNo);
        if (fn && FLIGHT_RE.test(fn)) extra.flightNo = fn;
        else if (b.flightLater === true && !fn) extra.flightLater = true;
        else return bad(fn ? "班機號碼格式不正確（例：BR61、CI0102）🙏" : "請填班機號碼，或勾選「還不知道，之後告訴司機」🙏");
      }
      if (dir === "接站" && b.trainNo != null && String(b.trainNo).trim() !== "") {
        const tn = String(b.trainNo).trim();
        if (!/^\d{1,4}$/.test(tn)) return bad("高鐵車次只要填數字（例：123）🙏");
        extra.trainNo = tn;
      }
    }
    const cm = await store.getMeta(user.userId);
    if (cm.blacklisted) return json({ error: "blocked", message: "很抱歉，目前無法接受您的預約 🙏 如有疑問歡迎留言詢問。" }, 403);
    if (cm.frozenUntil && new Date(cm.frozenUntil) > new Date())
      return json({ error: "frozen", message: "很抱歉，因取消次數較多，您的預約功能暫時凍結至 " + cm.frozenUntil.slice(0,10) + " 🙏 之後歡迎再預約。" }, 403);
    const cfg = { ...DEFAULTS, ...drv.rawSettings };
    const dt = new Date(datetime.replace(" ", "T") + ":00+08:00");
    const hm = datetime.slice(11, 16);
    if (isNaN(dt) || dt.getTime() < Date.now() - 600000 || dt.getTime() > Date.now() + cfg.days * 86400000 + 86400000 || hm < cfg.start || hm > cfg.end)
      return json({ error: "out_of_range", message: "預約只開放 " + cfg.days + " 天內、每天 " + cfg.start + "–" + cfg.end + " 的時段 🙏 請改選時間。" }, 400);
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const rec = { id, userId: user.userId, name: user.name, status: "pending", createdAt: new Date().toISOString(),
      type, dir, datetime, address, addressLabel, dest: str(b.dest, 200), pin, pinDest,
      people: Math.min(MAX_PASSENGERS, Math.max(0, Math.floor(Number(b.people)) || 0)), bags: Math.min(MAX_BAGS, Math.max(0, Math.floor(Number(b.bags)) || 0)),
      phone, ...extra };
    { const lg = luggageOf(drv.settings); // 人數行李照司機自己的設定
      if (rec.people > lg.max) return json({ error: "too_many_people", message: "這台車最多 " + lg.max + " 位乘客 🙏 請改人數或留言詢問。" }, 400);
      if (rec.people && rec.bags > bagsFor(lg, rec.people)) return json({ error: "too_many_bags", message: rec.people + " 人最多 " + bagsFor(lg, rec.people) + " 件行李 🙏 請減少行李或留言詢問。" }, 400); }
    const c = await store.bookingContext(user.userId, datetime);
    for (const o of c.active) {
      const clash = o.datetime <= rec.datetime ? conflictBetween(o, rec, cfg) : conflictBetween(rec, o, cfg);
      if (clash) return json({ error: "conflict", message: "很抱歉，該時段與既有預約衝突，司機來不及接送 🙏 請改選其他時間，或直接留言詢問。" }, 409);
    }
    const LIMIT = TIER_LIMIT[tierOf(cfg)];
    const limitMsg = () => json({ error: "customer_limit", message: "熟客名額已滿，請直接留言聯絡司機 🙏" }, 403);
    if (!c.known && c.customerCount >= LIMIT) return limitMsg();
    const added = await store.addBooking(rec, LIMIT);
    if (!added.ok) return limitMsg();
    const pushLater = (async () => { await new Promise(r => setTimeout(r, 3000));
      await pushText(drv, user.userId, "您好，已收到您的預約資訊 🚕✨\n" + brand + " 會盡快確認，確認後會再通知您，謝謝您！🙏"); })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(pushLater);
    return json({ ok: true, id });
  }
  if (req.method === "GET" && sub === "/bookings") return json({ bookings: (await store.listUserBookings(user.userId)).map(b => placeLine(b) ? { ...b, placeLine: placeLine(b) } : b) });
  const fm = sub.match(/^\/bookings\/([\w-]+)\/flight$/);
  if (req.method === "POST" && fm) { // 客人補填／修改班機號碼
    const rec = await store.getBooking(fm[1]);
    if (!rec) return json({ error: "not found" }, 404);
    if (rec.userId !== user.userId) return json({ error: "forbidden" }, 403);
    if (rec.type !== "機場接送" || rec.dir !== "接機" || !["pending", "confirmed"].includes(rec.status)) return json({ error: "bad_input", message: "這筆預約不能改班機號碼 🙏" }, 400);
    if (new Date(rec.datetime.replace(" ", "T") + ":00+08:00").getTime() < Date.now()) return json({ error: "too_late", message: "預約時間已過，請直接聯絡司機 🙏" }, 400);
    const b = await req.json().catch(() => ({})); const fn = normFlight(b.flightNo);
    if (!FLIGHT_RE.test(fn)) return json({ error: "bad_input", message: "班機號碼格式不正確（例：BR61、CI0102）🙏" }, 400);
    rec.flightNo = fn; delete rec.flightLater;
    await store.updateBooking(rec);
    return json({ ok: true, flightNo: fn });
  }
  const m = sub.match(/^\/bookings\/([\w-]+)\/cancel$/);
  if (req.method === "POST" && m) {
    const rec = await store.getBooking(m[1]);
    if (!rec) return json({ error: "not found" }, 404);
    if (rec.userId !== user.userId) return json({ error: "forbidden" }, 403);
    const tripAt = new Date(rec.datetime.replace(" ", "T") + ":00+08:00").getTime();
    const cutoff = cancelRule(drv.settings).cutoff;
    if (rec.status !== "cancelled" && cutoff > 0 && tripAt - Date.now() < cutoff*60000)
      return json({ error: "too_late", message: "距離預約時間不到 " + cutoff + " 分鐘，系統無法取消 🙏 請直接致電司機（LINE 通話）人工取消；未致電直接爽約，將凍結您的預約權利。" }, 403);
    const wasCancelled = rec.status === "cancelled";
    rec.status = "cancelled";
    rec.cancelledAt = new Date().toISOString();
    await store.updateBooking(rec);
    // 取消通知與確定單同規格 Flex 卡片；推播不到（沒設 token 等）就回傳同版式文字，讓前端代送，不露出訂單代碼
    const notified = wasCancelled ? true : await pushCancel(drv, rec);
    if (!wasCancelled) {
      const cur = await store.getMeta(user.userId);
      const rule = cancelRule(drv.settings);
      if (rule.limit > 0 && rule.days > 0) {
        cur.cancelStreak = (cur.cancelStreak || 0) + 1;
        if (cur.cancelStreak >= rule.limit) {
          cur.frozenUntil = new Date(Date.now() + rule.days*86400000).toISOString();
          cur.cancelStreak = 0;
          await pushText(drv, user.userId, "您好，因取消次數已達 " + rule.limit + " 次，預約功能暫時凍結 " + rule.days + " 天（至 " + cur.frozenUntil.slice(0,10) + "）🙏 之後歡迎再預約，謝謝您的理解。");
        }
      } else cur.cancelStreak = 0; // 司機設定不凍結：不累計，之後改回門檻也不會被舊次數觸發
      await store.putMeta(user.userId, cur);
    }
    return json({ ok: true, notified, text: bookingText(drv, rec, "cancel") });
  }
  return json({ error: "not found" }, 404);
}

// ---------- 管理者後台 API（只有管理者） ----------

// ---------- 第三階段：司機資料（聯絡、城市、到期、繳費狀態）與清單 ----------
const PROFILE_KEYS = ["contact", "phone", "city", "expiresOn", "billing", "note"];
const BILLING = ["none", "trial", "paid", "overdue"];
const twDate = d => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 10);
function cleanProfile(b) {
  const t = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
  const o = { contact: t(b.contact, 30), phone: t(b.phone, 20), city: t(b.city, 10), expiresOn: t(b.expiresOn, 10), billing: t(b.billing, 10) || "none", note: t(b.note, 200) };
  if (o.phone && !/^[0-9+\-() ]{6,20}$/.test(o.phone)) return { error: "電話格式不正確" };
  if (o.expiresOn && !/^\d{4}-\d{2}-\d{2}$/.test(o.expiresOn)) return { error: "到期日請用 YYYY-MM-DD" };
  if (!BILLING.includes(o.billing)) return { error: "繳費狀態不正確" };
  return o;
}
const profileStmt = (DB, id, o, now) => DB.prepare(`INSERT INTO driver_profile (driver_id,contact,phone,city,expires_on,billing,note,updated_at) VALUES (?,?,?,?,?,?,?,?)
  ON CONFLICT(driver_id) DO UPDATE SET contact=excluded.contact, phone=excluded.phone, city=excluded.city, expires_on=excluded.expires_on, billing=excluded.billing, note=excluded.note, updated_at=excluded.updated_at`)
  .bind(id, o.contact || "", o.phone || "", o.city || "", o.expiresOn || "", o.billing || "none", o.note || "", now);
async function listDrivers(env, url) {
  const { results } = await env.DB.prepare(`SELECT d.id, d.status, d.created_at, s.data AS settings, x.hints, p.contact, p.phone, p.city, p.expires_on, p.billing, p.note, ls.bot_name, ls.basic_id, ls.checked_at, ls.rich_menu_id, ls.rich_menu_at,
      COALESCE(c.n,0) AS customers, COALESCE(b.n,0) AS bookings, COALESCE(b.act,0) AS active, COALESCE(a.n,0) AS accounts
    FROM drivers d LEFT JOIN driver_settings s ON s.driver_id=d.id LEFT JOIN driver_secrets x ON x.driver_id=d.id LEFT JOIN driver_profile p ON p.driver_id=d.id LEFT JOIN driver_line_state ls ON ls.driver_id=d.id
    LEFT JOIN (SELECT driver_id, COUNT(*) n FROM customers GROUP BY driver_id) c ON c.driver_id=d.id
    LEFT JOIN (SELECT driver_id, COUNT(*) n, SUM(status IN ('pending','confirmed')) act FROM bookings GROUP BY driver_id) b ON b.driver_id=d.id
    LEFT JOIN (SELECT driver_id, COUNT(*) n FROM driver_accounts GROUP BY driver_id) a ON a.driver_id=d.id
    ORDER BY d.created_at`).all();
  const today = twDate(new Date()), soon = twDate(new Date(Date.now() + 7 * 86400000));
  const fb = felixFallbackOn(env);
  return results.map(r => {
    const st = r.settings ? JSON.parse(r.settings) : {}; const tier = tierOf(st); const limit = TIER_LIMIT[tier];
    const line = r.hints ? JSON.parse(r.hints) : {}; const isFelix = r.id === DRIVER_ID;
    const fallback = isFelix && fb ? felixFallbackFields(st, line) : [];
    const eff = isFelix && fb ? { ...FELIX_FALLBACK.settings, ...Object.fromEntries(Object.entries(st).filter(([, v]) => v !== "" && v != null)) } : st;
 const sh = sharedLiff(env);
    const has = k => !!line[k] || (sh && !line.liffId && (k === "liffId" || k === "loginChannelId")) || (isFelix && fb && k !== "channelSecret" && k in FELIX_FALLBACK.creds) || (isFelix && fb && k === "messagingToken" && !!env.LINE_TOKEN);
    const missing = [];
    if (!has("liffId") || !has("loginChannelId")) missing.push("LIFF／Login 頻道");
    if (!has("messagingToken")) missing.push("推播 token");
    if (!r.accounts) missing.push("後台帳號");
    if (eff.driverType === "multi" && !callStepOn(eff)) missing.push("車隊叫車電話與駕駛編號");
    const flags = [];
    if (r.customers > limit) flags.push("over_limit"); else if (r.customers >= Math.floor(limit * 0.9)) flags.push("near_limit");
    if (r.expires_on && r.expires_on < today) flags.push("expired"); else if (r.expires_on && r.expires_on <= soon) flags.push("expiring");
    if (r.billing === "overdue") flags.push("overdue");
    if (r.status === "active" && missing.length) flags.push("incomplete");
    if (fallback.length) flags.push("fallback");
    return { id: r.id, status: r.status, createdAt: r.created_at, brand: st.brand || (isFelix && fb ? FELIX_FALLBACK.settings.brand : ""), tier, limit,
      customers: r.customers, bookings: r.bookings, active: r.active, accounts: r.accounts, line, formUrl: url.origin + "/d/" + r.id + "/",
      contact: r.contact || "", phone: r.phone || "", city: r.city || "", expiresOn: r.expires_on || "", billing: r.billing || "none", note: r.note || "",
      plateCity: driverPlaces(st).city, plateCitySet: !!driverPlaces(st).plateCity,
      driverType: eff.driverType || "", fleet: eff.fleet || "",
      flags, missing, ready: !missing.length, fallback,
      oa: { name: r.bot_name || "", basicId: r.basic_id || "", checkedAt: r.checked_at || "", richMenu: !!r.rich_menu_id, richMenuAt: r.rich_menu_at || "" },
      menuLink: line.liffId ? "" : (sh ? "https://liff.line.me/" + sh.liffId + "/" + r.id : (isFelix && fb ? "https://liff.line.me/" + FELIX_FALLBACK.creds.liffId : "")) };
  });
}
const csvCell = v => { let s = String(v == null ? "" : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
function driversCsv(list) {
  const head = ["代號", "品牌", "類型", "車隊", "狀態", "等級", "客人數", "名額", "進行中", "訂單", "聯絡人", "電話", "城市", "到期日", "繳費", "LINE 設定齊全", "建立時間", "備註"];
  const rows = list.map(d => [d.id, d.brand, DRIVER_TYPES[d.driverType] || "未設定", d.fleet, d.status, d.tier, d.customers, d.limit, d.active, d.bookings, d.contact, d.phone, d.city, d.expiresOn, d.billing, d.ready ? "是" : "否：" + d.missing.join("、"), d.createdAt, d.note].map(csvCell).join(","));
  return "\ufeff" + head.join(",") + "\n" + rows.join("\n");
}
const csvResponse = (text, name) => new Response(text, { headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store",
  "Content-Disposition": "attachment; filename=\"drivers.csv\"; filename*=UTF-8''" + encodeURIComponent(name) } });


// ---------- 做法 D：驗證司機官方帳號 token、一鍵設定預約圖文選單 ----------
const LINE_API = "https://api.line.me/v2/bot", LINE_DATA = "https://api-data.line.me/v2/bot";
const lineCall = (token, method, url, body, type) => fetch(url, { method, headers: { Authorization: "Bearer " + token, ...(body != null ? { "Content-Type": type || "application/json" } : {}) }, body: body == null ? undefined : (type ? body : JSON.stringify(body)) });
async function saveLineState(env, id, patch) {
  const cur = await env.DB.prepare("SELECT * FROM driver_line_state WHERE driver_id=?").bind(id).first() || {};
  const o = { bot_name: cur.bot_name || "", basic_id: cur.basic_id || "", checked_at: cur.checked_at || "", rich_menu_id: cur.rich_menu_id || "", rich_menu_at: cur.rich_menu_at || "", ...patch };
  await env.DB.prepare("INSERT OR REPLACE INTO driver_line_state (driver_id,bot_name,basic_id,checked_at,rich_menu_id,rich_menu_at) VALUES (?,?,?,?,?,?)")
    .bind(id, o.bot_name, o.basic_id, o.checked_at, o.rich_menu_id, o.rich_menu_at).run();
}
async function oaCheck(env, drv) {
  const r = await lineCall(drv.creds.messagingToken, "GET", LINE_API + "/info").catch(() => null);
  if (!r || !r.ok) return { ok: false, error: "bad_token", message: "LINE 不接受這個 token（可能貼錯或已重新發行）" };
  const j = await r.json().catch(() => ({}));
  const name = String(j.displayName || "").slice(0, 60), basicId = String(j.basicId || "").slice(0, 30);
  await saveLineState(env, drv.id, { bot_name: name, basic_id: basicId, checked_at: new Date().toISOString() });
  return { ok: true, name, basicId };
}
function menuLinks(drv) {
  if (!drv.creds.liffId) return null;
  const base = "https://liff.line.me/" + drv.creds.liffId + (drv.creds.shared ? "/" + drv.id : "");
  return { book: base, mine: base + "?tab=mine" };
}
async function setupWebhook(drv, origin) {
  const t = drv.creds.messagingToken, want = origin + "/line/webhook/" + drv.id;
  if (!drv.creds.channelSecret) return { ok: false, error: "no_secret", message: "沒有 Channel secret，自動回覆不能驗證來源，先不設定" };
  const cur = await lineCall(t, "GET", LINE_API + "/channel/webhook/endpoint").catch(() => null);
  const cj = cur && cur.ok ? await cur.json().catch(() => ({})) : {};
  if (cj.endpoint && cj.endpoint !== want) return { ok: false, error: "other_webhook", message: "這個官方帳號已經接了別的 webhook，沒有覆蓋" };
  if (cj.endpoint !== want) { const r = await lineCall(t, "PUT", LINE_API + "/channel/webhook/endpoint", { endpoint: want }).catch(() => null);
    if (!r || !r.ok) return { ok: false, error: "set_failed", message: "設定 webhook 網址失敗" }; }
  return { ok: true, endpoint: want, active: !!cj.active };
}
async function setupRichMenu(env, drv) {
  const links = menuLinks(drv); if (!links) return { ok: false, error: "no_liff", message: "沒有可用的 LIFF（請設定平台共用 LIFF 或司機自己的 LIFF）" };
  const t = drv.creds.messagingToken;
  const cell = (i, action) => ({ bounds: { x: (i % 3) * 833, y: Math.floor(i / 3) * 843, width: i % 3 === 2 ? 834 : 833, height: 843 }, action });
  const sep = links.book.includes("?") ? "&" : "?";
  const menu = { size: { width: 2500, height: 1686 }, selected: true, name: "預約選單", chatBarText: "預約叫車",
    areas: [cell(0, { type: "uri", label: "機場接送", uri: links.book + sep + "type=airport" }),
            cell(1, { type: "uri", label: "高鐵接送", uri: links.book + sep + "type=hsr" }),
            cell(2, { type: "uri", label: "長程接送", uri: links.book + sep + "type=long" }),
            cell(3, { type: "message", label: "人數行李", text: "人數與行李規範" }),
            cell(4, { type: "message", label: "預約派遣與付款方式", text: "預約派遣與付款方式" }),
            cell(5, { type: "message", label: "司機特色", text: "司機特色" })] };
  let r = await lineCall(t, "POST", LINE_API + "/richmenu", menu).catch(() => null);
  if (!r || !r.ok) return { ok: false, error: "create_failed", message: "建立圖文選單失敗（token 可能無效）" };
  const { richMenuId } = await r.json();
  r = await lineCall(t, "POST", LINE_DATA + "/richmenu/" + richMenuId + "/content", Uint8Array.from(atob(RICHMENU_B64), c => c.charCodeAt(0)), "image/jpeg").catch(() => null);
  if (!r || !r.ok) { await lineCall(t, "DELETE", LINE_API + "/richmenu/" + richMenuId).catch(() => {}); return { ok: false, error: "upload_failed", message: "上傳選單圖片失敗" }; }
  r = await lineCall(t, "POST", LINE_API + "/user/all/richmenu/" + richMenuId).catch(() => null);
  if (!r || !r.ok) { await lineCall(t, "DELETE", LINE_API + "/richmenu/" + richMenuId).catch(() => {}); return { ok: false, error: "default_failed", message: "設成預設選單失敗" }; }
  // 只刪平台之前替這位司機建的那一個，不碰司機自己做的選單
  const old = await env.DB.prepare("SELECT rich_menu_id FROM driver_line_state WHERE driver_id=?").bind(drv.id).first();
  if (old && old.rich_menu_id && old.rich_menu_id !== richMenuId) await lineCall(t, "DELETE", LINE_API + "/richmenu/" + old.rich_menu_id).catch(() => {});
  await saveLineState(env, drv.id, { rich_menu_id: richMenuId, rich_menu_at: new Date().toISOString() });
  return { ok: true, richMenuId, links };
}

async function handlePlatformAdmin(req, env, url, auth, platform) {
  const p = url.pathname;
  if (!p.startsWith("/admin/drivers")) return null;
  if (auth.role !== "admin") return ajson({ error: "forbidden" }, 403);
  if (!env.DB) return ajson({ error: "no_d1", message: "多司機需要 D1" }, 400);
  const DB = env.DB, now = new Date().toISOString();
  // 司機清單：只有狀態、等級、名額用量、聯絡資料與到期，不含客人資料。100–300 人在記憶體裡篩選分頁就夠。
  if ((p === "/admin/drivers" || p === "/admin/drivers/export") && req.method === "GET") {
    const all = await listDrivers(env, url);
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const fStatus = url.searchParams.get("status") || "", fTier = url.searchParams.get("tier") || "", fCity = url.searchParams.get("city") || "", fFlag = url.searchParams.get("flag") || "", fType = url.searchParams.get("type") || "";
    const list = all.filter(d => (!q || [d.id, d.brand, d.phone, d.contact].some(v => String(v || "").toLowerCase().includes(q)))
      && (!fStatus || d.status === fStatus) && (!fTier || d.tier === fTier) && (!fCity || d.city === fCity) && (!fFlag || d.flags.includes(fFlag)) && (!fType || (fType === "none" ? !d.driverType : d.driverType === fType)));
    if (p === "/admin/drivers/export") {
      await audit(platform, { action: "driver_export", actor: auth.sub, count: list.length });
      return csvResponse(driversCsv(list), "司機名單_" + twDate(new Date()) + ".csv");
    }
    const size = Math.min(Math.max(parseInt(url.searchParams.get("size"), 10) || 50, 10), 200);
    const pages = Math.max(1, Math.ceil(list.length / size));
    const page = Math.min(Math.max(parseInt(url.searchParams.get("page"), 10) || 1, 1), pages);
    const month = twDate(new Date()).slice(0, 7);
    const count = f => all.filter(f).length;
    const stats = { total: all.length, active: count(d => d.status === "active"), pending: count(d => d.status === "pending"), suspended: count(d => d.status === "suspended"),
      newThisMonth: count(d => twDate(new Date(d.createdAt)).slice(0, 7) === month),
      nearLimit: count(d => d.flags.includes("near_limit") || d.flags.includes("over_limit")), expiring: count(d => d.flags.includes("expiring")),
      expired: count(d => d.flags.includes("expired")), overdue: count(d => d.flags.includes("overdue")) };
    const queue = all.filter(d => d.status === "pending").sort((a, b) => a.createdAt < b.createdAt ? -1 : 1)
      .map(d => ({ id: d.id, brand: d.brand, createdAt: d.createdAt, ready: d.ready, missing: d.missing }));
    const cities = [...new Set(all.map(d => d.city).filter(Boolean))].sort();
    return ajson({ drivers: list.slice((page - 1) * size, page * size), total: list.length, page, pages, size, stats, queue, cities,
      secretsKey: !!env.SECRETS_KEY, dataMode: dataMode(env), felixFallback: felixFallbackOn(env), sharedLiff: sharedLiff(env), signup: signupMode(env), payment: payProvider(env) ? payProvider(env).name : "" });
  }
  // 批次：改等級／改狀態，一次最多 100 位
  if (p === "/admin/drivers/batch" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))].filter(x => DRIVER_ID_RE.test(x)) : [];
    if (!ids.length || ids.length > 100) return ajson({ error: "bad_ids", message: "一次選 1～100 位司機" }, 400);
    const exist = new Set((await DB.prepare("SELECT id FROM drivers WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all()).results.map(r => r.id));
    const done = [], skipped = ids.filter(x => !exist.has(x));
    if (body.action === "status") {
      if (!["active", "suspended", "pending"].includes(body.value)) return ajson({ error: "bad status" }, 400);
      const ok = ids.filter(x => exist.has(x));
      await DB.prepare("UPDATE drivers SET status=? WHERE id IN (SELECT value FROM json_each(?))").bind(body.value, JSON.stringify(ok)).run();
      for (const id of ok) { done.push(id); await audit(platform, { action: "driver_status", actor: auth.sub, driverId: id, to: body.value, batch: true }); }
    } else if (body.action === "tier") {
      body.value = normTier(body.value); if (!body.value) return ajson({ error: "bad tier" }, 400);
      for (const id of ids.filter(x => exist.has(x))) {
        const store = makeStore(env, id); if (!store) { skipped.push(id); continue; }
        const st = await store.getSettings(); const from = tierOf(st);
        await store.putSettings({ ...st, tier: body.value }); done.push(id);
        await audit(platform, { action: "set_tier", actor: auth.sub, driverId: id, from, to: body.value, batch: true });
      }
    } else if (body.action === "delete") {
      for (const id of ids.filter(x => exist.has(x))) {
        if (id === "felix") { skipped.push(id); continue; }
        await DB.batch([
          DB.prepare("DELETE FROM signup_applications WHERE driver_id=?").bind(id),
          DB.prepare("DELETE FROM driver_settings WHERE driver_id=?").bind(id),
          DB.prepare("DELETE FROM driver_profile WHERE driver_id=?").bind(id),
          DB.prepare("DELETE FROM driver_accounts WHERE driver_id=?").bind(id),
          DB.prepare("DELETE FROM driver_secrets WHERE driver_id=?").bind(id),
          DB.prepare("DELETE FROM driver_line_state WHERE driver_id=?").bind(id),
          DB.prepare("DELETE FROM drivers WHERE id=?").bind(id),
        ]);
        done.push(id); await audit(platform, { action: "driver_delete", actor: auth.sub, driverId: id, batch: true });
      }
    } else return ajson({ error: "bad_action" }, 400);
    return ajson({ ok: true, done, skipped });
  }
  // 新增司機
  if (p === "/admin/drivers" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const id = String(body.id || "").trim().toLowerCase();
    if (!DRIVER_ID_RE.test(id)) return ajson({ error: "bad_id", message: "司機代號只能用小寫英文、數字、減號，2～32 字" }, 400);
    if (await DB.prepare("SELECT 1 FROM drivers WHERE id=?").bind(id).first()) return ajson({ error: "exists", message: "這個代號已經有人用了" }, 409);
    const brand = String(body.brand || "").trim().slice(0, 50);
    if (body.driverType && !normType(body.driverType)) return ajson({ error: "bad_input", message: "司機類型只能是小黃或多元" }, 400);
    const typeSet = body.driverType ? { driverType: normType(body.driverType), ...(String(body.fleet || "").trim() ? { fleet: String(body.fleet).trim().slice(0, 50) } : {}) } : {};
    const prof = cleanProfile(body); if (prof.error) return ajson({ error: "bad_profile", message: prof.error }, 400);
    await DB.batch([
      DB.prepare("INSERT INTO drivers (id,status,created_at) VALUES (?,'pending',?)").bind(id, now),
      DB.prepare("INSERT OR REPLACE INTO driver_settings (driver_id,data,updated_at) VALUES (?,?,?)").bind(id, JSON.stringify({ tier: "Lite", brand, ...typeSet, ...cityDefaults(normCity(body.city)) }), now),
      profileStmt(DB, id, prof, now),
    ]);
    await audit(platform, { action: "driver_create", actor: auth.sub, driverId: id });
    return ajson({ ok: true, id });
  }
  const m = p.match(/^\/admin\/drivers\/([a-z0-9-]+)\/(status|tier|line|accounts|profile|oa-check|richmenu|paylink)$/);
  if (!m || req.method !== "POST") return ajson({ error: "not found" }, 404);
  const id = m[1];
  if (!await DB.prepare("SELECT 1 FROM drivers WHERE id=?").bind(id).first()) return ajson({ error: "not found" }, 404);
  const body = await req.json().catch(() => ({}));
  if (m[2] === "status") {
    if (!["active", "suspended", "pending"].includes(body.status)) return ajson({ error: "bad status" }, 400);
    await DB.prepare("UPDATE drivers SET status=? WHERE id=?").bind(body.status, id).run();
    await audit(platform, { action: "driver_status", actor: auth.sub, driverId: id, to: body.status });
    return ajson({ ok: true });
  }
  if (m[2] === "tier") {
    body.tier = normTier(body.tier); if (!body.tier) return ajson({ error: "bad tier" }, 400);
    const store = makeStore(env, id); const st = await store.getSettings(); const from = tierOf(st);
    await store.putSettings({ ...st, tier: body.tier });
    await audit(platform, { action: "set_tier", actor: auth.sub, driverId: id, from, to: body.tier });
    return ajson({ ok: true });
  }
  if (m[2] === "line") {
    if (!env.SECRETS_KEY) return ajson({ error: "no_key", message: "Worker 還沒設定 SECRETS_KEY" }, 400);
    if (body.liffId && !/^\d+-[A-Za-z0-9]+$/.test(String(body.liffId).trim())) return ajson({ error: "bad_liff", message: "LIFF ID 格式不正確" }, 400);
    if (body.loginChannelId && !/^\d{6,20}$/.test(String(body.loginChannelId).trim())) return ajson({ error: "bad_channel", message: "Channel ID 應為數字" }, 400);
    const hints = await putSecrets(env, id, body);
    await audit(platform, { action: "driver_line_update", actor: auth.sub, driverId: id, fields: SECRET_FIELDS.filter(f => typeof body[f] === "string" && body[f].trim()) });
    return ajson({ ok: true, line: hints }); // 永不回傳明文
  }
  if (m[2] === "profile") {
    const cur = await DB.prepare("SELECT * FROM driver_profile WHERE driver_id=?").bind(id).first() || {};
    const merged = cleanProfile({ contact: cur.contact, phone: cur.phone, city: cur.city, expiresOn: cur.expires_on, billing: cur.billing, note: cur.note, ...body });
    if (merged.error) return ajson({ error: "bad_profile", message: merged.error }, 400);
    await profileStmt(DB, id, merged, now).run();
    await audit(platform, { action: "driver_profile", actor: auth.sub, driverId: id, fields: Object.keys(body).filter(k => PROFILE_KEYS.includes(k)) });
    return ajson({ ok: true });
  }
  // 產生付款連結（給司機續用付費；目前只有模擬付款）
  if (m[2] === "paylink") {
    const prov = payProvider(env);
    if (!prov) return ajson({ error: "no_payment", message: "還沒設定付款方式（測試時 Worker 變數 SIGNUP 設 mock）" }, 400);
    const s = await DB.prepare("SELECT data FROM driver_settings WHERE driver_id=?").bind(id).first();
    const tier = tierOf(s ? JSON.parse(s.data || "{}") : {});
    const want = normTier(body.plan), plan = PLANS[want] ? want : (PLANS[tier] ? tier : "");
    if (!plan) return ajson({ error: "free_plan", message: "Free 免費版不用付款；要收費請先把等級改成付費方案，或指定 plan" }, 400);
    const months = Math.min(12, Math.max(1, Math.floor(Number(body.months)) || 1));
    const pay = { id: "P" + randToken(6), token: randToken(16), driver_id: id, plan, months, amount: PLANS[plan].price * months };
    await DB.prepare("INSERT INTO payments (id,driver_id,plan,months,amount,provider,token,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'pending',?,?)")
      .bind(pay.id, id, plan, months, pay.amount, prov.name, pay.token, now, now).run();
    await audit(platform, { action: "payment_link", actor: auth.sub, driverId: id, paymentId: pay.id, amount: pay.amount, provider: prov.name });
    return ajson({ ok: true, id: pay.id, url: prov.checkoutUrl(pay, url), amount: pay.amount, plan, months, provider: prov.name });
  }
  if (m[2] === "oa-check" || m[2] === "richmenu") {
    const drv = await loadDriver(env, id);
    if (!drv || !drv.creds.messagingToken) return ajson({ error: "no_token", message: "還沒填這位司機的 Messaging API token" }, 400);
    const r = m[2] === "oa-check" ? await oaCheck(env, drv) : await setupRichMenu(env, drv);
    if (m[2] === "richmenu" && r.ok) r.webhook = await setupWebhook(drv, url.origin); // 人數行李、司機特色的自動回覆
    await audit(platform, { action: m[2] === "oa-check" ? "driver_oa_check" : "driver_richmenu", actor: auth.sub, driverId: id, ok: !!r.ok });
    return ajson(r, r.ok ? 200 : 400);
  }
  if (m[2] === "accounts") {
    const uid = String(body.lineUserId || "").trim();
    if (!/^U[0-9a-f]{32}$/.test(uid)) return ajson({ error: "bad_user", message: "LINE userId 格式不正確（U 開頭 33 碼）" }, 400);
    if (body.remove) await DB.prepare("DELETE FROM driver_accounts WHERE line_user_id=? AND driver_id=?").bind(uid, id).run();
    else await DB.prepare("INSERT OR REPLACE INTO driver_accounts (line_user_id,driver_id,created_at) VALUES (?,?,?)").bind(uid, id, now).run();
    await audit(platform, { action: body.remove ? "driver_account_remove" : "driver_account_add", actor: auth.sub, driverId: id, target: uid });
    return ajson({ ok: true });
  }
}

// ---------- 司機後台 API（司機看自己的；管理者帶 ?driver= 查看，會留紀錄） ----------
async function handleDriverAdmin(req, env, url, auth, platform) {
  let driverId = auth.driverId;
  if (auth.role === "admin") {
    driverId = url.searchParams.get("driver") || "";
    if (!driverId) return ajson({ error: "pick_driver", message: "請先選擇司機" }, 400);
  }
  const drv = await loadDriver(env, driverId);
  if (!drv) return ajson({ error: "not found", message: "找不到這位司機，或目前資料模式不支援" }, 404);
  const store = drv.store;
  const asAdmin = auth.role === "admin";
  const logAdmin = (action, extra = {}) => asAdmin ? audit(platform, { action, actor: auth.sub, driverId, ...extra }) : null;
  const p = url.pathname;
  const cm = p.match(/^\/admin\/customers\/([\w-]+)$/);
  if (req.method === "POST" && cm) {
    const body = await req.json().catch(() => ({}));
    const cur = await store.getMeta(cm[1]);
    if (body.callName !== undefined) cur.callName = String(body.callName||"").slice(0,50);
    if (body.note !== undefined) cur.note = String(body.note||"").slice(0,500);
    if (body.blacklisted !== undefined) cur.blacklisted = !!body.blacklisted;
    if (body.noShowDelta) cur.noShow = Math.max(0, (cur.noShow||0) + (Number(body.noShowDelta)||0));
    if (body.frozenDays !== undefined) { const fd = Number(body.frozenDays)||0; cur.frozenUntil = fd > 0 ? new Date(Date.now() + Math.min(fd,365)*86400000).toISOString() : ""; }
    if (body.resetCancelStreak) cur.cancelStreak = 0;
    await store.putMeta(cm[1], cur);
    await logAdmin("admin_edit_customer", { target: cm[1] });
    return ajson({ ok: true });
  }
  const am = p.match(/^\/admin\/bookings\/([\w-]+)\/status$/);
  if (req.method === "POST" && am) {
    const body = await req.json().catch(() => ({}));
    if (!["pending","confirmed","completed","cancelled","noshow"].includes(body.status)) return ajson({ error: "bad status" }, 400);
    const rec = await store.getBooking(am[1]);
    if (!rec) return ajson({ error: "not found" }, 404);
    const prevStatus = rec.status; rec.status = body.status;
    if (body.status === "noshow" && prevStatus !== "noshow") {
      const cur = await store.getMeta(rec.userId); cur.noShow = (cur.noShow||0) + 1;
      await store.putMeta(rec.userId, cur);
    }
    await store.updateBooking(rec);
    if (body.status === "confirmed") await pushConfirm(drv, rec);
    if (body.status === "cancelled" && prevStatus !== "cancelled") await pushCancel(drv, rec, "您好，很抱歉，這筆預約因時間無法配合已取消 🙏");
    await logAdmin("admin_set_booking_status", { target: rec.id, to: body.status });
    return ajson({ ok: true });
  }
  const settings = drv.rawSettings;
  if (req.method === "POST" && p === "/admin/tier") {
    if (!asAdmin) return ajson({ error: "forbidden" }, 403);
    const body = await req.json().catch(() => ({}));
    body.tier = normTier(body.tier); if (!body.tier) return ajson({ error: "bad tier" }, 400);
    const before = tierOf(settings);
    await store.putSettings({ ...settings, tier: body.tier });
    await audit(platform, { action: "set_tier", actor: auth.sub, driverId, from: before, to: body.tier });
    return ajson({ ok: true });
  }
  if (req.method === "POST" && p === "/admin/settings") {
    const body = await req.json().catch(() => ({}));
    const tier = tierOf(settings);
    if (body.reset) { // 重製只清車與時段設定；等級和營業範圍（牌照縣市、站點）保留
      const keep = { tier }; for (const f of ["plateCity", "hsrStations", "airports", "noPickup", "driverType", "fleet", "phone1", "phone2", "driverNo", "callStep", "maxPassengers", "luggage", "luggageNote", "noSmoke", "noDrug", "noAlcohol", "noBetel", "disinfect", "payments", "featureNote", "cancelLimit", "freezeDays", "cancelCutoffMin"]) if (settings[f] !== undefined) keep[f] = settings[f];
      await store.putSettings(keep); await logAdmin("admin_reset_settings"); return ajson({ ok: true, reset: true }); }
    const clean = (v, n = 50) => String(v == null ? "" : v).slice(0, n);
    const num=(v,d,lo,hi)=>{if(v===""||v==null)return d;const n=Number(v);return isFinite(n)?Math.min(hi,Math.max(lo,n)):d;};
    const next = { ...settings };
    for (const f of ["brand","fleet","phone1","phone2","driverNo","plate","carModel","carColor","headline"]) if (f in body) next[f] = clean(body[f]);
    const RANGE = { speed:[10,80], buffer:[0,60], travelSpeed:[10,80], travelBuffer:[0,60], travelDefault:[0,120], airportMin:[10,240], hsrMin:[10,240], longMin:[10,480], days:[1,30] };
    for (const [f,[lo,hi]] of Object.entries(RANGE)) if (f in body) next[f] = num(body[f], DEFAULTS[f], lo, hi);
    for (const f of ["start","end"]) if (f in body) next[f] = /^([01]\d|2[0-3]):[0-5]\d$/.test(body[f]) ? body[f] : DEFAULTS[f];
    // 人數行李、司機特色
    if ("maxPassengers" in body || "luggageText" in body) {
      const max = "maxPassengers" in body ? Math.floor(Number(body.maxPassengers)) : luggageOf(next).max;
      if (!(max >= 1 && max <= MAX_PASSENGERS)) return ajson({ error: "bad_input", message: "最多乘客數要在 1 到 " + MAX_PASSENGERS + " 人之間" }, 400);
      const lg = parseLuggage("luggageText" in body ? body.luggageText : luggageText(luggageOf(next).rows), max);
      if (lg.error) return ajson({ error: "bad_luggage", message: lg.error }, 400);
      next.maxPassengers = max; next.luggage = lg.rows; }
    if ("luggageNote" in body) next.luggageNote = clean(body.luggageNote, 300);
    for (const f of Object.keys(FEATURE_FLAGS)) if (f in body) next[f] = body[f] === true;
    for (const [f, n] of [["disinfect", 50], ["payments", 100], ["featureNote", 200]]) if (f in body) next[f] = clean(body[f], n);
    if ("callStep" in body) next.callStep = body.callStep !== false; // 多元進線提醒開關，司機自己可改
    for (const [f, hi, label, zero] of [["cancelLimit", 20, "取消幾次凍結", "不凍結"], ["freezeDays", 365, "凍結幾天", "不凍結"], ["cancelCutoffMin", 1440, "出發前幾分鐘內不能系統取消", "隨時可取消"]]) if (f in body) {
      const v = Number(body[f]); if (!Number.isInteger(v) || v < 0 || v > hi) return ajson({ error: "bad_input", message: label + "要填 0 到 " + hi + " 的整數（0 = " + zero + "）" }, 400); next[f] = v; }
    if ("driverType" in body) { if (!asAdmin) return ajson({ error: "forbidden", message: "司機類型只有管理者能改" }, 403);
      if (body.driverType !== "" && !normType(body.driverType)) return ajson({ error: "bad_input", message: "司機類型只能是小黃或多元" }, 400); next.driverType = normType(body.driverType); }
    // 營業範圍：牌照縣市、高鐵站、機場；「只送機」只有管理者能改
    if ("plateCity" in body) { const c = normCity(body.plateCity); if (!c) return ajson({ error: "bad_city", message: "牌照縣市不正確（離島目前還沒開放）" }, 400); next.plateCity = c; }
    if ("hsrStations" in body) { const v = kindIds(body.hsrStations, "hsr"); if (!v) return ajson({ error: "bad_input", message: "高鐵站不正確" }, 400); next.hsrStations = v; }
    if ("airports" in body) { const v = kindIds(body.airports, "air"); if (!v) return ajson({ error: "bad_input", message: "機場不正確" }, 400); next.airports = v; }
    if ("noPickup" in body) { if (!asAdmin) return ajson({ error: "forbidden", message: "「只送機」只有管理者能改" }, 403);
      const v = kindIds(body.noPickup, "air"); if (!v) return ajson({ error: "bad_input", message: "機場不正確" }, 400); next.noPickup = v; }
    next.tier = tier;
    await store.putSettings(next);
    await logAdmin("admin_edit_settings");
    return ajson({ ok: true });
  }
  if (req.method !== "GET" || p !== "/admin/data") return ajson({ error: "not found" }, 404);
  const [bookings, meta] = await Promise.all([store.listBookings(), store.getAllMeta()]);
  const customers = {};
  for (const b of bookings) {
    const c = customers[b.userId] || (customers[b.userId] = { userId: b.userId, name: b.name, phone: b.phone, count: 0, cancelled: 0, last: "" });
    c.count++; if (b.status === "cancelled") c.cancelled++;
    if (b.phone && !(c.phones=c.phones||[]).includes(b.phone)) c.phones.unshift(b.phone);
    if (b.phone) c.phone = b.phone; if (b.name) c.name = b.name;
    if (b.datetime > c.last) c.last = b.datetime;
  }
  for (const c of Object.values(customers)) { const m = meta[c.userId] || {}; c.callName = m.callName || ""; c.note = m.note || ""; c.blacklisted = !!m.blacklisted; c.noShow = m.noShow || 0; c.cancelStreak = m.cancelStreak || 0; c.frozenUntil = (m.frozenUntil && new Date(m.frozenUntil) > new Date()) ? m.frozenUntil : ""; c.phones=(c.phones||[]).slice(0,2); }
  await logAdmin("admin_view_driver_data");
  // 畫面顯示用的設定：Felix 舊預設值只用來顯示，存檔仍以 D1 為準
  return ajson({ customers: Object.values(customers).sort((a,b)=>b.count-a.count), bookings, settings: { ...drv.settings, cancelLimit: cancelRule(drv.settings).limit, freezeDays: cancelRule(drv.settings).days, cancelCutoffMin: cancelRule(drv.settings).cutoff, tier: tierOf(settings) },
    driver: { id: drv.id, status: drv.status, formUrl: url.origin + "/d/" + drv.id + "/" },
    me: { role: auth.role, name: auth.name || "", canAdmin: !!auth.canAdmin, via: "line" }, dataMode: store.mode, d1Bound: !!env.DB,
    places: { all: PLACES, cities: CITY_PLACES, mine: placeView(driverPlaces(settings)), noPickup: driverPlaces(settings).noPickup } });
}

// ---------- 線上申請（免費試用）與付款 ----------
// Worker 變數 SIGNUP：off（預設，不開放）／mock（開放申請，付款用模擬，不會扣款）。
// 之後接真金流：加 PAYMENT_PROVIDERS 裡的一家（例如綠界信用卡定期定額），設 PAYMENT_PROVIDER。
const PLANS = { Lite: { price: 99 }, Plus: { price: 299 }, Premium: { price: 699 } }; // 付費方案每月價格（暫定，只給後台模擬付款用；收費定案後改這裡）。Free 不用付款
const TRIAL_PLANS = ["Free", "Lite"]; // 申請試用時可選的方案，試用期間都免費
const TRIAL_MONTHS = 3; // 免費試用月數
const signupMode = env => String(env.SIGNUP || "").toLowerCase() === "mock" ? "mock" : "off";
const PAYMENT_PROVIDERS = {
  // 模擬付款：付款頁兩個按鈕「模擬付款成功／失敗」，不會連到任何金流、不會扣款
  mock: { label: "模擬付款（測試，不會扣款）", checkoutUrl: (pay, url) => url.origin + "/pay/" + pay.id + "?t=" + pay.token },
  // ecpay: 綠界信用卡定期定額（還沒寫）。checkoutUrl 改成回傳自動送出的 AioCheckOut 表單頁（PeriodAmount、PeriodType=M、Frequency=1、
  //   ExecTimes、PeriodReturnURL=/pay/notify/ecpay）；/pay/notify/ecpay 驗 CheckMacValue、確認沒處理過、RtnCode=1 才延長，回 "1|OK"。
};
function payProvider(env) {
  const name = String(env.PAYMENT_PROVIDER || (signupMode(env) === "mock" ? "mock" : "")).toLowerCase();
  if (name === "mock" && signupMode(env) !== "mock") return null; // 模擬付款只在 SIGNUP=mock 時能用
  return PAYMENT_PROVIDERS[name] ? { name, ...PAYMENT_PROVIDERS[name] } : null;
}
// 台灣日期 YYYY-MM-DD 加 n 個月（月底自動退到該月最後一天）
function addMonths(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1)); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last)); return t.toISOString().slice(0, 10);
}
// 對外頁面不顯示價格（收費未定案）；申請頁只列試用可選的 Free、Lite
const plansList = () => TRIAL_PLANS.map(id => ({ id, limit: TIER_LIMIT[id] }));
function renderSignup(env) {
  const html = SIGNUP_PAGE.replace("__PLANS__", JSON.stringify(plansList()).replace(/</g, "\\u003c")).replace("__TRIAL__", String(TRIAL_MONTHS));
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff" } });
}
const clip = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
async function signupApply(req, env, url) {
  if (signupMode(env) === "off" || !env.DB) return json({ error: "closed", message: "線上申請還沒開放" }, 404);
  const o = req.headers.get("Origin"); if (o && o !== url.origin) return json({ error: "bad origin" }, 403);
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== "object") return json({ error: "bad_input", message: "資料不完整" }, 400);
  if (b.website) return json({ ok: true, id: "S-" + randToken(4) }); // 機器人欄位：假裝成功，不寫入
  const driverType = normType(String(b.driverType || "")), fleet = clip(b.fleet, 30);
  const plan = String(b.plan || ""), brand = clip(b.brand, 30), contact = clip(b.contact, 30), phone = clip(b.phone, 20), city = clip(b.city, 10), lineId = clip(b.lineId, 30), note = clip(b.note, 200);
  const digits = phone.replace(/\D/g, "");
  if (!TRIAL_PLANS.includes(plan)) return json({ error: "bad_input", message: "請選方案" }, 400);
  if (brand.length < 2) return json({ error: "bad_input", message: "請填品牌名稱" }, 400);
  if (!contact) return json({ error: "bad_input", message: "請填稱呼" }, 400);
  if (!/^[0-9+\-() ]{9,20}$/.test(phone) || digits.length < 9 || digits.length > 10) return json({ error: "bad_input", message: "手機格式不正確" }, 400);
  if (!normCity(city)) return json({ error: "bad_input", message: "請選牌照縣市（離島目前還沒開放）" }, 400);
  if (!driverType) return json({ error: "bad_input", message: "請選司機類型（小黃或多元）" }, 400);
  if (driverType === "multi" && fleet.length < 2) return json({ error: "bad_input", message: "多元司機請填所屬車隊名稱" }, 400);
  if (b.agree !== true) return json({ error: "bad_input", message: "請勾選確認" }, 400);
  // 同一個 IP 一小時最多 5 筆
  const ip = req.headers.get("CF-Connecting-IP") || "";
  const rk = "signup-rl:" + (await sha256hex("signup:" + ip)).slice(0, 24) + ":" + Math.floor(Date.now() / 3600000);
  const cnt = Number(await env.BOOKINGS.get(rk)) || 0;
  if (cnt >= 5) return json({ error: "too_many", message: "送出太多次了，請稍後再試" }, 429);
  await env.BOOKINGS.put(rk, String(cnt + 1), { expirationTtl: 3700 });
  // 同一支手機 24 小時內已有待處理的申請，就沿用那一筆
  const since = new Date(Date.now() - 86400000).toISOString();
  const dup = await env.DB.prepare("SELECT id,driver_id,status FROM signup_applications WHERE phone_digits=? AND status IN ('new','approved') AND created_at>?").bind(digits, since).first();
  if (dup) return json({ ok: true, id: dup.id, trialMonths: TRIAL_MONTHS, driverId: dup.driver_id || "", autoApproved: dup.status === "approved" });
  const id = "S" + twDate(new Date()).replace(/-/g, "").slice(2) + "-" + randToken(3).toUpperCase();
  const now = new Date().toISOString();
  const fl = driverType === "multi" ? fleet : "";
  try {
    await env.DB.prepare(`INSERT INTO signup_applications (id,plan,brand,contact,phone,phone_digits,city,line_id,note,driver_type,fleet,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'new',?,?)`)
      .bind(id, plan, brand, contact, phone, digits, normCity(city), lineId, note, driverType, fl, now, now).run();
  } catch (e) { // 資料表還沒加 driver_type、fleet 欄位（schema_2026-12-28_driver_type.sql 還沒跑）：先寫進備註，申請不中斷
    const tag = "［" + DRIVER_TYPES[driverType] + (fl ? "・" + fl : "") + "］";
    await env.DB.prepare(`INSERT INTO signup_applications (id,plan,brand,contact,phone,phone_digits,city,line_id,note,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'new',?,?)`)
      .bind(id, plan, brand, contact, phone, digits, normCity(city), lineId, (tag + note).slice(0, 240), now, now).run();
  }
  // AI 自動審核與開通（2026-12-30 林老師核准）：欄位驗證已通過者自動建立 pending 司機，
  // 官方帳號設定完成前不啟用；異常（代號衝突等）留待人工審核，不中斷申請。
  let driverId = "";
  try {
    driverId = "d" + digits.slice(-4) + randToken(2).toLowerCase();
    const tier = normTier(plan) || "Lite", free = tier === "Free";
    const prof = { contact, phone, city: normCity(city), billing: free ? "none" : "trial",
      expiresOn: free ? "" : addMonths(twDate(new Date()), TRIAL_MONTHS),
      note: ("AI自動審核開通 " + id + (lineId ? "，LINE ID " + lineId : "") + (note ? "，" + note : "")).slice(0, 200) };
    await env.DB.batch([
      env.DB.prepare("INSERT INTO drivers (id,status,created_at) VALUES (?,'pending',?)").bind(driverId, now),
      env.DB.prepare("INSERT OR REPLACE INTO driver_settings (driver_id,data,updated_at) VALUES (?,?,?)")
        .bind(driverId, JSON.stringify({ tier, brand, driverType, ...(fl ? { fleet: fl } : {}), ...cityDefaults(normCity(city)) }), now),
      profileStmt(env.DB, driverId, prof, now),
      env.DB.prepare("UPDATE signup_applications SET status='approved',driver_id=?,updated_at=? WHERE id=? AND status='new'").bind(driverId, now, id),
    ]);
  } catch (e) { driverId = ""; }
  return json({ ok: true, id, trialMonths: TRIAL_MONTHS, driverId, autoApproved: !!driverId });
}

// 管理者：線上申請清單、從申請建立司機、拒絕
async function handleSignupAdmin(req, env, url, auth, platform) {
  const p = url.pathname;
  if (!p.startsWith("/admin/signups")) return null;
  if (auth.role !== "admin") return ajson({ error: "forbidden" }, 403);
  if (!env.DB) return ajson({ error: "no_d1", message: "需要 D1" }, 400);
  const DB = env.DB, now = new Date().toISOString();
  if (p === "/admin/signups" && req.method === "GET") {
    const { results } = await DB.prepare("SELECT * FROM signup_applications ORDER BY created_at DESC LIMIT 200").all();
    return ajson({ signups: results.map(r => ({ id: r.id, plan: r.plan, brand: r.brand, contact: r.contact, phone: r.phone, city: r.city, lineId: r.line_id, note: r.note,
      driverType: normType(r.driver_type || ""), fleet: r.fleet || "", status: r.status, driverId: r.driver_id, createdAt: r.created_at })),
      open: results.filter(r => r.status === "new").length, mode: signupMode(env), trialMonths: TRIAL_MONTHS, payment: payProvider(env) ? payProvider(env).name : "" });
  }
  const m = p.match(/^\/admin\/signups\/([A-Za-z0-9-]{4,40})\/(create|reject)$/);
  if (!m || req.method !== "POST") return ajson({ error: "not found" }, 404);
  const app = await DB.prepare("SELECT * FROM signup_applications WHERE id=?").bind(m[1]).first();
  if (!app) return ajson({ error: "not found" }, 404);
  if (app.status !== "new") return ajson({ error: "done", message: "這筆申請已經處理過了" }, 409);
  const body = await req.json().catch(() => ({}));
  if (m[2] === "reject") {
    await DB.prepare("UPDATE signup_applications SET status='rejected',updated_at=? WHERE id=?").bind(now, app.id).run();
    await audit(platform, { action: "signup_reject", actor: auth.sub, signupId: app.id });
    return ajson({ ok: true });
  }
  const id = String(body.driverId || "").trim().toLowerCase();
  if (!DRIVER_ID_RE.test(id)) return ajson({ error: "bad_id", message: "司機代號只能用小寫英文、數字、減號，2～32 字" }, 400);
  if (await DB.prepare("SELECT 1 FROM drivers WHERE id=?").bind(id).first()) return ajson({ error: "exists", message: "這個代號已經有人用了" }, 409);
  const tier = normTier(app.plan) || "Lite";
  // Free 免費版沒有到期日、不用繳費；其他方案試用 TRIAL_MONTHS 個月
  const free = tier === "Free";
  const prof = { contact: app.contact, phone: app.phone, city: app.city, billing: free ? "none" : "trial", expiresOn: free ? "" : addMonths(twDate(new Date()), TRIAL_MONTHS),
    note: ("線上申請 " + app.id + (app.line_id ? "，LINE ID " + app.line_id : "") + (app.note ? "，" + app.note : "")).slice(0, 200) };
  await DB.batch([
    DB.prepare("INSERT INTO drivers (id,status,created_at) VALUES (?,'pending',?)").bind(id, now),
    DB.prepare("INSERT OR REPLACE INTO driver_settings (driver_id,data,updated_at) VALUES (?,?,?)").bind(id, JSON.stringify({ tier, brand: app.brand, ...(normType(app.driver_type || "") ? { driverType: normType(app.driver_type) } : {}), ...(app.fleet ? { fleet: app.fleet } : {}), ...cityDefaults(normCity(app.city)) }), now),
    profileStmt(DB, id, prof, now),
    DB.prepare("UPDATE signup_applications SET status='approved',driver_id=?,updated_at=? WHERE id=? AND status='new'").bind(id, now, app.id),
  ]);
  await audit(platform, { action: "signup_create_driver", actor: auth.sub, driverId: id, signupId: app.id, tier });
  return ajson({ ok: true, id, expiresOn: prof.expiresOn });
}

// 付款頁（目前只有模擬付款）
async function handlePay(req, env, url) {
  const p = url.pathname, DB = env.DB;
  if (p.startsWith("/pay/notify/")) return new Response("not configured", { status: 404 }); // 真金流回呼之後接在這裡
  const m = p.match(/^\/pay\/([A-Za-z0-9-]{6,40})(\/mock)?$/);
  if (!m || !DB) return null;
  const pay = await DB.prepare("SELECT * FROM payments WHERE id=?").bind(m[1]).first();
  const token = req.method === "GET" ? (url.searchParams.get("t") || "") : String(((await req.clone().json().catch(() => ({}))) || {}).t || "");
  if (!pay || !token || !(await safeEqual(token, pay.token))) return m[2] ? json({ error: "not found" }, 404) : htmlMsg("找不到這筆付款", "<p>連結可能打錯或已失效。</p>", 404, "");
  const drv = await DB.prepare("SELECT s.data FROM driver_settings s WHERE s.driver_id=?").bind(pay.driver_id).first();
  const brand = drv ? (JSON.parse(drv.data || "{}").brand || pay.driver_id) : pay.driver_id;
  if (req.method === "GET" && !m[2]) {
    const st = { pending: "待付款", paid: "已付款", failed: "付款失敗", cancelled: "已取消" }[pay.status] || pay.status;
    const mock = pay.provider === "mock" && pay.status === "pending" && payProvider(env) && payProvider(env).name === "mock";
    const body = `<p>${escHtml(brand)}　${escHtml(pay.plan)} 方案　${escHtml(pay.months)} 個月</p><p style="font-size:28px;font-weight:800">NT$ ${escHtml(pay.amount)}</p><p>狀態：<b id="st">${escHtml(st)}</b></p>` +
      (mock ? `<p style="background:#fff3e0;padding:10px;border-radius:10px">測試模式：這是模擬付款，不會扣款，也不會連到任何金流。</p>
<p><button onclick="go('paid')" style="padding:14px 20px;font-size:18px;background:#06c755;color:#fff;border:0;border-radius:12px">模擬付款成功</button>
<button onclick="go('failed')" style="padding:14px 20px;font-size:18px;margin-left:8px;border-radius:12px">模擬付款失敗</button></p>
<script>async function go(r){const x=await fetch(location.pathname+"/mock",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({t:new URLSearchParams(location.search).get("t"),result:r})});const j=await x.json().catch(()=>({}));if(x.ok)location.reload();else alert(j.message||"失敗");}</script>` : "");
    return htmlMsg("付款", body, 200, "");
  }
  if (req.method === "POST" && m[2]) {
    const prov = payProvider(env);
    if (!prov || prov.name !== "mock" || pay.provider !== "mock") return json({ error: "not_mock", message: "這筆付款不能用模擬付款" }, 400);
    if (pay.status !== "pending") return json({ error: "done", message: "這筆付款已經處理過了" }, 409);
    const b = await req.json().catch(() => ({}));
    const now = new Date().toISOString();
    if (b.result === "failed") { await DB.prepare("UPDATE payments SET status='failed',updated_at=? WHERE id=? AND status='pending'").bind(now, pay.id).run(); return json({ ok: true, status: "failed" }); }
    if (b.result !== "paid") return json({ error: "bad_input" }, 400);
    const r = await DB.prepare("UPDATE payments SET status='paid',provider_ref=?,paid_at=?,updated_at=? WHERE id=? AND status='pending'").bind("MOCK-" + randToken(4), now, now, pay.id).run();
    if (!r.meta || !r.meta.changes) return json({ error: "done", message: "這筆付款已經處理過了" }, 409);
    await markPaid(env, pay, now);
    return json({ ok: true, status: "paid" });
  }
  return json({ error: "not found" }, 404);
}
// 付款成功：到期日從「今天」和「原到期日」較晚的那天往後延 months 個月，繳費狀態改已繳，等級改成付款的方案
async function markPaid(env, pay, now) {
  const DB = env.DB, today = twDate(new Date());
  const cur = await DB.prepare("SELECT * FROM driver_profile WHERE driver_id=?").bind(pay.driver_id).first() || {};
  const base = cur.expires_on && cur.expires_on > today ? cur.expires_on : today;
  const prof = { contact: cur.contact || "", phone: cur.phone || "", city: cur.city || "", note: cur.note || "", billing: "paid", expiresOn: addMonths(base, Number(pay.months) || 1) };
  const s = await DB.prepare("SELECT data FROM driver_settings WHERE driver_id=?").bind(pay.driver_id).first();
  const st = s ? JSON.parse(s.data || "{}") : {}; const pt = normTier(pay.plan); if (PLANS[pt]) st.tier = pt;
  await DB.batch([profileStmt(DB, pay.driver_id, prof, now), DB.prepare("INSERT OR REPLACE INTO driver_settings (driver_id,data,updated_at) VALUES (?,?,?)").bind(pay.driver_id, JSON.stringify(st), now)]);
  await audit(makeStore(env, DRIVER_ID), { action: "payment_paid", actor: "payment:" + pay.provider, driverId: pay.driver_id, paymentId: pay.id, amount: pay.amount, months: pay.months });
}

// ---------- 官網（根路徑） ----------
// 舊網址 *.workers.dev 根路徑是 Felix 原本 LIFF 的入口，照舊導向 /d/felix/；Worker 變數 SITE="off" 可整個關掉官網（回到舊行為）
const LIFF_ROOT_KEYS = ["liff.state", "liff.referrer", "liffClientId", "liffRedirectUri", "type", "code", "state"];
const siteHost = (env, url) => String(env.SITE || "").toLowerCase() !== "off" && !url.hostname.endsWith(".workers.dev");
const siteOn = (env, url) => siteHost(env, url) && !LIFF_ROOT_KEYS.some(k => url.searchParams.has(k));
function contactUrl(env) {
  const c = String(env.SITE_CONTACT_URL || "").trim();
  try { const u = new URL(c); return u.protocol === "https:" && !u.username && !u.password ? u.href : ""; } catch (e) { return ""; }
}
function renderSite(env, url, head) {
  const c = contactUrl(env);
  let html = SITE_PAGE.split("__ORIGIN__").join(escHtml(url.origin)).split("__CONTACT_URL__").join(escHtml(c || "#join"));
  if (!c) html = html.replace("</style>", ".need-contact{display:none!important}</style>");
  if (signupMode(env) === "off" || !env.DB) html = html.replace("</style>", ".need-signup{display:none!important}</style>");
  return new Response(head ? null : html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public,max-age=300", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" } });
}

// 共用 LIFF 第一次開啟時帶 liff.state（例如 /wang?tab=mine），轉到 /d/wang/?tab=mine；網址的 # 片段瀏覽器會自動帶著
function sharedEntry(url) {
  const st = url.searchParams.get("liff.state") || "";
  const [path, query] = st.split("?");
  const id = (path || "").replace(/^\/+|\/+$/g, "").split("/")[0];
  if (!DRIVER_ID_RE.test(id)) return htmlMsg("預約接送", "<p>請從司機官方帳號的選單打開預約頁。</p>", 404, "");
  const q = new URLSearchParams(query || "");
  for (const [k, v] of url.searchParams) if (k !== "liff.state" && !q.has(k)) q.set(k, v);
  const qs = q.toString();
  return new Response(null, { status: 302, headers: { Location: "/d/" + id + "/" + (qs ? "?" + qs : ""), "Cache-Control": "no-store" } });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    const p = url.pathname;
    // 根路徑：自訂網域（driver.mirai.tw）顯示官網；舊 workers.dev 網址與 LIFF 帶參數開啟時照舊導向 Felix 表單
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/" || p === "/index.html")) {
      if (siteOn(env, url)) return renderSite(env, url, req.method === "HEAD");
      return new Response(null, { status: 302, headers: { Location: "/d/" + DRIVER_ID + "/" + url.search, "Cache-Control": "no-store" } });
    }
    if (req.method === "GET" && p === "/site/icon.png") return new Response(Uint8Array.from(atob(ICON_B64),c=>c.charCodeAt(0)),{headers:{"Content-Type":"image/jpeg","Cache-Control":"public,max-age=86400"}});
    if (req.method === "GET" && p === "/robots.txt") return new Response("User-agent: *\nAllow: /$\nDisallow: /admin\nDisallow: /d/\nDisallow: /bookings\nDisallow: /pay/\nDisallow: /signup\n" + (siteHost(env, url) ? "Sitemap: " + url.origin + "/sitemap.xml\n" : ""), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public,max-age=3600" } });
    if (req.method === "GET" && p === "/sitemap.xml" && siteHost(env, url)) return new Response('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>' + url.origin + '/</loc></url></urlset>\n', { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public,max-age=3600" } });
    // ---- 線上申請（免費試用）與付款 ----
    if (req.method === "GET" && (p === "/signup" || p === "/signup/")) return signupMode(env) === "off" || !siteHost(env, url) ? htmlMsg("線上申請還沒開放", '<p>請回到 <a href="/">首頁</a> 看開通方式。</p>', 404, "") : renderSignup(env);
    if (req.method === "POST" && p === "/signup/apply") return signupApply(req, env, url);
    if (p.startsWith("/pay/")) { const r = await handlePay(req, env, url); if (r) return r; }
    if (req.method === "POST" && /^\/line\/webhook\/[a-z0-9][a-z0-9-]{1,31}$/.test(p)) return handleWebhook(req, env, p.split("/")[3]);
    if (req.method === "GET" && adminPath(env) && p === adminPath(env)) return handleLogin(req, env, url, makeStore(env, DRIVER_ID));
    if (req.method === "GET" && p === "/admin")
      return new Response(ADMIN_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" } });
    if (p === "/admin/manifest.json") return new Response(JSON.stringify({name:"計程車熟客預約系統",short_name:"熟客預約",start_url:"/admin",scope:"/admin",display:"standalone",background_color:"#fdf8ee",theme_color:"#8a6d3b",icons:[{src:"/admin/icon.png",sizes:"512x512",type:"image/jpeg",purpose:"any maskable"}]}),{headers:{"Content-Type":"application/manifest+json"}});
    if (p === "/admin/icon.png") return new Response(Uint8Array.from(atob(ICON_B64),c=>c.charCodeAt(0)),{headers:{"Content-Type":"image/jpeg","Cache-Control":"public,max-age=86400"}});
    if (p === "/admin/sw.js") return new Response("self.addEventListener('fetch',e=>{})",{headers:{"Content-Type":"text/javascript"}});
    const platform = makeStore(env, DRIVER_ID); // 平台層（登入、操作紀錄、帳號對應）

    if (p.startsWith("/admin")) {
      if (req.method === "POST") { const o = req.headers.get("Origin"); if (o && o !== url.origin) return ajson({ error: "bad origin" }, 403); }
      const lr = await handleLogin(req, env, url, platform);
      if (lr) return lr;
      const auth = await getAuth(req, env);
      if (!auth) return ajson({ error: "unauthorized" }, 401);
      // ---- D1 搬遷（管理者，只搬 felix 的舊 KV 資料） ----
      if (p === "/admin/migrate" || p === "/admin/migrate/verify") {
        if (auth.role !== "admin") return ajson({ error: "forbidden" }, 403);
        if (!env.DB) return ajson({ error: "no_d1", message: "Worker 還沒綁定 D1（binding 名稱 DB）" }, 400);
        if (p === "/admin/migrate" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          const cursor = Math.max(0, Math.floor(Number(body.cursor) || 0));
          const r = await migrateStep(env, cursor);
          if (cursor === 0 || r.done) await audit(platform, { action: r.done ? "migrate_done" : "migrate_start", actor: auth.sub, driverId: DRIVER_ID, total: r.total });
          return ajson(r);
        }
        if (p === "/admin/migrate/verify" && req.method === "GET") return ajson({ mode: platform.mode, ...(await verifyMigration(env)) });
        return ajson({ error: "not found" }, 404);
      }
      const sr = await handleSignupAdmin(req, env, url, auth, platform);
      if (sr) return sr;
      const pr = await handlePlatformAdmin(req, env, url, auth, platform);
      if (pr) return pr;
      return handleDriverAdmin(req, env, url, auth, platform);
    }

    // ---- 平台共用 LIFF 的入口：LIFF 網址填 https://<worker>/d，liff.line.me/<LIFF>/<司機代號> 會先開到 /d?liff.state=/<司機代號> ----
    if (req.method === "GET" && (p === "/d" || p === "/d/")) return sharedEntry(url);
    // ---- 客人：/d/<driverId>/…；舊的 /bookings… 視為 felix ----
    let driverId = DRIVER_ID, sub = p;
    const dm = p.replace(/\/{2,}/g, "/").match(/^\/d\/([^/]+)(\/.*)?$/);
    if (dm) { driverId = dm[1]; sub = dm[2] || ""; }
    else if (!p.startsWith("/bookings")) return json({ error: "not found" }, 404);
    if (dm && req.method === "GET" && (sub === "" || p !== p.replace(/\/{2,}/g, "/"))) return new Response(null, { status: 301, headers: { Location: "/d/" + driverId + (sub || "/") + url.search } });
    const drv = await loadDriver(env, driverId);
    if (!drv) return dm && req.method === "GET" && sub === "/" ? htmlMsg("找不到這個預約頁", "<p>網址可能打錯了，請向司機確認。</p>", 404, "") : json({ error: "not found" }, 404);
    if (req.method === "GET" && sub === "/") {
      if (drv.status !== "active") return htmlMsg(drv.settings.brand || "預約接送", "<p>目前暫停接受線上預約，請直接留言聯絡司機 🙏</p>", 200, "");
      return renderForm(drv);
    }
    return handleCustomer(req, env, ctx, drv, sub);
  },
};
