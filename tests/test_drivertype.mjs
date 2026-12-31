// 司機類型（小黃／多元）本機測試：node tests/test_drivertype.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker8.mjs"));
const worker = (await import("./.worker8.mjs")).default;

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


const fsA = await login("Uadmin");
let r, j, html;
const FARE = h => JSON.parse(h.match(/const FARE=\(\(\)=>\{try\{return (.*?)\}catch/)[1]);
const flush = async () => { await Promise.all(waits.splice(0)); };
const pushes = () => calls.filter(c => c.url.endsWith("/message/push")).map(c => JSON.parse(c.body));
const textOf = m => JSON.stringify(m);

// ---- Felix：國通車隊多元（舊預設） ----
r = await call("/d/felix/"); html = await r.text(); let f = FARE(html);
ok(f.type === "multi" && f.fare === "車資：依國通車隊規定收費", "felix form: multi, fare follows 國通車隊");
ok(f.call === "", "felix without driver number: no call-the-fleet note yet");
r = await call("/admin/drivers?q=felix", { headers: { Cookie: fsA } }); j = await r.json();
ok(j.drivers[0].driverType === "multi" && j.drivers[0].fleet === "國通" && j.drivers[0].missing.includes("車隊叫車電話與駕駛編號"), "driver list: felix multi, missing driver number flagged");
r = await call("/admin/settings?driver=felix", J("POST", { driverNo: "5445", plate: "TDX-1234" }, { Cookie: fsA })); ok(r.status === 200, "admin fills felix driver number and plate");
r = await call("/d/felix/"); f = FARE(await r.text());
ok(f.call.includes("國通車隊叫車電話") && f.call.includes("指定駕駛編號"), "felix form now tells customer about calling the fleet");
r = await book("felix", { ...base, datetime: tw(2, "10:00") }, "Uf1", "2013437791"); j = await r.json(); ok(r.status === 200, "felix booking");
calls.length = 0;
r = await call("/admin/bookings/" + j.id + "/status?driver=felix", J("POST", { status: "confirmed" }, { Cookie: fsA })); ok(r.status === 200, "felix confirms");
await flush();
let msg = pushes().find(m => m.messages[0].type === "flex"); let t = msg ? textOf(msg) : "";
ok(t.includes("Felix Taxi 已確認接單 🚕✨\\n剩最後一步，完成正式派單 👇"), "multi confirm: old title with last step");
ok(t.includes("👇 請按下方綠色按鈕，撥打國通派遣平台，告訴客服指定駕駛編號，完成正式派單"), "multi confirm: call 國通 dispatch text (same as old version)");
ok(t.includes("叫車電話：0800-058-383\\n叫車電話：04-2375-8383"), "multi confirm: both fleet phones");
ok(t.includes('"text":"指定駕駛編號"') && t.includes('"text":"5445"') && t.includes("車牌 TDX-1234"), "multi confirm: driver number box with plate");
ok(t.includes('"uri":"tel:0423758383"') && t.includes("📞 現在就撥 04-2375-8383"), "mobile customer: call button dials the mobile-friendly number");
ok(t.includes("（免付費 0800-058-383 限市話撥打）"), "toll-free note for mobile customer");
ok(t.includes("透過合法車隊系統正式派單，不僅能留下完整的乘車紀錄 📋，還享有高額乘客險保障 🛡️，對您的搭車安全更有保障，謝謝您！🙏"), "multi confirm: old warm reminder text");
ok(t.includes("車資：依國通車隊規定收費") && t.includes("日期時間：" + tw(2, "10:00")), "multi confirm: booking details with fare line");
ok(msg && msg.messages[0].altText.includes("請進線國通指定駕駛編號 5445"), "multi confirm alt text");
ok(t.includes('"text":"車牌 TDX-1234","align":"center","color":"#E53935"'), "multi confirm: plate in red");
ok(t.includes('"text":"🚗 車輛"') && t.includes("白色 Corolla Cross 油電車"), "multi confirm: vehicle section with color/model after booking details");
// 進線提醒可以關掉
r = await call("/admin/settings?driver=felix", J("POST", { callStep: false }, { Cookie: fsA })); ok(r.status === 200, "turn off call-the-fleet note");
r = await call("/d/felix/"); f = FARE(await r.text()); ok(f.call === "" && f.fare === "車資：依國通車隊規定收費", "call note off: form shows fare only");
r = await book("felix", { ...base, datetime: tw(2, "14:00") }, "Uf1", "2013437791"); j = await r.json(); calls.length = 0;
await call("/admin/bookings/" + j.id + "/status?driver=felix", J("POST", { status: "confirmed" }, { Cookie: fsA })); await flush();
t = textOf(pushes().find(m => m.messages[0].type === "flex") || {}); ok(!t.includes("剩最後一步") && t.includes("車資：依國通車隊規定收費"), "call note off: plain confirm with fare");
r = await call("/admin/settings?driver=felix", J("POST", { callStep: true }, { Cookie: fsA })); r = await call("/d/felix/"); f = FARE(await r.text()); ok(f.call !== "", "call note back on");

// ---- 取消訊息與確定單同規格（2026-12-30）----
r = await book("felix", { ...base, datetime: tw(2, "16:00") }, "Uf1", "2013437791"); j = await r.json(); const cancelId = j.id; calls.length = 0;
cust = { uid: "Uf1", channel: "2013437791" };
r = await call("/d/felix/bookings/" + cancelId + "/cancel", { method: "POST", headers: { Authorization: "Bearer t" } }); j = await r.json();
ok(r.status === 200 && j.notified === true, "cancel: notified by push");
t = textOf(pushes().find(m => m.messages[0].type === "flex") || {});
ok(t.includes("Felix Taxi 已取消預約"), "cancel card: cancel title");
ok(t.includes("長程接送") && t.includes("日期時間：" + tw(2, "16:00")) && t.includes("上車地址：台中市西屯區") && t.includes("目的地：彰化"), "cancel card: same detail fields as confirm");
ok(t.includes("人數：2 人　行李：1 件") && t.includes("車資：依國通車隊規定收費"), "cancel card: people/bags/fare");
ok(t.includes("暖心提醒") && t.includes("No-Show") && t.includes("不會派車"), "cancel card: warm reminder + cancel rule");
ok(!t.includes(cancelId) && !(j.text || "").includes(cancelId), "cancel: no internal booking code shown");
ok((j.text || "").includes("已取消預約") && (j.text || "").includes("日期時間：" + tw(2, "16:00")), "cancel fallback text: same layout");
ok(t.includes('"text":"🚗 車輛"') && t.includes('"text":"車牌 TDX-1234","align":"center","color":"#E53935"') && t.includes("白色 Corolla Cross 油電車"), "cancel card: vehicle section same as confirm");
ok((j.text || "").includes("🚗 車輛\n車牌：TDX-1234\n車型：Corolla Cross 油電車\n車色：白色"), "cancel fallback text: vehicle lines");

// ---- 取消凍結門檻司機可設定（2026-12-30）----
r = await call("/admin/data?driver=felix", { headers: { Cookie: fsA } }); j = await r.json();
ok(j.settings.cancelLimit === 3 && j.settings.freezeDays === 14, "cancel rule defaults 3 times / 14 days");
r = await call("/admin/settings?driver=felix", J("POST", { cancelLimit: 21 }, { Cookie: fsA })); ok(r.status === 400, "cancel limit over 20 rejected");
r = await call("/admin/settings?driver=felix", J("POST", { freezeDays: 366 }, { Cookie: fsA })); ok(r.status === 400, "freeze days over 365 rejected");
r = await call("/admin/settings?driver=felix", J("POST", { cancelLimit: 2.5 }, { Cookie: fsA })); ok(r.status === 400, "non-integer cancel limit rejected");
r = await call("/admin/settings?driver=felix", J("POST", { cancelLimit: 2, freezeDays: 7 }, { Cookie: fsA })); ok(r.status === 200, "driver sets cancel rule 2 times / 7 days");
for (const hm of ["10:00", "14:00"]) { r = await book("felix", { ...base, datetime: tw(3, hm) }, "Ufreeze", "2013437791"); j = await r.json();
  cust = { uid: "Ufreeze", channel: "2013437791" }; calls.length = 0;
  r = await call("/d/felix/bookings/" + j.id + "/cancel", { method: "POST", headers: { Authorization: "Bearer t" } }); }
t = textOf(pushes()); ok(t.includes("取消次數已達 2 次") && t.includes("凍結 7 天"), "freeze message uses driver settings");
r = await book("felix", { ...base, datetime: tw(4, "10:00") }, "Ufreeze", "2013437791"); ok(r.status === 403, "frozen customer cannot book");
r = await call("/admin/settings?driver=felix", J("POST", { cancelLimit: 0, freezeDays: 14 }, { Cookie: fsA })); ok(r.status === 200, "driver turns freeze off with 0");
for (const hm of ["10:00", "14:00", "16:00"]) { r = await book("felix", { ...base, datetime: tw(5, hm) }, "UnoFreeze", "2013437791"); j = await r.json();
  cust = { uid: "UnoFreeze", channel: "2013437791" }; calls.length = 0;
  r = await call("/d/felix/bookings/" + j.id + "/cancel", { method: "POST", headers: { Authorization: "Bearer t" } }); }
ok(!textOf(pushes()).includes("暫時凍結"), "cancelLimit 0: no freeze after 3 cancels");
r = await book("felix", { ...base, datetime: tw(6, "10:00") }, "UnoFreeze", "2013437791"); ok(r.status === 200, "cancelLimit 0: still can book");
await call("/admin/settings?driver=felix", J("POST", { cancelLimit: 3, freezeDays: 14 }, { Cookie: fsA }));

// ---- 出發前幾分鐘內不能系統取消，司機可設定（2026-12-30）；設 0 = 隨時可取消 ----
r = await call("/admin/data?driver=felix", { headers: { Cookie: fsA } }); j = await r.json();
ok(j.settings.cancelCutoffMin === 30, "cancel cutoff default 30 min");
r = await call("/admin/settings?driver=felix", J("POST", { cancelCutoffMin: 1441 }, { Cookie: fsA })); ok(r.status === 400, "cancel cutoff over 1440 rejected");
r = await call("/admin/settings?driver=felix", J("POST", { cancelCutoffMin: 1.5 }, { Cookie: fsA })); ok(r.status === 400, "non-integer cancel cutoff rejected");
r = await call("/admin/settings?driver=felix", J("POST", { cancelCutoffMin: -1 }, { Cookie: fsA })); ok(r.status === 400, "negative cancel cutoff rejected");
const soon = mins => new Date(Date.now() + 8 * 3600e3 + mins * 60000).toISOString().slice(0, 16).replace("T", " ");
await call("/admin/settings?driver=felix", J("POST", { start: "00:00", end: "23:59", cancelCutoffMin: 60 }, { Cookie: fsA }));
calls.length = 0;
r = await book("felix", { ...base, datetime: soon(20) }, "Ucutoff", "2013437791"); j = await r.json(); ok(r.status === 200, "cutoff test booking");
const cutId0 = j.id; calls.length = 0;
await call("/admin/bookings/" + cutId0 + "/status?driver=felix", J("POST", { status: "confirmed" }, { Cookie: fsA })); await flush(); t = textOf(pushes());
ok(t.includes("出發前 60 分鐘以上於系統取消") && t.includes("60 分鐘內請直接致電司機"), "confirm card cancel rule uses driver cutoff 60");
const cutId = cutId0;
cust = { uid: "Ucutoff", channel: "2013437791" };
r = await call("/d/felix/bookings/" + cutId + "/cancel", { method: "POST", headers: { Authorization: "Bearer <redacted>" } }); j = await r.json();
ok(r.status === 403 && j.error === "too_late" && (j.message || "").includes("不到 60 分鐘"), "within 60 min: system cancel blocked with actual minutes");
await call("/admin/settings?driver=felix", J("POST", { cancelCutoffMin: 0 }, { Cookie: fsA }));
calls.length = 0;
r = await call("/d/felix/bookings/" + cutId + "/cancel", { method: "POST", headers: { Authorization: "Bearer <redacted>" } }); j = await r.json();
ok(r.status === 200, "cutoff 0: cancel anytime before departure");
await flush(); t = textOf(pushes()) + (j.text || "");
ok(t.includes("如需取消，請於出發前於系統取消") && !t.includes("0 分鐘"), "cutoff 0: cancel card wording without 0 minutes");
await call("/admin/settings?driver=felix", J("POST", { cancelCutoffMin: 10 }, { Cookie: fsA }));
r = await book("felix", { ...base, datetime: soon(25) }, "Ucutoff", "2013437791"); j = await r.json();
cust = { uid: "Ucutoff", channel: "2013437791" };
r = await call("/d/felix/bookings/" + j.id + "/cancel", { method: "POST", headers: { Authorization: "Bearer <redacted>" } });
ok(r.status === 200, "outside cutoff 10 min: cancel allowed");
await call("/admin/settings?driver=felix", J("POST", { start: "05:30", end: "21:00", cancelCutoffMin: 30 }, { Cookie: fsA }));

// ---- 小黃 ----
r = await call("/admin/drivers", J("POST", { id: "yellow", brand: "阿明小黃", city: "台中", driverType: "taxi" }, { Cookie: fsA })); ok(r.status === 200, "admin creates a taxi driver");
ok(JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='yellow'").get().data).driverType === "taxi", "driver type saved");
await call("/admin/drivers/yellow/line", J("POST", { messagingToken: "LEE-TOKEN", channelSecret: "leesecret0000" }, { Cookie: fsA }));
await call("/admin/drivers/yellow/status", J("POST", { status: "active" }, { Cookie: fsA }));
await call("/admin/settings?driver=yellow", J("POST", { plate: "ABC-0001" }, { Cookie: fsA }));
r = await call("/d/yellow/"); f = FARE(await r.text());
ok(f.type === "taxi" && f.fare === "車資：依計費表（跳錶）收費" && f.call === "", "taxi form: meter fare, no fleet call");
r = await book("yellow", { ...base, datetime: tw(3, "10:00") }, "Uy1", "2099999999"); j = await r.json(); ok(r.status === 200, "taxi booking");
calls.length = 0;
await call("/admin/bookings/" + j.id + "/status?driver=yellow", J("POST", { status: "confirmed" }, { Cookie: fsA })); await flush();
t = textOf(pushes().find(m => m.messages[0].type === "flex") || {});
ok(t.includes("阿明小黃 已確認接單 🚕✨") && !t.includes("剩最後一步") && !t.includes("指定駕駛編號"), "taxi confirm: no fleet call step");
ok(t.includes("車資：依計費表（跳錶）收費"), "taxi confirm: meter fare line");
ok(t.includes('"text":"車牌 ABC-0001","align":"center","color":"#E53935"'), "taxi confirm: plate in red too");
ok(t.includes('"text":"🚗 車輛"') && !t.includes("Corolla Cross"), "taxi confirm: vehicle section, unfilled color/model not shown");
r = await call("/admin/drivers/export?type=taxi", { headers: { Cookie: fsA } }); let csv = await r.text();
ok(csv.includes("類型") && csv.includes("阿明小黃") && csv.includes("小黃") && !csv.includes("Felix Taxi"), "CSV filtered by type, with type column");
r = await call("/admin/drivers?type=multi", { headers: { Cookie: fsA } }); j = await r.json(); ok(j.drivers.every(d => d.driverType === "multi") && j.drivers.some(d => d.id === "felix"), "filter multi");

// ---- 未設定類型 ----
await call("/admin/drivers", J("POST", { id: "plain", brand: "沒設類型", city: "台中" }, { Cookie: fsA }));
r = await call("/admin/drivers?type=none", { headers: { Cookie: fsA } }); j = await r.json(); ok(j.drivers.length === 1 && j.drivers[0].id === "plain", "filter unset type");
r = await call("/admin/settings?driver=plain", J("POST", { driverType: "white" }, { Cookie: fsA })); ok(r.status === 400, "bad driver type rejected");
r = await call("/admin/drivers", J("POST", { id: "bad1", brand: "x", driverType: "white" }, { Cookie: fsA })); ok(r.status === 400, "create with bad type rejected");
r = await call("/admin/settings?driver=plain", J("POST", { driverType: "multi", fleet: "大都會" }, { Cookie: fsA })); ok(r.status === 200, "admin sets multi with fleet");
r = await call("/admin/settings?driver=plain", J("POST", { reset: true }, { Cookie: fsA }));
let ps = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='plain'").get().data); ok(ps.driverType === "multi" && ps.fleet === "大都會", "reset keeps driver type and fleet");

// ---- 線上申請 ----
env.SIGNUP = "mock"; env.SITE_HOSTS = "x.test";
const app = { plan: "Lite", brand: "阿華多元", contact: "阿華", phone: "0933-111-222", city: "台中", lineId: "", note: "", website: "", agree: true };
r = await call("/signup/apply", J("POST", app)); j = await r.json(); ok(r.status === 400 && j.message.includes("司機類型"), "signup: driver type required");
r = await call("/signup/apply", J("POST", { ...app, driverType: "white" })); ok(r.status === 400, "signup: only taxi or multi");
r = await call("/signup/apply", J("POST", { ...app, driverType: "multi" })); j = await r.json(); ok(r.status === 400 && j.message.includes("車隊"), "signup: multi needs fleet name");
r = await call("/signup/apply", J("POST", { ...app, driverType: "multi", fleet: "國通" }, { "CF-Connecting-IP": "9.9.9.1" })); j = await r.json(); ok(r.status === 200, "signup: multi with fleet ok");
const sid = j.id;
r = await call("/signup/apply", J("POST", { ...app, phone: "0933-111-333", driverType: "taxi", fleet: "亂填" }, { "CF-Connecting-IP": "9.9.9.2" })); ok(r.status === 200, "signup: taxi ok");
r = await call("/admin/signups", { headers: { Cookie: fsA } }); j = await r.json();
let a1 = j.signups.find(x => x.id === sid), a2 = j.signups.find(x => x.phone === "0933-111-333");
ok(a1.driverType === "multi" && a1.fleet === "國通" && a2.driverType === "taxi" && a2.fleet === "", "admin sees type and fleet (taxi fleet dropped)");
r = await call("/admin/signups/" + sid + "/create", J("POST", { driverId: "ahua" }, { Cookie: fsA })); ok(r.status === 200, "create driver from signup");
ps = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='ahua'").get().data); ok(ps.driverType === "multi" && ps.fleet === "國通", "type and fleet carried into driver settings");
r = await call("/signup"); html = await r.text(); ok(html.includes('name="dtype" value="taxi"') && html.includes('name="dtype" value="multi"') && html.includes("可以讓客人指定司機"), "signup page has driver type and reminder");
// 資料表還沒加欄位：申請不中斷，類型寫進備註
db.db.exec("ALTER TABLE signup_applications DROP COLUMN fleet"); db.db.exec("ALTER TABLE signup_applications DROP COLUMN driver_type");
r = await call("/signup/apply", J("POST", { ...app, phone: "0933-111-444", driverType: "multi", fleet: "台灣大車隊" }, { "CF-Connecting-IP": "9.9.9.3" })); ok(r.status === 200, "signup still works before migration");
ok(db.db.prepare("SELECT note FROM signup_applications WHERE phone_digits='0933111444'").get().note.startsWith("［多元・台灣大車隊］"), "type kept in note before migration");
r = await call("/admin/signups", { headers: { Cookie: fsA } }); ok(r.status === 200, "signup list still works before migration");
// 官網
r = await call("/", { headers: { Host: "x.test" } }); html = await r.text(); ok(html.includes("哪些司機可以申請") && html.includes("可指定司機車隊的多元計程車司機"), "site explains who can apply");

console.log(fails ? fails + " FAILED" : "ALL PASSED"); fs.unlinkSync(path.join(here, ".worker8.mjs")); process.exit(fails ? 1 : 0);
