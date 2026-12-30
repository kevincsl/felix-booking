// 全國版（站點、班機號碼、牌照縣市）本機測試：node tests/test_national.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker7.mjs"));
const worker = (await import("./.worker7.mjs")).default;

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
const PL = h => JSON.parse(h.match(/const PL=\(\(\)=>\{try\{return (.*?)\}catch/)[1]);
const air = (dir, extra = {}) => ({ ...base, type: "機場接送", dir, address: "台南市東區", addressLabel: dir === "接機" ? "目的地地址" : "上車地址", dest: "", pin: "22.99,120.21", pinDest: "", ...extra });
const hsr = (dir, extra = {}) => ({ ...base, type: "高鐵接送", dir, address: "台南市東區", addressLabel: dir === "接站" ? "目的地地址" : "上車地址", dest: "", pin: "22.99,120.21", pinDest: "", ...extra });

// ---- Felix（沒設牌照縣市）：跟以前一樣只有台中 ----
r = await call("/d/felix/"); html = await r.text(); let pl = PL(html);
ok(pl.city === "臺中市" && pl.plateCity === "" && pl.hsr.map(x => x.id).join() === "h-tc" && pl.air.map(x => x.id).join() === "a-rmq", "felix form: Taichung only (unchanged)");
ok(pl.air[0].pin === "24.25383,120.59968" && pl.hsr[0].pin === "24.112129,120.616321", "felix keeps old Taichung coordinates");
r = await book("felix", air("送機", { pin: "24.16,120.64", datetime: tw(2, "08:00") }), "Uf1", "2013437791"); j = await r.json(); ok(r.status === 200, "felix airport booking without place still works (old form)");
ok(JSON.parse(db.db.prepare("SELECT extra FROM bookings WHERE id=?").get(j.id).extra).place === "a-rmq", "missing place defaults to driver's first airport");
r = await book("felix", air("接機", { pin: "24.16,120.64", datetime: tw(2, "12:00") }), "Uf1", "2013437791"); j = await r.json(); ok(r.status === 400 && j.message.includes("班機號碼"), "pickup without flight number rejected");
r = await book("felix", air("接機", { pin: "24.16,120.64", datetime: tw(2, "12:00"), flightNo: "br 61" }), "Uf1", "2013437791"); j = await r.json(); ok(r.status === 200, "pickup with flight number ok");
const felixPickup = j.id;
ok(JSON.parse(db.db.prepare("SELECT extra FROM bookings WHERE id=?").get(felixPickup).extra).flightNo === "BR61", "flight number normalized to BR61");
r = await book("felix", air("接機", { pin: "24.16,120.64", datetime: tw(2, "16:00"), flightNo: "東航123" }), "Uf1", "2013437791"); ok(r.status === 400, "bad flight number rejected");
r = await book("felix", air("接機", { pin: "24.16,120.64", datetime: tw(3, "12:00"), place: "a-tpe", flightNo: "BR61" }), "Uf1", "2013437791"); ok(r.status === 400, "airport outside driver's list rejected");

// ---- 新司機：台南 ----
await call("/admin/drivers", J("POST", { id: "tainan", brand: "台南小黃", city: "台南" }, { Cookie: fsA }));
let st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='tainan'").get().data);
ok(st.plateCity === "臺南市" && st.hsrStations.join() === "h-tn,h-cy,h-zy" && st.airports.join() === "a-tnn,a-khh", "create driver with city 台南 -> plate city 臺南市 and default stations");
await call("/admin/drivers/tainan/line", J("POST", { messagingToken: "LEE-TOKEN", channelSecret: "leesecret0000" }, { Cookie: fsA }));
await call("/admin/drivers/tainan/status", J("POST", { status: "active" }, { Cookie: fsA }));
r = await call("/d/tainan/"); html = await r.text(); pl = PL(html);
ok(pl.city === "臺南市" && pl.hsr[0].name === "高鐵台南站" && pl.air[0].name === "臺南機場" && pl.air.length === 2, "tainan form lists Tainan stations first");
ok(!html.includes("__PLACES__"), "places placeholder filled");
r = await book("tainan", hsr("送站", { datetime: tw(2, "07:00"), place: "h-zy" }), "Ut1", "2099999999"); j = await r.json(); ok(r.status === 200, "tainan: book Zuoying (neighbour station)");
r = await book("tainan", hsr("接站", { datetime: tw(3, "07:00"), place: "h-tc" }), "Ut1", "2099999999"); ok(r.status === 400, "tainan: Taichung HSR not in list -> rejected");
r = await book("tainan", hsr("接站", { datetime: tw(3, "09:00"), place: "h-tn", trainNo: "12a" }), "Ut1", "2099999999"); ok(r.status === 400, "bad train number rejected");
r = await book("tainan", hsr("接站", { datetime: tw(3, "09:00"), place: "h-tn", trainNo: "123" }), "Ut1", "2099999999"); j = await r.json(); ok(r.status === 200, "train number optional, saved when given");
ok(JSON.parse(db.db.prepare("SELECT extra FROM bookings WHERE id=?").get(j.id).extra).trainNo === "123", "train number saved");
r = await book("tainan", air("接機", { datetime: tw(3, "13:00"), place: "a-khh", flightLater: true }), "Ut1", "2099999999"); j = await r.json(); ok(r.status === 200, "pickup with 'not known yet' ok (" + r.status + " " + JSON.stringify(j) + ")");
const laterId = j.id;
ok(JSON.parse(db.db.prepare("SELECT extra FROM bookings WHERE id=?").get(laterId).extra).flightLater === true, "flightLater saved");
// 客人補填班機
cust = { uid: "Ut1", channel: "2099999999" };
r = await call("/d/tainan/bookings", { headers: { Authorization: "Bearer t" } }); j = await r.json();
ok(j.bookings.find(b => b.id === laterId).placeLine === "高雄國際機場・班機待補", "my bookings shows place line with flight pending");
r = await call("/d/tainan/bookings/" + laterId + "/flight", J("POST", { flightNo: "xx" }, { Authorization: "Bearer t" })); ok(r.status === 400, "flight update: bad format rejected");
r = await call("/d/tainan/bookings/" + laterId + "/flight", J("POST", { flightNo: "ci 104" }, { Authorization: "Bearer t" })); j = await r.json(); ok(r.status === 200 && j.flightNo === "CI104", "customer fills flight number later");
let ex = JSON.parse(db.db.prepare("SELECT extra FROM bookings WHERE id=?").get(laterId).extra); ok(ex.flightNo === "CI104" && !ex.flightLater, "flight saved, pending flag cleared");
cust = { uid: "Uother", channel: "2099999999" };
r = await call("/d/tainan/bookings/" + laterId + "/flight", J("POST", { flightNo: "CI105" }, { Authorization: "Bearer t" })); ok(r.status === 403, "other customer cannot change flight");

// ---- 桃園機場：接機不擋，司機後台有警語 ----
r = await call("/admin/settings?driver=tainan", J("POST", { airports: ["a-tpe", "a-khh", "a-tnn"] }, { Cookie: fsA })); ok(r.status === 200, "admin adds Taoyuan airport for tainan");
r = await call("/d/tainan/"); pl = PL(await r.text()); ok(pl.air.find(a => a.id === "a-tpe").noPickup === false, "Taoyuan not blocked for pickup (any plate city)");
ok(pl.air.map(x => x.id).join() === "a-tnn,a-khh,a-tpe", "airports sorted near-to-far from driver city regardless of stored order");
r = await book("tainan", air("接機", { datetime: tw(4, "13:00"), place: "a-tpe", flightNo: "BR61" }), "Ut1", "2099999999"); j = await r.json(); ok(r.status === 200, "pickup at Taoyuan allowed");
r = await call("/admin/data?driver=tainan", { headers: { Cookie: fsA } }); j = await r.json();
ok(j.places.all["a-tpe"].pickupWarn === "桃園機場接客僅限機場排班計程車，違規可罰 9,000 至 90,000 元", "Taoyuan pickup warning sent to the driver's admin page");
ok(/^松山機場接客僅限機場排班計程車/.test(j.places.all["a-tsa"].pickupWarn) && /^高雄機場接客僅限機場排班計程車，或高雄機場核准的預約平台/.test(j.places.all["a-khh"].pickupWarn), "Songshan and Kaohsiung pickup warnings");
ok(["a-rmq", "a-tnn", "a-cyi", "a-hun", "a-ttt"].every(id => !j.places.all[id].pickupWarn), "no warning at airports without clear rules (Taichung, Tainan, Chiayi, Hualien, Taitung)");
r = await call("/admin/settings?driver=tainan", J("POST", { noPickup: ["a-tpe"] }, { Cookie: fsA })); ok(r.status === 200, "admin can still set an airport as drop-off only");
r = await book("tainan", air("接機", { datetime: tw(5, "13:00"), place: "a-tpe", flightNo: "BR61" }), "Ut1", "2099999999"); j = await r.json(); ok(r.status === 400 && j.message.includes("只提供送機"), "drop-off-only airport rejects pickup");
await call("/admin/settings?driver=tainan", J("POST", { noPickup: [] }, { Cookie: fsA }));
r = await book("tainan", air("送機", { datetime: tw(6, "06:00"), place: "a-tpe" }), "Ut1", "2099999999"); ok(r.status === 200, "drop-off at Taoyuan ok");
await call("/admin/drivers", J("POST", { id: "taoyuan", brand: "桃園小黃", city: "桃園市" }, { Cookie: fsA }));
await call("/admin/drivers/taoyuan/line", J("POST", { messagingToken: "LEE-TOKEN", channelSecret: "leesecret0000" }, { Cookie: fsA }));
await call("/admin/drivers/taoyuan/status", J("POST", { status: "active" }, { Cookie: fsA }));
r = await call("/d/taoyuan/"); pl = PL(await r.text()); ok(pl.air[0].id === "a-tpe" && !pl.air[0].noPickup, "Taoyuan driver can pick up at Taoyuan by default");

// ---- 營業範圍設定權限 ----
r = await call("/admin/settings?driver=tainan", J("POST", { plateCity: "澎湖縣" }, { Cookie: fsA })); ok(r.status === 400, "offshore county rejected");
r = await call("/admin/settings?driver=tainan", J("POST", { hsrStations: ["h-tn", "nope", "a-khh"] }, { Cookie: fsA })); ok(r.status === 200, "invalid station ids filtered");
st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='tainan'").get().data); ok(st.hsrStations.join() === "h-tn", "only valid HSR ids kept");
db.db.prepare("INSERT INTO driver_accounts (line_user_id,driver_id,created_at) VALUES (?,?,?)").run("U" + "d".repeat(32), "tainan", "x");
const fsT = await login("U" + "d".repeat(32));
r = await call("/admin/settings", J("POST", { noPickup: [] }, { Cookie: fsT })); ok(r.status === 403, "driver cannot change drop-off-only airports");
r = await call("/admin/settings", J("POST", { airports: ["a-tnn"] }, { Cookie: fsT })); ok(r.status === 200, "driver can change own airports");
r = await call("/admin/settings", J("POST", { reset: true }, { Cookie: fsT }));
st = JSON.parse(db.db.prepare("SELECT data FROM driver_settings WHERE driver_id='tainan'").get().data); ok(st.plateCity === "臺南市" && st.airports.join() === "a-tnn", "reset keeps plate city and stations");
r = await call("/admin/data", { headers: { Cookie: fsT } }); j = await r.json();
ok(j.places && j.places.all["h-zy"] && j.places.mine.city === "臺南市" && j.places.cities["臺中市"], "admin data includes places for the settings panel");
r = await call("/admin/drivers?q=tainan", { headers: { Cookie: fsA } }); j = await r.json(); ok(j.drivers[0].plateCity === "臺南市" && j.drivers[0].plateCitySet, "driver list shows plate city");

// ---- 確認訊息帶地點與班機 ----
calls.length = 0;
r = await call("/admin/bookings/" + laterId + "/status?driver=tainan", J("POST", { status: "confirmed" }, { Cookie: fsA })); ok(r.status === 200, "confirm pickup booking");
await Promise.all(waits);
const push = calls.find(c => c.url.endsWith("/message/push"));
ok(push && push.body.includes("高雄國際機場・班機 CI104"), "confirm message includes airport and flight");

// ---- 官網、後台頁 ----
r = await call("/admin"); html = await r.text(); ok(html.includes("function areaBox") && html.includes("查航班") && html.includes("pickupWarn"), "admin page has area settings, flight lookup and pickup warning");

console.log(fails ? fails + " FAILED" : "ALL PASSED");
fs.rmSync(path.join(here, ".worker7.mjs"));
process.exit(fails ? 1 : 0);
