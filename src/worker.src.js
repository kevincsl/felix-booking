// Felix booking API — Cloudflare Worker + KV (BOOKINGS) + D1 (DB)
// 原始檔：src/worker.src.js。請用 tools/build.py 產生根目錄的 worker.js，不要手改 worker.js。
// Verifies LINE ID token (LINE Login channel 2013437791) on every customer request.
const PAGE_B64="@@PAGE_B64@@";
const PAGE=new TextDecoder().decode(Uint8Array.from(atob(PAGE_B64),c=>c.charCodeAt(0)));
const ADMIN_PAGE_B64="@@ADMIN_B64@@";
const ADMIN_PAGE=new TextDecoder().decode(Uint8Array.from(atob(ADMIN_PAGE_B64),c=>c.charCodeAt(0)));
const ICON_B64="@@ICON_B64@@";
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
const TIER_LIMIT = { Lite: 99, Plus: 299, Pro: 1000 };
const tierOf = s => (s && TIER_LIMIT[s.tier]) ? s.tier : "Lite"; // 缺值一律 Lite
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

async function verify(req) {
  const auth = req.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const r = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: token, client_id: CLIENT_ID }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return j.sub ? { userId: j.sub, name: j.name || "" } : null;
}

// ---------- 後台登入（LINE Login＋session cookie；多司機版沿用） ----------
// 需要的設定（wrangler secret）：
//   ADMIN_LOGIN_CHANNEL_ID、ADMIN_LOGIN_CHANNEL_SECRET：平台自己的 LINE Login 頻道（後台專用）
//   ADMIN_LINE_USER_IDS：管理者的 LINE userId（該頻道 Provider 下），逗號分隔；D1 模式下 admins 表也算
//   司機帳號：KV "driver-accounts" 或 D1 driver_accounts 表（依 DATA_MODE），單人版 driverId 一律 felix
//   ADMIN_KEY：舊的管理密碼，過渡期保留；設 ADMIN_KEY_LOGIN=off 即停用
// Session 存在 KV（有到期時間），不搬 D1。
const SESSION_TTL = 12 * 3600;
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
const keyLoginOn = env => !!env.ADMIN_KEY && env.ADMIN_KEY_LOGIN !== "off";
async function roleFor(env, store, sub) {
  const admins = String(env.ADMIN_LINE_USER_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (admins.includes(sub) || await store.isAdmin(sub)) return { role: "admin", driverId: DRIVER_ID };
  const d = await store.driverOf(sub);
  return d ? { role: "driver", driverId: d } : null;
}
async function getAuth(req, env) {
  const t = getCookie(req, "fs");
  if (t) {
    const raw = await env.BOOKINGS.get("session:" + await sha256hex(t));
    if (raw) { const s = JSON.parse(raw); if (s.exp > Date.now()) return s; }
  }
  // 過渡期：舊管理密碼視為「司機」角色（不能改等級）
  if (keyLoginOn(env)) {
    const k = req.headers.get("x-admin-key") || "";
    if (k && await safeEqual(k, env.ADMIN_KEY)) return { role: "driver", driverId: DRIVER_ID, via: "key", name: "管理密碼" };
  }
  return null;
}
const audit = (store, entry) => store.audit({ at: new Date().toISOString(), ...entry }).catch(() => {});
const htmlMsg = (title, body, s = 200) => new Response(
  `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:sans-serif;padding:24px;line-height:1.7"><h2>${title}</h2>${body}<p><a href="/admin">回後台</a></p></body></html>`,
  { status: s, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
const escHtml = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function handleLogin(req, env, url, store) {
  if (url.pathname === "/admin/whoami") {
    const a = await getAuth(req, env);
    return ajson({ loggedIn: !!a, role: a ? a.role : "", name: a ? a.name : "", driverId: a ? a.driverId : "", via: a ? (a.via || "line") : "", lineLogin: lineLoginOn(env), keyLogin: keyLoginOn(env) });
  }
  if (url.pathname === "/admin/login" && req.method === "GET") {
    if (!lineLoginOn(env)) return htmlMsg("LINE 登入尚未設定", "<p>請先設定後台專用的 LINE Login 頻道。</p>", 404);
    const state = randToken(16), nonce = randToken(16);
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
    const r = await roleFor(env, store, vj.sub);
    if (!r) {
      await audit(store, { action: "login_denied", actor: vj.sub });
      return htmlMsg("此 LINE 帳號沒有後台權限", `<p>請把下面這串代碼交給管理者開通：</p><p><code style="font-size:18px">${escHtml(vj.sub)}</code></p>`, 403);
    }
    const token = randToken(32);
    const sess = { sub: vj.sub, name: String(vj.name || "").slice(0, 50), role: r.role, driverId: r.driverId, exp: Date.now() + SESSION_TTL * 1000 };
    await env.BOOKINGS.put("session:" + await sha256hex(token), JSON.stringify(sess), { expirationTtl: SESSION_TTL });
    await audit(store, { action: "login", actor: vj.sub, role: r.role, driverId: r.driverId });
    const h = new Headers({ Location: "/admin", "Cache-Control": "no-store" });
    h.append("Set-Cookie", setCookie("fs", token, SESSION_TTL));
    h.append("Set-Cookie", setCookie("fl", "", 0, "Lax"));
    return new Response(null, { status: 302, headers: h });
  }
  if (url.pathname === "/admin/logout" && req.method === "POST") {
    const t = getCookie(req, "fs");
    if (t) await env.BOOKINGS.delete("session:" + await sha256hex(t));
    return ajson({ ok: true }, 200, { "Set-Cookie": setCookie("fs", "", 0) });
  }
  return null;
}

async function pushConfirm(env, rec, st) {
  if (!env.LINE_TOKEN) return;
  const plate = st.plate || "TEH-5858"; const brand = st.brand || "Felix Taxi";
  const flex = { type: "flex", altText: brand + " 已確認接單 " + rec.datetime + " " + rec.type,
    contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "md", contents: [
      { type: "text", text: "✅ " + brand + " 已確認接單 🚕✨", weight: "bold", size: "lg", wrap: true },
      { type: "text", text: rec.type + (rec.dir ? "・" + rec.dir : "") + "\n日期時間：" + rec.datetime + "\n" + (rec.addressLabel || "地址") + "：" + rec.address + (rec.dest ? "\n目的地：" + rec.dest : "") + (rec.people ? "\n人數：" + rec.people + " 人　行李：" + rec.bags + " 件" : ""), wrap: true },
      { type: "box", layout: "vertical", backgroundColor: "#E8F5E9", cornerRadius: "12px", paddingAll: "12px", contents: [
        { type: "text", text: "車牌 " + plate, align: "center", color: "#2E7D32", weight: "bold", size: "xl" },
        { type: "text", text: "白色 Corolla Cross 油電車", align: "center", color: "#555555", size: "sm" },
      ]},
      { type: "text", text: "💛 暖心提醒", weight: "bold" },
      { type: "text", text: "本預約符合汽車運輸業管理規則第 91 條，以預約方式載客，享有乘客險與第三責任險保障 🛡️\n如需取消，請於出發前 30 分鐘以上於系統取消；30 分鐘內請直接致電司機人工取消；若未取消直接 No-Show，將取消您的預約資格。\n謝謝您的信任預約！🙏", wrap: true },
    ]}}};
  await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.LINE_TOKEN },
    body: JSON.stringify({ to: rec.userId, messages: [flex] }),
  }).catch(() => {});
}
async function pushText(env, userId, text) {
  if (!env.LINE_TOKEN) return;
  await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.LINE_TOKEN },
    body: JSON.stringify({ to: userId, messages: [{ type: "text", text }] }),
  }).catch(() => {});
}

function distKm(a,b){if(!a||!b)return null;const[x1,y1]=a.split(",").map(Number),[x2,y2]=b.split(",").map(Number);
if(![x1,y1,x2,y2].every(isFinite))return null;
const R=6371,dLa=(x2-x1)*Math.PI/180,dLo=(y2-y1)*Math.PI/180;
const h=Math.sin(dLa/2)**2+Math.cos(x1*Math.PI/180)*Math.cos(x2*Math.PI/180)*Math.sin(dLo/2)**2;
return 2*R*Math.asin(Math.sqrt(h));}
const PLACE={"機場接送":"24.25383,120.59968","高鐵接送":"24.112129,120.616321"};
function endPin(b){if(b.type==="長程接送")return b.pinDest||b.pin;
const going=b.dir==="送機"||b.dir==="送站";return going?PLACE[b.type]:b.pin;}
function startPin(b){if(b.type==="長程接送")return b.pin;
const going=b.dir==="送機"||b.dir==="送站";return going?b.pin:PLACE[b.type];}
// 預設值（唯讀）。實際計算一律傳入每個請求自己的 cfg
const DEFAULTS=Object.freeze({speed:35,buffer:15,travelSpeed:30,travelBuffer:10,travelDefault:30,airportMin:60,hsrMin:40,longMin:90,days:7,start:"05:30",end:"21:00"});
function tripMin(b,cfg){const d=distKm(startPin(b),endPin(b));
return d==null?(b.type==="機場接送"?cfg.airportMin:b.type==="高鐵接送"?cfg.hsrMin:cfg.longMin):Math.ceil(d/cfg.speed*60)+cfg.buffer;}
function conflictBetween(a,b,cfg){ // a before b
const gap=(new Date(b.datetime.replace(" ","T"))-new Date(a.datetime.replace(" ","T")))/60000;
const d=distKm(endPin(a),startPin(b));
const travel=d==null?cfg.travelDefault:Math.ceil(d/cfg.travelSpeed*60)+cfg.travelBuffer;
return gap<tripMin(a,cfg)+travel;}
export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html"))
      return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    if (req.method === "GET" && url.pathname === "/admin")
      return new Response(ADMIN_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" } });
    if (url.pathname === "/admin/manifest.json") return new Response(JSON.stringify({name:"計程車熟客預約系統",short_name:"熟客預約",start_url:"/admin",scope:"/admin",display:"standalone",background_color:"#fdf8ee",theme_color:"#8a6d3b",icons:[{src:"/admin/icon.png",sizes:"512x512",type:"image/png",purpose:"any maskable"}]}),{headers:{"Content-Type":"application/manifest+json"}});
    if (url.pathname === "/admin/icon.png") return new Response(Uint8Array.from(atob(ICON_B64),c=>c.charCodeAt(0)),{headers:{"Content-Type":"image/png","Cache-Control":"public,max-age=86400"}});
    if (url.pathname === "/admin/sw.js") return new Response("self.addEventListener('fetch',e=>{})",{headers:{"Content-Type":"text/javascript"}});
    const store = makeStore(env);
    if (url.pathname.startsWith("/admin")) {
      // 寫入類請求只接受同網域（擋跨站送出）
      if (req.method === "POST") { const o = req.headers.get("Origin"); if (o && o !== url.origin) return ajson({ error: "bad origin" }, 403); }
      const lr = await handleLogin(req, env, url, store);
      if (lr) return lr;
      const auth = await getAuth(req, env);
      if (!auth) return ajson({ error: "unauthorized" }, 401);
      // 單人版只有 felix 一位司機；多司機版改為依 auth.driverId 篩資料
      if (auth.driverId !== DRIVER_ID) return ajson({ error: "forbidden" }, 403);
      // ---- D1 搬遷（管理者） ----
      if (url.pathname === "/admin/migrate" || url.pathname === "/admin/migrate/verify") {
        if (auth.role !== "admin") return ajson({ error: "forbidden" }, 403);
        if (!env.DB) return ajson({ error: "no_d1", message: "Worker 還沒綁定 D1（binding 名稱 DB）" }, 400);
        if (url.pathname === "/admin/migrate" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          const cursor = Math.max(0, Math.floor(Number(body.cursor) || 0));
          const r = await migrateStep(env, cursor);
          if (cursor === 0 || r.done) await audit(store, { action: r.done ? "migrate_done" : "migrate_start", actor: auth.sub, driverId: DRIVER_ID, total: r.total });
          return ajson(r);
        }
        if (url.pathname === "/admin/migrate/verify" && req.method === "GET") return ajson({ mode: store.mode, ...(await verifyMigration(env)) });
        return ajson({ error: "not found" }, 404);
      }
      const cm = url.pathname.match(/^\/admin\/customers\/([\w-]+)$/);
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
        return ajson({ ok: true });
      }
      const am = url.pathname.match(/^\/admin\/bookings\/([\w-]+)\/status$/);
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
        if (body.status === "confirmed") await pushConfirm(env, rec, await store.getSettings());
        if (body.status === "cancelled") await pushText(env, rec.userId, "您好，很抱歉，這筆預約（" + rec.datetime + " " + rec.type + "）因時間無法配合已取消 🙏 有其他時間需求歡迎再預約。");
        return ajson({ ok: true });
      }
      const settings = await store.getSettings();
      // 等級只有管理者（LINE 登入且列為管理者）能改
      if (req.method === "POST" && url.pathname === "/admin/tier") {
        if (auth.role !== "admin") return ajson({ error: "forbidden" }, 403);
        const body = await req.json().catch(() => ({}));
        if (!TIER_LIMIT[body.tier]) return ajson({ error: "bad tier" }, 400);
        const before = tierOf(settings);
        await store.putSettings({ ...settings, tier: body.tier });
        await audit(store, { action: "set_tier", actor: auth.sub, driverId: auth.driverId, from: before, to: body.tier });
        return ajson({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/admin/settings") {
        const body = await req.json().catch(() => ({}));
        const tier = tierOf(settings);
        // 重製：清掉司機設定，但保留管理者設定的等級
        if (body.reset) { await store.putSettings({ tier }); return ajson({ ok: true, reset: true }); }
        const clean = v => String(v == null ? "" : v).slice(0, 50);
        const num=(v,d,lo,hi)=>{if(v===""||v==null)return d;const n=Number(v);return isFinite(n)?Math.min(hi,Math.max(lo,n)):d;};
        const next = { ...settings };
        for (const f of ["brand","fleet","phone1","phone2","driverNo","plate"]) if (f in body) next[f] = clean(body[f]);
        const RANGE = { speed:[10,80], buffer:[0,60], travelSpeed:[10,80], travelBuffer:[0,60], travelDefault:[0,120], airportMin:[10,240], hsrMin:[10,240], longMin:[10,480], days:[1,30] };
        for (const [f,[lo,hi]] of Object.entries(RANGE)) if (f in body) next[f] = num(body[f], DEFAULTS[f], lo, hi);
        for (const f of ["start","end"]) if (f in body) next[f] = /^([01]\d|2[0-3]):[0-5]\d$/.test(body[f]) ? body[f] : DEFAULTS[f];
        next.tier = tier; // 司機送來的 tier 一律忽略
        await store.putSettings(next);
        return ajson({ ok: true });
      }
      if (req.method !== "GET") return ajson({ error: "not found" }, 404);
      // 列表：只有這裡需要讀全部訂單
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
      return ajson({ customers: Object.values(customers).sort((a,b)=>b.count-a.count), bookings, settings: { ...settings, tier: tierOf(settings) }, me: { role: auth.role, name: auth.name || "", via: auth.via || "line" }, dataMode: store.mode, d1Bound: !!env.DB });
    }
    const user = await verify(req);
    if (!user) return json({ error: "unauthorized" }, 401);

    if (req.method === "POST" && url.pathname === "/bookings") {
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
      const cm = await store.getMeta(user.userId);
      if (cm.blacklisted)
        return json({ error: "blocked", message: "很抱歉，目前無法接受您的預約 🙏 如有疑問歡迎留言詢問。" }, 403);
      if (cm.frozenUntil && new Date(cm.frozenUntil) > new Date())
        return json({ error: "frozen", message: "很抱歉，因取消次數較多，您的預約功能暫時凍結至 " + cm.frozenUntil.slice(0,10) + " 🙏 之後歡迎再預約。" }, 403);
      const cfg = { ...DEFAULTS, ...(await store.getSettings()) };
      const dt = new Date(datetime.replace(" ", "T") + ":00+08:00");
      const hm = datetime.slice(11, 16);
      if (isNaN(dt) || dt.getTime() < Date.now() - 600000 || dt.getTime() > Date.now() + cfg.days * 86400000 + 86400000 || hm < cfg.start || hm > cfg.end)
        return json({ error: "out_of_range", message: "預約只開放 " + cfg.days + " 天內、每天 " + cfg.start + "–" + cfg.end + " 的時段 🙏 請改選時間。" }, 400);
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const rec = { id, userId: user.userId, name: user.name, status: "pending", createdAt: new Date().toISOString(),
        type, dir, datetime, address, addressLabel, dest: str(b.dest, 200), pin, pinDest,
        people: Math.min(4, Math.max(0, Math.floor(Number(b.people)) || 0)), bags: Math.min(4, Math.max(0, Math.floor(Number(b.bags)) || 0)),
        phone };
      const ctxData = await store.bookingContext(user.userId, datetime);
      for (const o of ctxData.active) {
        const clash = o.datetime <= rec.datetime ? conflictBetween(o, rec, cfg) : conflictBetween(rec, o, cfg);
        if (clash) return json({ error: "conflict", message: "很抱歉，該時段與既有預約衝突，Felix 來不及接送 🙏 請改選其他時間，或直接留言詢問。" }, 409);
      }
      const LIMIT = TIER_LIMIT[tierOf(cfg)];
      const limitMsg = () => json({ error: "customer_limit", message: "熟客名額已滿，請直接留言聯絡司機 🙏" }, 403);
      if (!ctxData.known && ctxData.customerCount >= LIMIT) return limitMsg();
      const added = await store.addBooking(rec, LIMIT);
      if (!added.ok) return limitMsg();
      const pushLater = (async()=>{ await new Promise(r=>setTimeout(r,3000));
        await pushText(env, user.userId, "您好，已收到您的預約資訊 🚕✨\nFelix 會盡快確認，確認後會再通知您，謝謝您！🙏"); })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(pushLater);
      return json({ ok: true, id });
    }

    if (req.method === "GET" && url.pathname === "/bookings") {
      return json({ bookings: await store.listUserBookings(user.userId) });
    }

    const m = url.pathname.match(/^\/bookings\/([\w-]+)\/cancel$/);
    if (req.method === "POST" && m) {
      const rec = await store.getBooking(m[1]);
      if (!rec) return json({ error: "not found" }, 404);
      if (rec.userId !== user.userId) return json({ error: "forbidden" }, 403);
      const tripAt = new Date(rec.datetime.replace(" ", "T") + ":00+08:00").getTime();
      if (rec.status !== "cancelled" && tripAt - Date.now() < 30*60000)
        return json({ error: "too_late", message: "距離預約時間不到 30 分鐘，系統無法取消 🙏 請直接致電司機（LINE 通話）人工取消；未致電直接爽約，將凍結您的預約權利。" }, 403);
      const wasCancelled = rec.status === "cancelled";
      rec.status = "cancelled";
      rec.cancelledAt = new Date().toISOString();
      await store.updateBooking(rec);
      if (!wasCancelled) {
        const cur = await store.getMeta(user.userId);
        cur.cancelStreak = (cur.cancelStreak || 0) + 1;
        if (cur.cancelStreak >= 3) {
          cur.frozenUntil = new Date(Date.now() + 14*86400000).toISOString();
          cur.cancelStreak = 0;
          await pushText(env, user.userId, "您好，因取消次數已達 3 次，預約功能暫時凍結 14 天（至 " + cur.frozenUntil.slice(0,10) + "）🙏 之後歡迎再預約，謝謝您的理解。");
        }
        await store.putMeta(user.userId, cur);
      }
      return json({ ok: true });
    }

    return json({ error: "not found" }, 404);
  },
};
