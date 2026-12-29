// 第三階段（司機清單升級、Felix 舊預設開關）本機測試：node tests/test_stage3.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker4.mjs"));
const worker = (await import("./.worker4.mjs")).default;

class KV { constructor(){ this.m = new Map(); } async get(k){ return this.m.has(k) ? this.m.get(k) : null; } async put(k,v){ this.m.set(k, v); } async delete(k){ this.m.delete(k); } }
class D1 {
  constructor(){ this.db = new DatabaseSync(":memory:"); }
  exec(sql){ this.db.exec(sql); }
  prepare(sql){ const self = this; const mk = (args) => ({
    bind: (...a) => mk(a),
    _run(kind){ const st = self.db.prepare(sql);
      if (kind === "first") { const r = st.get(...args); return r ? { ...r } : null; }
      if (kind === "all") return { results: st.all(...args).map(r => ({ ...r })), success: true, meta: {} };
      const info = st.run(...args); return { success: true, meta: { changes: Number(info.changes) }, results: [] }; },
    async first(){ return this._run("first"); }, async all(){ return this._run("all"); }, async run(){ return this._run("run"); },
    _batch(){ return /^\s*select/i.test(sql) ? this._run("all") : this._run("run"); },
  }); return mk([]); }
  async batch(stmts){ this.db.exec("BEGIN"); try { const r = stmts.map(s => s._batch()); this.db.exec("COMMIT"); return r; } catch (e) { this.db.exec("ROLLBACK"); throw e; } }
}

// LINE 模擬：客人 token 只對「發 token 的那個頻道」有效
let cust = { uid: "Ucust", channel: "2013437791" }; let adminSub = "Uadmin", expNonce = ""; const pushes = [];
globalThis.fetch = async (url, opt = {}) => {
  const u = String(url);
  if (u.includes("/oauth2/v2.1/verify")) { const p = new URLSearchParams(opt.body);
    if (p.get("client_id") === "ADMINCH") return p.get("nonce") === expNonce ? new Response(JSON.stringify({ sub: adminSub, name: "Admin" })) : new Response("{}", { status: 400 });
    return p.get("client_id") === cust.channel ? new Response(JSON.stringify({ sub: cust.uid, name: "客人" })) : new Response("{}", { status: 400 }); }
  if (u.includes("/oauth2/v2.1/token")) return new Response(JSON.stringify({ id_token: "idt" }));
  if (u.includes("api.line.me/v2/bot")) { pushes.push({ auth: opt.headers.Authorization, body: JSON.parse(opt.body) }); return new Response("{}"); }
  throw new Error("unexpected fetch " + u);
};
const B = "https://x.test";
const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const db = new D1(); db.exec(fs.readFileSync(path.join(here, "..", "schema.sql"), "utf8"));
const env = { BOOKINGS: new KV(), DB: db, DATA_MODE: "d1", SECRETS_KEY: key, LINE_TOKEN: "FELIX-ENV-TOKEN", ADMIN_LOGIN_CHANNEL_ID: "ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET: "s", ADMIN_LINE_USER_IDS: "Uadmin" };
const waits = []; const ctx = { waitUntil(p){ waits.push(p); } };
const call = (p, opt = {}) => worker.fetch(new Request(B + p, opt), env, ctx);
const J = (method, body, extra = {}) => ({ method, headers: { "Content-Type": "application/json", ...extra }, body: JSON.stringify(body) });
const tw = (d, hm) => new Date(Date.now() + 8 * 3600e3 + d * 86400e3).toISOString().slice(0, 10) + " " + hm;
const base = { type: "長程接送", dir: "", address: "台中市西屯區", addressLabel: "上車地址", dest: "彰化", pin: "24.16,120.64", pinDest: "24.17,120.65", people: 2, bags: 1, phone: "0912345678" };
const book = (drv, body, uid, channel) => { cust = { uid, channel }; return call((drv ? "/d/" + drv : "") + "/bookings", J("POST", body, { Authorization: "Bearer t" })); };
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
async function login(sub){ adminSub = sub; let r = await call("/admin/login"); const q = new URL(r.headers.get("Location")).searchParams; expNonce = q.get("nonce");
  r = await call("/admin/callback?code=c&state=" + q.get("state"), { headers: { Cookie: r.headers.get("Set-Cookie").split(";")[0] } });
  const m = (r.headers.get("Set-Cookie") || "").match(/fs=[0-9a-f]+/); return m ? m[0] : null; }


const fsA = await login("Uadmin");
const G = async (q) => { const r = await call("/admin/drivers" + (q ? "?" + q : ""), { headers: { Cookie: fsA } }); return [r, await r.json()]; };
// ---- 建 120 位司機，帶不同城市、等級、到期 ----
const today = new Date(Date.now() + 8 * 3600e3);
const day = n => new Date(today.getTime() + n * 86400e3).toISOString().slice(0, 10);
let r = await call("/admin/drivers", J("POST", { id: "badphone", brand: "x", phone: "abc<script>" }, { Cookie: fsA })); ok(r.status === 400, "bad phone on create rejected");
for (let i = 0; i < 120; i++) {
  const id = "d" + String(i).padStart(3, "0");
  r = await call("/admin/drivers", J("POST", { id, brand: i === 7 ? "=HYPERLINK(1)" : "司機" + i, phone: "09" + String(10000000 + i), city: i % 3 === 0 ? "台中市" : i % 3 === 1 ? "台北市" : "高雄市" }, { Cookie: fsA }));
  if (r.status !== 200) { ok(false, "create " + id + " " + r.status); break; }
}
ok(db.db.prepare("SELECT COUNT(*) n FROM drivers").get().n === 121, "121 drivers (felix + 120)");
await call("/admin/drivers/d001/profile", J("POST", { expiresOn: day(-1), billing: "overdue" }, { Cookie: fsA }));
await call("/admin/drivers/d002/profile", J("POST", { expiresOn: day(3), contact: "王小明" }, { Cookie: fsA }));
r = await call("/admin/drivers/d003/profile", J("POST", { expiresOn: "2027/01/01" }, { Cookie: fsA })); ok(r.status === 400, "bad expiry format rejected");
r = await call("/admin/drivers/d003/profile", J("POST", { billing: "free" }, { Cookie: fsA })); ok(r.status === 400, "bad billing rejected");
ok(db.db.prepare("SELECT city FROM driver_profile WHERE driver_id='d002'").get().city === "高雄市", "profile update keeps other fields (city kept)");

// ---- 分頁、統計 ----
let [res, j] = await G("");
ok(res.status === 200 && j.total === 121 && j.drivers.length === 50 && j.pages === 3 && j.page === 1, "page 1: 50 of 121, 3 pages");
ok(j.stats.total === 121 && j.stats.pending === 120 && j.stats.active === 1 && j.stats.newThisMonth >= 120, "stats: total/pending/active/new this month");
ok(j.stats.expired === 1 && j.stats.expiring === 1 && j.stats.overdue === 1, "stats: expired/expiring/overdue");
ok(j.queue.length === 120 && j.queue[0].id === "d000" && j.queue[0].ready === false && j.queue[0].missing.includes("推播 token"), "pending queue oldest first with missing items");
ok(JSON.stringify(j.cities) === JSON.stringify(["台中市", "台北市", "高雄市"].sort()), "city list for filter");
[res, j] = await G("page=3"); ok(j.drivers.length === 21 && j.page === 3, "page 3 has the rest");
[res, j] = await G("page=99"); ok(j.page === 3, "page clamped");
[res, j] = await G("size=1000"); ok(j.size === 200 && j.drivers.length === 121, "size capped at 200");
// ---- 搜尋、篩選 ----
[res, j] = await G("q=" + encodeURIComponent("司機11")); ok(j.total === 11, "search by brand (司機11, 司機110-119)");
[res, j] = await G("q=0910000005"); ok(j.total === 1 && j.drivers[0].id === "d005", "search by phone");
[res, j] = await G("q=" + encodeURIComponent("王小明")); ok(j.total === 1 && j.drivers[0].id === "d002", "search by contact");
[res, j] = await G("city=" + encodeURIComponent("台中市")); ok(j.total === 40, "filter by city");
[res, j] = await G("flag=expired"); ok(j.total === 1 && j.drivers[0].id === "d001", "filter expired");
[res, j] = await G("flag=expiring"); ok(j.total === 1 && j.drivers[0].id === "d002", "filter expiring within 7 days");
[res, j] = await G("status=active"); ok(j.total === 1 && j.drivers[0].id === "felix", "filter status");
// ---- 名額快滿 ----
for (let i = 0; i < 90; i++) db.db.prepare("INSERT INTO customers (driver_id,line_user_id,first_seen_at) VALUES ('d010',?,'x')").run("Un" + i);
[res, j] = await G("flag=near_limit"); ok(j.total === 1 && j.drivers[0].id === "d010" && j.stats.nearLimit === 1, "near limit flagged (90/100)");
// ---- 批次 ----
const ids = Array.from({ length: 30 }, (_, i) => "d" + String(i).padStart(3, "0"));
r = await call("/admin/drivers/batch", J("POST", { ids, action: "tier", value: "Plus" }, { Cookie: fsA })); j = await r.json();
ok(r.status === 200 && j.done.length === 30, "batch tier 30 drivers");
ok(JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='d029'").get().data).tier === "Plus" && JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='d029'").get().data).brand === "司機29", "batch tier keeps other settings");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='set_tier'").get().n === 30, "batch tier audited per driver");
r = await call("/admin/drivers/batch", J("POST", { ids: ["d030", "d031", "nobody"], action: "status", value: "suspended" }, { Cookie: fsA })); j = await r.json();
ok(r.status === 200 && j.done.length === 2 && j.skipped.includes("nobody"), "batch status skips unknown ids");
ok(db.db.prepare("SELECT status FROM drivers WHERE id='d031'").get().status === "suspended", "batch suspend applied");
r = await call("/admin/drivers/batch", J("POST", { ids: Array.from({ length: 101 }, (_, i) => "x" + i), action: "tier", value: "Pro" }, { Cookie: fsA })); ok(r.status === 400, "batch over 100 rejected");
r = await call("/admin/drivers/batch", J("POST", { ids: ["d000"], action: "delete" }, { Cookie: fsA })); ok(r.status === 400, "unknown batch action rejected");
r = await call("/admin/drivers/batch", J("POST", { ids: ["d000"], action: "tier", value: "Pro" }, { Cookie: fsA, Origin: "https://evil.test" })); ok(r.status === 403, "cross-origin batch blocked");
// ---- 匯出 ----
r = await call("/admin/drivers/export?city=" + encodeURIComponent("台北市"), { headers: { Cookie: fsA } }); const raw = new Uint8Array(await r.arrayBuffer()); const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw);
ok(r.status === 200 && r.headers.get("Content-Type").startsWith("text/csv") && csv.startsWith("\ufeff代號") && csv.split("\n").length === 41, "export filtered CSV (40 rows)");
ok(csv.includes("\"'=HYPERLINK(1)\"") && !csv.includes("\"=HYPERLINK"), "CSV formula guarded");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='driver_export'").get().n === 1, "export audited");
// ---- 司機角色不能用 ----
await call("/admin/drivers/d000/accounts", J("POST", { lineUserId: "U" + "b".repeat(32) }, { Cookie: fsA }));
const fsD = await login("U" + "b".repeat(32));
for (const [path, opt] of [["/admin/drivers", {}], ["/admin/drivers/export", {}], ["/admin/drivers/batch", J("POST", { ids: ["d000"], action: "tier", value: "Pro" })], ["/admin/drivers/d000/profile", J("POST", { billing: "paid" })]]) {
  opt.headers = { ...(opt.headers || {}), Cookie: fsD }; r = await call(path, opt); ok(r.status === 403, "driver blocked: " + path);
}
// ---- 待開通佇列：設定齊全才標可開通 ----
await call("/admin/drivers/d000/line", J("POST", { loginChannelId: "2000000001", liffId: "2000000001-AbCdEf", messagingToken: "TOKEN-xyz-0000" }, { Cookie: fsA }));
[res, j] = await G(""); ok(j.queue.find(q => q.id === "d000").ready === true, "queue marks driver ready when LINE settings + account set");

// ---- Felix 舊預設：管理者看得到哪些欄位還在沿用；FELIX_FALLBACK=off 後不再沿用 ----
[res, j] = await G("q=felix"); const fx = j.drivers.find(d => d.id === "felix");
ok(fx.fallback.includes("liffId") && fx.fallback.includes("brand") && fx.flags.includes("fallback") && j.felixFallback === true, "felix fallback fields listed");
r = await call("/d/felix/"); let html = await r.text(); ok(html.includes('const LIFF_ID = "2013437791-xZNCtVXy";'), "fallback on: felix form uses old LIFF");
env.FELIX_FALLBACK = "off";
r = await call("/d/felix/"); html = await r.text(); ok(r.status === 200 && html.includes('const LIFF_ID = "";') && !html.includes("Felix 多元計程車"), "fallback off: felix has no hardcoded LIFF/brand");
[res, j] = await G("q=felix"); ok(j.felixFallback === false && j.drivers[0].fallback.length === 0 && j.drivers[0].missing.length > 0, "fallback off: felix shows missing settings");
// 填好 D1 後關掉舊預設，Felix 用 D1 的值
await call("/admin/drivers/felix/line", J("POST", { loginChannelId: "2013437791", liffId: "2013437791-xZNCtVXy", messagingToken: "FELIX-D1-TOKEN" }, { Cookie: fsA }));
await call("/admin/settings?driver=felix", J("POST", { brand: "Felix Taxi", headline: "Felix 多元計程車", carModel: "Corolla Cross 油電車", carColor: "白色", plate: "TEH-5858", driverType: "multi", fleet: "國通", phone1: "0800-058-383", phone2: "04-2375-8383", driverNo: "5445",
  maxPassengers: 4, luggageText: "1-2 4 3 件後廂＋1 件前座\n3 3 後廂\n4 3 後廂", noSmoke: true, noDrug: true, noAlcohol: true, noBetel: true, payments: "現金" }, { Cookie: fsA }));
r = await call("/d/felix/"); html = await r.text(); ok(html.includes('const LIFF_ID = "2013437791-xZNCtVXy";') && html.includes("<h1>Felix 多元計程車</h1>"), "fallback off + D1 filled: felix works from D1");
delete env.FELIX_FALLBACK;
[res, j] = await G("q=felix"); ok(j.drivers[0].fallback.length === 0, "all felix fields in D1 -> nothing left on fallback");

fs.rmSync(path.join(here, ".worker4.mjs"));
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
