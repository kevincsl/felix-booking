// 第二階段（多司機核心）本機測試：node tests/test_multi.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker3.mjs"));
const worker = (await import("./.worker3.mjs")).default;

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
const env = { BOOKINGS: new KV(), DB: db, DATA_MODE: "d1", SECRETS_KEY: key, LINE_TOKEN: "FELIX-ENV-TOKEN", ADMIN_KEY: "secret", ADMIN_LOGIN_CHANNEL_ID: "ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET: "s", ADMIN_LINE_USER_IDS: "Uadmin" };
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

// ---- 路由與表單 ----
let r = await call("/?liff.state=%3Ftype%3Dhsr"); ok(r.status === 302 && r.headers.get("Location") === "/d/felix/?liff.state=%3Ftype%3Dhsr", "/ with LIFF params redirects to /d/felix/ (plain / is now the site on custom domains)");
r = await call("/d/felix"); ok(r.status === 301, "/d/felix -> /d/felix/");
r = await call("/d/felix/"); let html = await r.text();
ok(r.status === 200 && html.includes('const API="/d/felix";') && html.includes('const LIFF_ID = "2013437791-xZNCtVXy";') && html.includes("<h1>Felix 多元計程車</h1>") && !html.includes("__BRAND__"), "felix form keeps old LIFF/brand via fallback");
r = await call("/d/nobody/"); ok(r.status === 404, "unknown driver form -> 404");
r = await call("/d/Bad_ID/"); ok(r.status === 404, "invalid driver id -> 404");

// ---- 管理者：司機清單、新增、LINE 設定加密 ----
const fsA = await login("Uadmin");
r = await call("/admin/data", { headers: { Cookie: fsA } }); ok(r.status === 400, "admin must pick a driver for data (not shown by default)");
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); let j = await r.json();
ok(r.status === 200 && j.drivers.length === 1 && j.drivers[0].id === "felix" && j.secretsKey, "admin lists drivers");
r = await call("/admin/drivers", J("POST", { id: "Wang!", brand: "x" }, { Cookie: fsA })); ok(r.status === 400, "bad driver id rejected");
r = await call("/admin/drivers", J("POST", { id: "wang", brand: "王大哥<script>計程車" }, { Cookie: fsA })); ok(r.status === 200, "create driver wang");
r = await call("/admin/drivers", J("POST", { id: "wang", brand: "dup" }, { Cookie: fsA })); ok(r.status === 409, "duplicate id rejected");
r = await call("/d/wang/"); html = await r.text(); ok(r.status === 200 && html.includes("暫停") && !html.includes("<script>計程車"), "pending driver shows paused page (escaped)");
const SECRET_TOKEN = "WANG-MESSAGING-TOKEN-abcdefghijklmnop-9876", SECRET_SECRET = "wangchannelsecret1234567890abcd";
r = await call("/admin/drivers/wang/line", J("POST", { loginChannelId: "2000000001", liffId: "2000000001-AbCdEf", messagingToken: SECRET_TOKEN, channelSecret: SECRET_SECRET }, { Cookie: fsA }));
let txt = await r.text(); ok(r.status === 200 && !txt.includes(SECRET_TOKEN) && !txt.includes(SECRET_SECRET) && txt.includes("9876"), "save LINE settings returns hints only");
const row = db.db.prepare("SELECT * FROM driver_secrets WHERE driver_id='wang'").get();
ok(row && !row.enc.includes(SECRET_TOKEN) && !JSON.stringify(row).includes(SECRET_TOKEN) && !JSON.stringify(row).includes("2000000001-AbCdEf"), "secrets stored encrypted in D1");
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); txt = await r.text(); ok(!txt.includes(SECRET_TOKEN) && !txt.includes(SECRET_SECRET), "driver list never returns plaintext");
// 換一把錯的主金鑰就解不開（AES-GCM 驗證）
const realKey = env.SECRETS_KEY; env.SECRETS_KEY = Buffer.from(new Uint8Array(32)).toString("base64");
r = await call("/admin/drivers/wang/status", J("POST", { status: "active" }, { Cookie: fsA })); ok(r.status === 200, "activate wang");
r = await call("/d/wang/"); html = await r.text(); ok(r.status === 200 && html.includes('const LIFF_ID = "";'), "wrong master key -> secrets unreadable, no LIFF leaked");
env.SECRETS_KEY = realKey;
r = await call("/admin/drivers/wang/line", J("POST", { liffId: "javascript:alert(1)" }, { Cookie: fsA })); ok(r.status === 400, "bad LIFF id rejected");
r = await call("/d/wang/"); html = await r.text();
ok(html.includes('const LIFF_ID = "2000000001-AbCdEf";') && html.includes('const API="/d/wang";') && html.includes("王大哥&lt;script&gt;計程車") && !html.includes("王大哥<script>"), "wang form: own LIFF, own API, brand escaped");

// ---- 客人預約：用各自頻道驗證、資料隔離 ----
r = await book("wang", { ...base, datetime: tw(2, "09:00") }, "Ushared", "2013437791"); ok(r.status === 401, "felix-channel token rejected at wang");
r = await book("wang", { ...base, datetime: tw(2, "09:00") }, "Ushared", "2000000001"); j = await r.json(); ok(r.status === 200, "booking at wang with wang token");
const wangBid = j.id;
ok(db.db.prepare("SELECT driver_id FROM bookings WHERE id=?").get(wangBid).driver_id === "wang", "booking stored under wang");
r = await book("felix", { ...base, datetime: tw(2, "09:00") }, "Ushared", "2013437791"); ok(r.status === 200, "same time at felix ok (separate calendars)");
r = await book("", { ...base, datetime: tw(3, "09:00") }, "Ushared", "2013437791"); ok(r.status === 200, "legacy /bookings goes to felix");
ok(db.db.prepare("SELECT COUNT(*) n FROM customers WHERE line_user_id='Ushared'").get().n === 2, "same LINE user is a separate customer per driver");
ok(!env.BOOKINGS.m.has("booking:" + wangBid), "wang data never written to KV (felix-only keys)");
cust = { uid: "Ushared", channel: "2000000001" }; r = await call("/d/wang/bookings", { headers: { Authorization: "Bearer t" } }); j = await r.json();
ok(j.bookings.length === 1 && j.bookings[0].id === wangBid, "customer sees only wang bookings at wang");
await Promise.all(waits); const recv = pushes.find(p => p.auth === "Bearer " + SECRET_TOKEN);
ok(recv && recv.body.messages[0].text.includes("王大哥<script>計程車 會盡快確認"), "received message uses wang token and brand");
ok(pushes.some(p => p.auth === "Bearer FELIX-ENV-TOKEN" && p.body.messages[0].text.includes("Felix Taxi 會盡快確認")), "felix still pushes with env token");

// ---- 司機後台：司機只看自己的 ----
r = await call("/admin/drivers/wang/accounts", J("POST", { lineUserId: "U" + "a".repeat(32) }, { Cookie: fsA })); ok(r.status === 200, "bind wang backend account");
const fsW = await login("U" + "a".repeat(32));
r = await call("/admin/data?driver=felix", { headers: { Cookie: fsW } }); j = await r.json();
ok(r.status === 200 && j.driver.id === "wang" && j.bookings.length === 1 && j.bookings.every(b => b.id === wangBid), "driver sees only own data (?driver ignored)");
r = await call("/admin/drivers", { headers: { Cookie: fsW } }); ok(r.status === 403, "driver cannot list drivers");
r = await call("/admin/tier", J("POST", { tier: "Pro" }, { Cookie: fsW })); ok(r.status === 403, "driver cannot change tier");
r = await call("/admin/drivers/wang/tier", J("POST", { tier: "Pro" }, { Cookie: fsW })); ok(r.status === 403, "driver cannot use admin tier API");
r = await call("/admin/settings", J("POST", { carModel: "Altis 油電", carColor: "銀色", plate: "ABC-1234", tier: "Pro" }, { Cookie: fsW })); ok(r.status === 200, "driver saves car settings");
let st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='wang'").get().data); ok(st.carModel === "Altis 油電" && st.tier === "Lite", "settings saved, tier unchanged");
pushes.length = 0;
r = await call("/admin/bookings/" + wangBid + "/status", J("POST", { status: "confirmed" }, { Cookie: fsW })); ok(r.status === 200, "driver confirms booking");
const conf = pushes[0]; const confText = JSON.stringify(conf && conf.body);
ok(conf && conf.auth === "Bearer " + SECRET_TOKEN && confText.includes("本趟為預約載客，由 王大哥<script>計程車 合格計程車駕駛為您服務，車輛依規定投保相關保險") && confText.includes("銀色 Altis 油電") && confText.includes("ABC-1234") && !confText.includes("第 91 條") && !confText.includes("Corolla"), "confirm message: new wording, wang car, no hardcoded Felix/Corolla");
// felix 的確認訊息沿用舊車資料（只在 D1 沒填時）
const felixBid = db.db.prepare("SELECT id FROM bookings WHERE driver_id='felix' LIMIT 1").get().id; pushes.length = 0;
r = await call("/admin/bookings/" + felixBid + "/status?driver=felix", J("POST", { status: "confirmed" }, { Cookie: fsA }));
ok(pushes[0] && JSON.stringify(pushes[0].body).includes("白色 Corolla Cross 油電車") && JSON.stringify(pushes[0].body).includes("由 Felix Taxi 合格計程車駕駛"), "felix confirm keeps its own car via fallback");
// 司機不能動別人的訂單
r = await call("/admin/bookings/" + felixBid + "/status", J("POST", { status: "cancelled" }, { Cookie: fsW })); ok(r.status === 404, "driver cannot touch another driver's booking");

// ---- 管理者查看司機資料會留紀錄 ----
const before = db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='admin_view_driver_data' AND driver_id='wang'").get().n;
r = await call("/admin/data?driver=wang", { headers: { Cookie: fsA } }); ok(r.status === 200, "admin can view wang data with ?driver");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='admin_view_driver_data' AND driver_id='wang'").get().n === before + 1, "admin view audited");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='driver_line_update' AND driver_id='wang'").get().n >= 1, "LINE settings change audited");
r = await call("/admin/data?driver=nobody", { headers: { Cookie: fsA } }); ok(r.status === 404, "unknown driver -> 404");

// ---- 名額各自計算 ----
await call("/admin/drivers/wang/tier", J("POST", { tier: "Lite" }, { Cookie: fsA }));
for (let i = 0; i < 98; i++) db.db.prepare("INSERT INTO customers (driver_id,line_user_id,first_seen_at) VALUES ('wang',?,'x')").run("Ufill" + i);
r = await book("wang", { ...base, datetime: tw(4, "09:00") }, "Unewbie", "2000000001"); ok(r.status === 403 && (await r.json()).error === "customer_limit", "wang Lite 99 full -> new customer blocked");
r = await book("felix", { ...base, datetime: tw(4, "09:00") }, "Unewbie", "2013437791"); ok(r.status === 200, "felix quota unaffected by wang");
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); j = await r.json(); const w = j.drivers.find(d => d.id === "wang");
ok(w.customers === 99 && w.limit === 99 && w.active === 1, "driver list shows quota usage");

// ---- 停用 ----
await call("/admin/drivers/wang/status", J("POST", { status: "suspended" }, { Cookie: fsA }));
r = await book("wang", { ...base, datetime: tw(5, "09:00") }, "Ushared", "2000000001"); ok(r.status === 403 && (await r.json()).error === "suspended", "suspended driver: booking blocked");
r = await call("/d/wang/"); html = await r.text(); ok(html.includes("暫停"), "suspended driver: paused page");
r = await call("/admin/drivers/wang/status", J("POST", { status: "active" }, { Cookie: fsA, Origin: "https://evil.test" })); ok(r.status === 403, "cross-origin admin POST blocked");

// ---- 沒有主金鑰、KV 模式 ----
delete env.SECRETS_KEY; r = await call("/admin/drivers/wang/line", J("POST", { liffId: "1-a" }, { Cookie: fsA })); ok(r.status === 400, "no SECRETS_KEY -> cannot save LINE settings"); env.SECRETS_KEY = realKey;
env.DATA_MODE = "dual"; r = await call("/d/wang/"); ok(r.status === 404, "multi-driver needs d1 mode (dual -> wang unavailable)");
r = await call("/d/felix/"); ok(r.status === 200, "felix still works in dual mode"); env.DATA_MODE = "d1";

fs.rmSync(path.join(here, ".worker3.mjs"));
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
