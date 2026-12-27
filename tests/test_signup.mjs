// 線上申請（免費試用 3 個月）與模擬付款本機測試：node tests/test_signup.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker7.mjs"));
const worker = (await import("./.worker7.mjs")).default;
class KV { constructor(){ this.m = new Map(); } async get(k){ return this.m.has(k) ? this.m.get(k) : null; } async put(k,v){ this.m.set(k, v); } async delete(k){ this.m.delete(k); } }
class D1 {
  constructor(){ this.db = new DatabaseSync(":memory:"); }
  exec(sql){ this.db.exec(sql); }
  prepare(sql){ const self = this; const mk = (args) => ({ bind: (...a) => mk(a),
    _run(kind){ const st = self.db.prepare(sql);
      if (kind === "first") { const r = st.get(...args); return r ? { ...r } : null; }
      if (kind === "all") return { results: st.all(...args).map(r => ({ ...r })), success: true, meta: {} };
      const info = st.run(...args); return { success: true, meta: { changes: Number(info.changes) }, results: [] }; },
    async first(){ return this._run("first"); }, async all(){ return this._run("all"); }, async run(){ return this._run("run"); },
    _batch(){ return /^\s*select/i.test(sql) ? this._run("all") : this._run("run"); } }); return mk([]); }
  async batch(stmts){ this.db.exec("BEGIN"); try { const r = stmts.map(s => s._batch()); this.db.exec("COMMIT"); return r; } catch (e) { this.db.exec("ROLLBACK"); throw e; } }
}
let adminSub = "Uadmin", expNonce = "";
globalThis.fetch = async (url, opt = {}) => { const u = String(url);
  if (u.includes("/oauth2/v2.1/verify")) { const p = new URLSearchParams(opt.body); return p.get("nonce") === expNonce ? new Response(JSON.stringify({ sub: adminSub, name: "A" })) : new Response("{}", { status: 400 }); }
  if (u.includes("/oauth2/v2.1/token")) return new Response(JSON.stringify({ id_token: "idt" }));
  throw new Error("unexpected fetch " + u); };
const db = new D1(); db.exec(fs.readFileSync(path.join(here, "..", "schema.sql"), "utf8"));
const env = { BOOKINGS: new KV(), DB: db, DATA_MODE: "d1", SIGNUP: "mock", ADMIN_LOGIN_CHANNEL_ID: "ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET: "s", ADMIN_LINE_USER_IDS: "Uadmin" };
const ctx = { waitUntil(){} }; const B = "https://driver.mirai.tw";
const call = (p, opt = {}, e = env) => worker.fetch(new Request(B + p, opt), e, ctx);
const J = (method, body, extra = {}) => ({ method, headers: { "Content-Type": "application/json", ...extra }, body: JSON.stringify(body) });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
async function login(sub){ adminSub = sub; let r = await call("/admin/login"); const q = new URL(r.headers.get("Location")).searchParams; expNonce = q.get("nonce");
  r = await call("/admin/callback?code=c&state=" + q.get("state"), { headers: { Cookie: r.headers.get("Set-Cookie").split(";")[0] } });
  const m = (r.headers.get("Set-Cookie") || "").match(/fs=[0-9a-f]+/); return m ? m[0] : null; }
const twToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
function addMonths(ymd, n){ const [y,m,d] = ymd.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1 + n, 1)); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); t.setUTCDate(Math.min(d, last)); return t.toISOString().slice(0, 10); }
const good = { plan: "Plus", brand: "阿明多元計程車", contact: "阿明", phone: "0912-345-678", city: "台中", lineId: "aming", note: "想試試看", website: "", agree: true };
let r, j, h;

// ---- 沒開 SIGNUP ----
const off = { ...env, SIGNUP: "" };
r = await call("/signup", {}, off); ok(r.status === 404 && (await r.text()).includes("還沒開放"), "SIGNUP 沒開：/signup 顯示還沒開放");
r = await call("/signup/apply", J("POST", good), off); ok(r.status === 404, "SIGNUP 沒開：不能送申請");
r = await worker.fetch(new Request("https://felix-booking-api.kevincsl.workers.dev/signup"), env, ctx); ok(r.status === 404, "舊 workers.dev 網址沒有申請頁");

// ---- 申請頁 ----
r = await call("/signup"); h = await r.text();
ok(r.status === 200 && h.includes("申請免費試用") && h.includes('"id":"Plus","limit":299') && !h.includes('"price"') && h.includes("即將公布") && h.includes("TRIAL=3") && !h.includes("__PLANS__"), "/signup 有方案名額、不顯示價格、試用 3 個月");
ok(h.includes("Messaging API") && h.includes("不能再接其他預約系統") && h.includes("noindex"), "申請頁有 Provider 說明、不給搜尋引擎收錄");

// ---- 送申請：檢查 ----
for (const [bad, why] of [[{ plan: "Gold" }, "方案"], [{ brand: "a" }, "品牌"], [{ contact: "" }, "稱呼"], [{ phone: "123" }, "手機"], [{ phone: "09<script>" }, "手機格式"], [{ agree: false }, "勾選"]]) {
  r = await call("/signup/apply", J("POST", { ...good, ...bad })); ok(r.status === 400, "擋掉不合格的申請：" + why); }
r = await call("/signup/apply", J("POST", good, { Origin: "https://evil.test" })); ok(r.status === 403, "別的網站送來的申請擋掉");
r = await call("/signup/apply", J("POST", { ...good, website: "http://spam" })); j = await r.json();
ok(r.status === 200 && db.db.prepare("SELECT COUNT(*) n FROM signup_applications").get().n === 0, "機器人欄位有填：假裝成功但不寫入");
r = await call("/signup/apply", J("POST", good, { "CF-Connecting-IP": "1.1.1.1" })); j = await r.json();
ok(r.status === 200 && /^S\d{6}-[0-9A-F]{6}$/.test(j.id) && j.trialMonths === 3, "送出申請，拿到申請編號");
const appId = j.id;
const row = db.db.prepare("SELECT * FROM signup_applications WHERE id=?").get(appId);
ok(row && row.status === "new" && row.phone_digits === "0912345678" && row.brand === "阿明多元計程車", "申請存進 D1");
r = await call("/signup/apply", J("POST", { ...good, brand: "阿明再一次" }, { "CF-Connecting-IP": "1.1.1.1" })); j = await r.json();
ok(j.id === appId && db.db.prepare("SELECT COUNT(*) n FROM signup_applications").get().n === 1, "同一支手機 24 小時內重送，沿用同一筆");
for (let i = 0; i < 5; i++) r = await call("/signup/apply", J("POST", { ...good, phone: "091100000" + i }, { "CF-Connecting-IP": "2.2.2.2" }));
r = await call("/signup/apply", J("POST", { ...good, phone: "0911999999" }, { "CF-Connecting-IP": "2.2.2.2" })); ok(r.status === 429, "同一個 IP 一小時超過 5 筆就擋");
const spamIds = db.db.prepare("SELECT id FROM signup_applications WHERE phone LIKE '091100000%'").all().map(x => x.id);

// ---- 管理者：清單、建立司機、不受理 ----
r = await call("/admin/signups"); ok(r.status === 401, "沒登入看不到申請");
const fsA = await login("Uadmin");
r = await call("/admin/signups", { headers: { Cookie: fsA } }); j = await r.json();
ok(r.status === 200 && j.open === 6 && j.signups.some(s => s.id === appId && s.lineId === "aming") && j.mode === "mock" && j.payment === "mock", "管理者看到申請清單");
r = await call("/admin/drivers", { headers: { Cookie: fsA } }); j = await r.json(); ok(j.signup === "mock" && j.payment === "mock", "司機清單回傳申請與付款模式");
r = await call("/admin/signups/" + appId + "/create", J("POST", { driverId: "Bad ID" }, { Cookie: fsA })); ok(r.status === 400, "代號不合格擋掉");
r = await call("/admin/signups/" + appId + "/create", J("POST", { driverId: "felix" }, { Cookie: fsA })); ok(r.status === 409, "代號重複擋掉");
r = await call("/admin/signups/" + appId + "/create", J("POST", { driverId: "aming" }, { Cookie: fsA })); j = await r.json();
const trialEnd = addMonths(twToday(), 3);
ok(r.status === 200 && j.id === "aming" && j.expiresOn === trialEnd, "從申請建立司機，試用到 3 個月後（" + trialEnd + "）");
const d = db.db.prepare("SELECT status FROM drivers WHERE id='aming'").get(), st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='aming'").get().data), pf = db.db.prepare("SELECT * FROM driver_profile WHERE driver_id='aming'").get();
ok(d.status === "pending" && st.tier === "Plus" && st.brand === "阿明多元計程車", "新司機是待開通、Plus 等級、品牌帶入");
ok(pf.billing === "trial" && pf.expires_on === trialEnd && pf.phone === "0912-345-678" && pf.city === "台中" && pf.note.includes(appId) && pf.note.includes("aming"), "司機資料：試用、到期日、電話、城市、備註有申請編號");
ok(db.db.prepare("SELECT status,driver_id FROM signup_applications WHERE id=?").get(appId).driver_id === "aming", "申請標為已建立");
r = await call("/admin/signups/" + appId + "/create", J("POST", { driverId: "aming2" }, { Cookie: fsA })); ok(r.status === 409, "同一筆申請不能建兩次");
r = await call("/admin/signups/" + spamIds[0] + "/reject", J("POST", {}, { Cookie: fsA })); ok(r.status === 200 && db.db.prepare("SELECT status FROM signup_applications WHERE id=?").get(spamIds[0]).status === "rejected", "不受理");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action IN ('signup_create_driver','signup_reject')").get().n === 2, "建立與不受理都有操作紀錄");
db.db.prepare("INSERT INTO driver_accounts (line_user_id,driver_id,created_at) VALUES (?,?,?)").run("U" + "b".repeat(32), "aming", "x");
const fsD = await login("U" + "b".repeat(32));
r = await call("/admin/signups", { headers: { Cookie: fsD } }); ok(r.status === 403, "司機看不到申請清單");
r = await call("/admin/drivers/aming/paylink", J("POST", {}, { Cookie: fsD })); ok(r.status === 403, "司機不能產生付款連結");

// ---- 模擬付款 ----
r = await call("/admin/drivers/aming/paylink", J("POST", { months: 1 }, { Cookie: fsA })); j = await r.json();
ok(r.status === 200 && j.amount === 299 && j.plan === "Plus" && j.provider === "mock" && j.url.startsWith(B + "/pay/"), "產生付款連結（Plus 1 個月 299 元）");
const payUrl = new URL(j.url), payId = j.id;
r = await call(payUrl.pathname + "?t=wrong"); ok(r.status === 404, "付款連結 token 錯就找不到");
r = await call(payUrl.pathname + payUrl.search); h = await r.text(); ok(r.status === 200 && h.includes("NT$ 299") && h.includes("模擬付款成功") && h.includes("不會扣款"), "付款頁顯示金額與模擬按鈕");
r = await call(payUrl.pathname + "/mock", J("POST", { t: "wrong", result: "paid" })); ok(r.status === 404, "模擬付款 token 錯擋掉");
r = await call(payUrl.pathname + "/mock", J("POST", { t: payUrl.searchParams.get("t"), result: "paid" }, { Cookie: "" }), { ...env, SIGNUP: "" }); ok(r.status === 404 || r.status === 400, "關掉 SIGNUP 後不能模擬付款");
r = await call(payUrl.pathname + "/mock", J("POST", { t: payUrl.searchParams.get("t"), result: "paid" })); j = await r.json();
const pf2 = db.db.prepare("SELECT * FROM driver_profile WHERE driver_id='aming'").get();
ok(r.status === 200 && j.status === "paid" && pf2.billing === "paid" && pf2.expires_on === addMonths(trialEnd, 1), "模擬付款成功：繳費改已繳，到期日從試用到期再延 1 個月");
ok(db.db.prepare("SELECT status,provider_ref FROM payments WHERE id=?").get(payId).provider_ref.startsWith("MOCK-"), "付款紀錄標已付");
r = await call(payUrl.pathname + "/mock", J("POST", { t: payUrl.searchParams.get("t"), result: "paid" })); ok(r.status === 409, "同一筆不能付兩次");
r = await call("/admin/drivers/aming/paylink", J("POST", { months: 3, plan: "Pro" }, { Cookie: fsA })); j = await r.json(); const u2 = new URL(j.url);
ok(j.amount === 2097 && j.months === 3, "換 Pro 3 個月 2,097 元");
r = await call(u2.pathname + "/mock", J("POST", { t: u2.searchParams.get("t"), result: "failed" })); j = await r.json();
ok(j.status === "failed" && db.db.prepare("SELECT billing,expires_on FROM driver_profile WHERE driver_id='aming'").get().expires_on === addMonths(trialEnd, 1), "模擬付款失敗：到期日不變");
ok(JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='aming'").get().data).tier === "Plus", "付款失敗等級不變");
r = await call("/admin/drivers/aming/paylink", J("POST", {}, { Cookie: fsA }), { ...env, SIGNUP: "" }); ok(r.status === 400, "沒設付款方式不能產生付款連結");
r = await call("/pay/notify/ecpay", { method: "POST", body: "x" }); ok(r.status === 404, "真金流回呼還沒接（404）");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='payment_paid'").get().n === 1, "付款成功有操作紀錄");

// ---- 月底日期 ----
ok(addMonths("2026-11-30", 3) === "2027-02-28" && addMonths("2027-01-31", 1) === "2027-02-28", "月底加月份退到該月最後一天（測試自己的算法）");

fs.unlinkSync(path.join(here, ".worker7.mjs"));
console.log(fails ? `\n${fails} 項失敗` : "\n全部通過");
process.exit(fails ? 1 : 0);
