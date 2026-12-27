// 第三階段做法 D（平台共用 LIFF、代設定）本機測試：node tests/test_stageD.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker5.mjs"));
const worker = (await import("./.worker5.mjs")).default;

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
const env = { BOOKINGS: new KV(), DB: db, DATA_MODE: "d1", SHARED_LOGIN_CHANNEL_ID: "2099999999", SHARED_LIFF_ID: "2099999999-Shared1", SECRETS_KEY: key, LINE_TOKEN: "FELIX-ENV-TOKEN", ADMIN_KEY: "secret", ADMIN_LOGIN_CHANNEL_ID: "ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET: "s", ADMIN_LINE_USER_IDS: "Uadmin" };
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
let r, j, html;
// ---- 共用 LIFF 設定 ----
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); j = await r.json();
ok(j.sharedLiff && j.sharedLiff.liffId === "2099999999-Shared1", "admin list shows shared LIFF config");
// 新司機 lee 只填推播 token（做法 D）
await call("/admin/drivers", J("POST", { id: "lee", brand: "李大哥計程車" }, { Cookie: fsA }));
r = await call("/admin/drivers/lee/line", J("POST", { messagingToken: "LEE-TOKEN", channelSecret: "leesecret0000" }, { Cookie: fsA })); ok(r.status === 200, "save only token + secret for lee");
await call("/admin/drivers/lee/accounts", J("POST", { lineUserId: "U" + "c".repeat(32) }, { Cookie: fsA }));
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); j = await r.json(); let lee = j.drivers.find(d => d.id === "lee");
ok(lee.missing.length === 0 && j.queue.find(q => q.id === "lee").ready, "with shared LIFF, token + account is enough to be ready");
ok(lee.menuLink === "https://liff.line.me/2099999999-Shared1/lee", "menu link uses shared LIFF + driver id");
await call("/admin/drivers/lee/status", J("POST", { status: "active" }, { Cookie: fsA }));
r = await call("/d/lee/"); html = await r.text();
ok(html.includes('const LIFF_ID = "2099999999-Shared1";') && html.includes('const API="/d/lee";') && html.includes("李大哥計程車"), "lee form uses shared LIFF, own API and brand");
// 客人：平台頻道的 token 才能用
r = await book("lee", { ...base, datetime: tw(2, "09:00") }, "Uplat1", "2013437791"); ok(r.status === 401, "felix-channel token rejected at shared-LIFF driver");
r = await book("lee", { ...base, datetime: tw(2, "09:00") }, "Uplat1", "2099999999"); j = await r.json(); ok(r.status === 200, "shared-channel token accepted at lee");
await Promise.all(waits);
const recv = calls.find(c => c.url.endsWith("/message/push") && c.tok === "LEE-TOKEN");
ok(recv && JSON.parse(recv.body).to === "Uplat1", "received push goes from lee's OA token to the shared-provider userId");
ok(db.db.prepare("SELECT driver_id FROM bookings WHERE id=?").get(j.id).driver_id === "lee", "booking stored under lee");
// 同一位客人在 felix（舊 LIFF）仍是 felix 頻道
r = await call("/d/felix/"); html = await r.text(); ok(html.includes('const LIFF_ID = "2013437791-xZNCtVXy";'), "felix keeps its own LIFF while fallback on");
// 自己有 LIFF 的司機照舊用自己的
await call("/admin/drivers", J("POST", { id: "wang", brand: "王" }, { Cookie: fsA }));
await call("/admin/drivers/wang/line", J("POST", { loginChannelId: "2000000001", liffId: "2000000001-AbCdEf", messagingToken: "W" }, { Cookie: fsA }));
await call("/admin/drivers/wang/status", J("POST", { status: "active" }, { Cookie: fsA }));
r = await call("/d/wang/"); html = await r.text(); ok(html.includes('const LIFF_ID = "2000000001-AbCdEf";'), "driver with own LIFF keeps it");
r = await book("wang", { ...base, datetime: tw(2, "09:00") }, "Uw", "2099999999"); ok(r.status === 401, "shared token not accepted for own-LIFF driver");

// ---- 共用 LIFF 入口轉址 ----
const loc = async p => { const x = await call(p, { redirect: "manual" }); return [x.status, x.headers.get("Location")]; };
let [s, l] = await loc("/d?liff.state=" + encodeURIComponent("/lee?tab=mine")); ok(s === 302 && l === "/d/lee/?tab=mine", "/d?liff.state=/lee?tab=mine -> /d/lee/?tab=mine (" + l + ")");
[s, l] = await loc("/d/?liff.state=" + encodeURIComponent("lee") + "&type=airport"); ok(s === 302 && l === "/d/lee/?type=airport", "liff.state without slash + extra query merged");
[s, l] = await loc("/d?liff.state=" + encodeURIComponent("/Bad_ID")); ok(s === 404, "bad driver id in liff.state -> 404 page");
[s, l] = await loc("/d"); ok(s === 404, "/d without state -> help page");
[s, l] = await loc("/d//lee/"); ok(s === 301 && l === "/d/lee/", "double slash collapsed (" + l + ")");
[s, l] = await loc("/d/lee?type=hsr"); ok(s === 301 && l === "/d/lee/?type=hsr", "301 keeps query");
r = await call("/d/lee/?tab=mine"); html = await r.text(); ok(html.includes('wantMine=sp.get("tab")==="mine"'), "form supports ?tab=mine");

// ---- 驗證 token、圖文選單 ----
r = await call("/admin/drivers/lee/oa-check", J("POST", {}, { Cookie: fsA })); j = await r.json();
ok(r.status === 200 && j.name === "李大哥計程車" && j.basicId === "@123lee", "oa-check returns OA name and basic id");
await call("/admin/drivers/wang/line", J("POST", { messagingToken: "BAD-TOKEN" }, { Cookie: fsA }));
r = await call("/admin/drivers/wang/oa-check", J("POST", {}, { Cookie: fsA })); ok(r.status === 400, "invalid token -> 400");
await call("/admin/drivers", J("POST", { id: "notoken", brand: "x" }, { Cookie: fsA }));
r = await call("/admin/drivers/notoken/richmenu", J("POST", {}, { Cookie: fsA })); ok(r.status === 400, "no token -> cannot set rich menu");
calls.length = 0;
r = await call("/admin/drivers/lee/richmenu", J("POST", {}, { Cookie: fsA })); j = await r.json();
const create = calls.find(c => c.url.endsWith("/v2/bot/richmenu") && c.method === "POST"); const menu = create && JSON.parse(create.body);
ok(r.status === 200 && j.richMenuId === "richmenu-1", "rich menu created");
ok(menu && menu.areas[0].action.uri === "https://liff.line.me/2099999999-Shared1/lee" && menu.areas[1].action.uri === "https://liff.line.me/2099999999-Shared1/lee?tab=mine", "menu buttons link to shared LIFF (book / mine)");
const up = calls.find(c => c.url.includes("api-data.line.me/v2/bot/richmenu/richmenu-1/content"));
ok(up && up.type === "image/png" && up.body.length > 1000 && up.body[0] === 0x89, "menu image uploaded as PNG");
ok(calls.some(c => c.url.endsWith("/v2/bot/user/all/richmenu/richmenu-1") && c.method === "POST"), "set as default rich menu");
calls.length = 0;
r = await call("/admin/drivers/lee/richmenu", J("POST", {}, { Cookie: fsA }));
ok(calls.some(c => c.method === "DELETE" && c.url.endsWith("/richmenu/richmenu-1")), "re-run deletes only the menu the platform made before");
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); j = await r.json(); lee = j.drivers.find(d => d.id === "lee");
ok(lee.oa.name === "李大哥計程車" && lee.oa.richMenu === true, "list shows OA name and menu status");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action IN ('driver_oa_check','driver_richmenu') AND driver_id='lee'").get().n === 3, "oa-check / richmenu audited");
// 司機不能用
const fsL = await login("U" + "c".repeat(32));
r = await call("/admin/drivers/lee/richmenu", J("POST", {}, { Cookie: fsL })); ok(r.status === 403, "driver cannot set rich menu");
r = await call("/admin/drivers/lee/oa-check", J("POST", {}, { Cookie: fsL })); ok(r.status === 403, "driver cannot run oa-check");

// ---- 共用 LIFF 變數格式錯誤就當沒設 ----
env.SHARED_LIFF_ID = "javascript:alert(1)";
r = await call("/d/lee/"); html = await r.text(); ok(html.includes('const LIFF_ID = "";'), "bad SHARED_LIFF_ID ignored");
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); j = await r.json(); ok(j.sharedLiff === null && j.drivers.find(d => d.id === "lee").missing.includes("LIFF／Login 頻道"), "without shared LIFF, lee shows LIFF missing");

fs.rmSync(path.join(here, ".worker5.mjs"));
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
