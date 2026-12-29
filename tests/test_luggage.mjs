// 人數行李、司機特色、自動回覆、管理者入口 本機測試：node tests/test_luggage.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker9.mjs"));
const worker = (await import("./.worker9.mjs")).default;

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

// LINE 模擬：客人 token 只對「發 token 的那個頻道」有效；Messaging API 依 token 回應
let cust = { uid: "Ucust", channel: "2013437791" }; let adminSub = "Uadmin", expNonce = ""; const calls = []; let menuSeq = 0;
const GOOD = { "LEE-TOKEN": { displayName: "李大哥計程車", basicId: "@123lee" }, "FELIX-ENV-TOKEN": { displayName: "Felix", basicId: "@felix" } };
globalThis.fetch = async (url, opt = {}) => {
  const u = String(url), auth = (opt.headers && opt.headers.Authorization) || "", tok = auth.replace("Bearer ", "");
  if (u.includes("/oauth2/v2.1/verify")) { const p = new URLSearchParams(opt.body);
    if (p.get("client_id") === "ADMINCH") return p.get("nonce") === expNonce ? new Response(JSON.stringify({ sub: adminSub, name: "Admin" })) : new Response("{}", { status: 400 });
    return p.get("client_id") === cust.channel ? new Response(JSON.stringify({ sub: cust.uid, name: "客人" })) : new Response("{}", { status: 400 }); }
  if (u.includes("/oauth2/v2.1/token")) return new Response(JSON.stringify({ id_token: "idt" }));
  if (u.includes("line.me/v2/bot")) {
    calls.push({ url: u, method: opt.method || "GET", tok, body: opt.body, type: opt.headers && opt.headers["Content-Type"] });
    if (!GOOD[tok]) return new Response("{}", { status: 401 });
    if (u.endsWith("/v2/bot/info")) return new Response(JSON.stringify(GOOD[tok]));
    if (u.endsWith("/v2/bot/richmenu") && opt.method === "POST") return new Response(JSON.stringify({ richMenuId: "richmenu-" + (++menuSeq) }));
    return new Response("{}");
  }
  throw new Error("unexpected fetch " + u);
};
const B = "https://x.test";
const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const db = new D1(); db.exec(fs.readFileSync(path.join(here, "..", "schema.sql"), "utf8"));
const env = { BOOKINGS: new KV(), DB: db, DATA_MODE: "d1", SHARED_LOGIN_CHANNEL_ID: "2099999999", SHARED_LIFF_ID: "2099999999-Shared1", SECRETS_KEY: key, LINE_TOKEN: "FELIX-ENV-TOKEN", ADMIN_LOGIN_CHANNEL_ID: "ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET: "s", ADMIN_LINE_USER_IDS: "Uadmin" };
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

async function loginAt(start, sub){ adminSub = sub; let r = await call(start); const q = new URL(r.headers.get("Location")).searchParams; expNonce = q.get("nonce");
  r = await call("/admin/callback?code=c&state=" + q.get("state"), { headers: { Cookie: r.headers.get("Set-Cookie").split(";")[0] } });
  const m = (r.headers.get("Set-Cookie") || "").match(/fs=[0-9a-f]+/); return m ? m[0] : null; }
let r, j, html;
const fsA = await login("Uadmin");
const LUG = h => JSON.parse(h.match(/const LUG=\(\(\)=>\{try\{return (.*?)\}catch/)[1]);
const flush = async () => { await Promise.all(waits.splice(0)); };
const replies = () => calls.filter(c => c.url.endsWith("/message/reply")).map(c => JSON.parse(c.body));
async function sign(secret, body) { const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(body)))).toString("base64"); }
const hook = async (drv, text, secret, sigOverride) => { const body = JSON.stringify({ events: [{ type: "message", replyToken: "rt-" + text, message: { type: "text", text } }] });
  return call("/line/webhook/" + drv, { method: "POST", headers: { "Content-Type": "application/json", "x-line-signature": sigOverride || await sign(secret, body) }, body }); };

// ---- Felix 預設：4 人座、1-2人4件/3人3件/4人3件 ----
r = await call("/d/felix/"); html = await r.text(); let lg = LUG(html);
ok(lg.max === 4 && lg.rows.map(x => x.from + "-" + x.to + ":" + x.bags).join() === "1-2:4,3-3:3,4-4:3" && lg.maxBags === 4, "felix form: default luggage rules");
ok(!html.includes("__LUGGAGE__"), "luggage placeholder filled");
r = await book("felix", { ...base, datetime: tw(2, "10:00"), people: 3, bags: 4 }, "Uf1", "2013437791"); j = await r.json(); ok(r.status === 400 && j.message.includes("3 人最多 3 件"), "felix: 3 people with 4 bags rejected");
r = await book("felix", { ...base, datetime: tw(2, "10:00"), people: 2, bags: 4 }, "Uf1", "2013437791"); ok(r.status === 200, "felix: 2 people with 4 bags ok");

// ---- 新司機：7 人座 ----
await call("/admin/drivers", J("POST", { id: "van", brand: "阿德七人座", city: "台中", driverType: "taxi" }, { Cookie: fsA }));
await call("/admin/drivers/van/line", J("POST", { messagingToken: "LEE-TOKEN", channelSecret: "vansecret000" }, { Cookie: fsA }));
await call("/admin/drivers/van/status", J("POST", { status: "active" }, { Cookie: fsA }));
r = await call("/d/van/"); lg = LUG(await r.text()); ok(lg.max === 4, "new driver without settings keeps the old 4-seat rules");
r = await call("/admin/settings?driver=van", J("POST", { maxPassengers: 7, luggageText: "1-4 6\n5-7 3 第三排放倒" }, { Cookie: fsA })); ok(r.status === 200, "save 7 seats with two groups");
r = await call("/admin/settings?driver=van", J("POST", { maxPassengers: 7, luggageText: "1-4 6" }, { Cookie: fsA })); j = await r.json(); ok(r.status === 400 && j.message.includes("5 人"), "rules must cover every passenger count");
r = await call("/admin/settings?driver=van", J("POST", { maxPassengers: 7, luggageText: "1-4 6\n4-7 3" }, { Cookie: fsA })); j = await r.json(); ok(r.status === 400 && j.message.includes("兩組"), "overlapping groups rejected");
r = await call("/admin/settings?driver=van", J("POST", { maxPassengers: 12, luggageText: "1-4 6" }, { Cookie: fsA })); ok(r.status === 400, "max passengers capped at 9");
r = await call("/admin/settings?driver=van", J("POST", { maxPassengers: 7, luggageText: "四人 六件" }, { Cookie: fsA })); j = await r.json(); ok(r.status === 400 && j.message.includes("格式"), "unreadable line rejected");
let st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='van'").get().data);
ok(st.maxPassengers === 7 && st.luggage.length === 2 && st.luggage[1].note === "第三排放倒", "valid rules saved, bad saves did not overwrite");
r = await call("/d/van/"); lg = LUG(await r.text()); ok(lg.max === 7 && lg.maxBags === 6, "van form: 7 people, up to 6 bags");
r = await book("van", { ...base, datetime: tw(3, "10:00"), people: 6, bags: 3 }, "Uv1", "2099999999"); ok(r.status === 200, "van: 6 people 3 bags ok");
r = await book("van", { ...base, datetime: tw(3, "14:00"), people: 6, bags: 4 }, "Uv1", "2099999999"); ok(r.status === 400, "van: 6 people 4 bags rejected");
r = await book("van", { ...base, datetime: tw(3, "18:00"), people: 8, bags: 0 }, "Uv1", "2099999999"); j = await r.json(); ok(r.status === 400 && j.message.includes("最多 7 位"), "van: 8 people rejected");

// ---- 司機特色 ----
r = await call("/admin/settings?driver=van", J("POST", { carModel: "Sienna", carColor: "黑色", plate: "ABC-7777", noSmoke: true, noBetel: true, noDrug: false, disinfect: "每天消毒", payments: "現金、街口支付", featureNote: "有兒童座椅" }, { Cookie: fsA })); ok(r.status === 200, "save features");
st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='van'").get().data);
ok(st.noSmoke === true && st.noBetel === true && st.noDrug === false && st.disinfect === "每天消毒", "features saved");

// ---- 自動回覆（webhook） ----
calls.length = 0;
r = await hook("van", "人數與行李規範", "vansecret000"); ok(r.status === 200, "webhook accepts signed event");
let rp = replies(); let t = JSON.stringify(rp[0] || {});
ok(rp.length === 1 && rp[0].replyToken === "rt-人數與行李規範", "luggage keyword gets a reply");
ok(t.includes("人數與行李規範") && t.includes("最多 7 位乘客") && t.includes("1–4 人") && t.includes("6 件") && t.includes("5–7 人") && t.includes("第三排放倒") && t.includes("黑色 Sienna"), "luggage card follows the driver's settings");
ok(t.includes("我要預約") && t.includes("liff.line.me/2099999999-Shared1/van"), "card has a booking button");
calls.length = 0; await hook("van", "司機特色", "vansecret000"); t = JSON.stringify(replies()[0] || {});
ok(t.includes("阿德七人座 司機特色") && t.includes("✅ 無菸・無檳榔") && !t.includes("無毒") && t.includes("黑色 Sienna") && t.includes("ABC-7777") && t.includes("每天消毒") && t.includes("現金、街口支付") && t.includes("有兒童座椅") && t.includes("小黃計程車"), "features card follows the driver's settings");
calls.length = 0; await hook("van", "你好", "vansecret000"); ok(replies().length === 0, "other text: no reply (left to the account's own replies)");
calls.length = 0; r = await hook("van", "司機特色", "vansecret000", "bad-signature"); ok(r.status === 401 && replies().length === 0, "bad signature rejected");
calls.length = 0; r = await hook("van", "司機特色", "wrongsecret"); ok(r.status === 401, "signature with another secret rejected");
r = await call("/line/webhook/nobody", { method: "POST", body: "{}" }); ok(r.status === 404, "unknown driver 404");
// Felix 沒有 channel secret：不回
calls.length = 0; r = await hook("felix", "司機特色", "anything"); ok(r.status === 401 && replies().length === 0, "driver without channel secret cannot be triggered");
// Felix 預設特色
env.LINE_CHANNEL_SECRET = "felixsecret"; calls.length = 0; await hook("felix", "司機特色", "felixsecret"); t = JSON.stringify(replies()[0] || {});
ok(t.includes("✅ 無菸・無毒・無酒味・無檳榔") && t.includes("白色 Corolla Cross 油電車") && t.includes("現金、TWQR、台灣Pay、全支付、街口支付") && t.includes("國通車隊"), "felix default features card");
calls.length = 0; await hook("felix", "人數行李", "felixsecret"); t = JSON.stringify(replies()[0] || {}); ok(t.includes("3 件後廂＋1 件前座"), "felix luggage card");
delete env.LINE_CHANNEL_SECRET;

// ---- 設定圖文選單時一併設 webhook ----
calls.length = 0;
r = await call("/admin/drivers/van/richmenu", J("POST", {}, { Cookie: fsA })); j = await r.json();
ok(r.status === 200 && j.webhook && j.webhook.ok && j.webhook.endpoint === B + "/line/webhook/van", "rich menu setup also sets the webhook endpoint");
ok(calls.some(c => c.url.endsWith("/channel/webhook/endpoint") && c.method === "PUT" && JSON.parse(c.body).endpoint === B + "/line/webhook/van"), "webhook PUT sent");
let menu = JSON.parse(calls.find(c => c.url.endsWith("/v2/bot/richmenu") && c.method === "POST").body);
ok(menu.areas.length === 6 && menu.areas[3].action.text === "人數與行李規範" && menu.areas[5].action.text === "司機特色", "six-cell menu kept; cells send the keywords");

// ---- 重製保留人數行李與特色 ----
await call("/admin/settings?driver=van", J("POST", { reset: true }, { Cookie: fsA }));
st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='van'").get().data); ok(st.maxPassengers === 7 && st.noSmoke === true && st.payments === "現金、街口支付", "reset keeps luggage and features");

// ---- 管理者隱藏入口 ----
env.ADMIN_PATH = "/door-x7k2p9q4";
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); ok(r.status === 403, "old admin session (not from the hidden entry) loses admin rights");
r = await call("/admin/whoami", { headers: { Cookie: fsA } }); j = await r.json(); ok(j.role === "driver" && j.driverId === "felix", "...and sees Felix's driver view");
const fsD = await loginAt("/admin/login", "Uadmin");
r = await call("/admin/whoami", { headers: { Cookie: fsD } }); j = await r.json(); ok(j.role === "driver" && j.driverId === "felix", "admin account logging in at /admin gets Felix's driver view");
r = await call("/admin/drivers", { headers: { Cookie: fsD } }); ok(r.status === 403, "no driver list from /admin login");
r = await call("/admin/data", { headers: { Cookie: fsD } }); ok(r.status === 200, "driver view works");
r = await call("/admin/settings?driver=van", J("POST", { brand: "X" }, { Cookie: fsD })); st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='van'").get().data); ok(st.brand !== "X", "cannot edit another driver with ?driver=");
const fsH = await loginAt("/door-x7k2p9q4", "Uadmin");
r = await call("/admin/whoami", { headers: { Cookie: fsH } }); j = await r.json(); ok(j.role === "admin", "admin via hidden entry is admin");
r = await call("/admin/drivers", { headers: { Cookie: fsH } }); ok(r.status === 200, "hidden-entry admin sees the driver list");
// 非管理者走隱藏入口：照一般權限
r = await call("/door-x7k2p9q4"); ok(r.status === 302 && r.headers.get("Location").startsWith("https://access.line.me/"), "hidden entry starts LINE login");
const fsN = await loginAt("/door-x7k2p9q4", "Unobody"); ok(fsN === null, "account without rights still denied");
r = await call("/door-x7k2p9q5"); ok(r.status !== 302, "other paths do nothing special");
r = await call("/admin"); html = await r.text(); ok(!html.includes("door-x7k2p9q4") && !html.includes("管理者入口"), "admin page does not reveal the hidden entry");
r = await call("/admin/whoami"); j = await r.json(); ok(!JSON.stringify(j).includes("door"), "whoami does not reveal it");
ok(html.includes("還沒開通") && html.includes("申請免費試用") && html.includes("contactLink"), "login page has help text and contact link");
env.SITE_CONTACT_URL = "https://line.me/R/ti/p/@example"; r = await call("/admin/whoami"); j = await r.json(); ok(j.contact === "https://line.me/R/ti/p/@example", "contact link comes from SITE_CONTACT_URL");
env.ADMIN_PATH = "/admin-secret1"; r = await call("/admin/drivers", { headers: { Cookie: fsA } }); ok(r.status === 200, "ADMIN_PATH under /admin is ignored (old behaviour)");
delete env.ADMIN_PATH;
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); ok(r.status === 200, "without ADMIN_PATH admins work as before");

console.log(fails ? fails + " FAILED" : "ALL PASSED"); fs.unlinkSync(path.join(here, ".worker9.mjs")); process.exit(fails ? 1 : 0);
