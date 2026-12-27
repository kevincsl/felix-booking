// D1 第一階段本機測試：node tests/test_d1.mjs（需要 Node 22.5 以上，用內建 node:sqlite 模擬 D1）
// 先跑 python3 tools/build.py 產生 worker.js；本測試會把 worker.js 複製成 tests/.worker.mjs 再載入。
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker.mjs"));
const worker = (await import("./.worker.mjs")).default;

let kvOps = 0;
class KV { constructor(){ this.m = new Map(); } async get(k){ kvOps++; return this.m.has(k) ? this.m.get(k) : null; } async put(k,v){ kvOps++; this.m.set(k, v); } async delete(k){ kvOps++; this.m.delete(k); } }
// 以 node:sqlite 模擬 D1 的 prepare/bind/first/all/run/batch
class D1 {
  constructor(){ this.db = new DatabaseSync(":memory:"); this.queries = 0; }
  exec(sql){ this.db.exec(sql); }
  prepare(sql){ const self = this; const mk = (args) => ({
    bind: (...a) => mk(a),
    _run(kind){ self.queries++; const st = self.db.prepare(sql);
      if (kind === "first") { const r = st.get(...args); return r ? { ...r } : null; }
      if (kind === "all") { if (self.fakeCount != null && sql.startsWith("SELECT COUNT(*) AS n FROM customers")) { const n = self.fakeCount; self.fakeCount = null; return { results: [{ n }], success: true, meta: {} }; }
        return { results: st.all(...args).map(r => ({ ...r })), success: true, meta: {} }; }
      const info = st.run(...args); return { success: true, meta: { changes: Number(info.changes) }, results: [] }; },
    async first(){ return this._run("first"); }, async all(){ return this._run("all"); }, async run(){ return this._run("run"); },
    _batch(){ try { return /^\s*select/i.test(sql) ? this._run("all") : this._run("run"); } catch (e) { console.error("SQL FAIL:", sql.slice(0,120), JSON.stringify(args).slice(0,300)); throw e; } },
  }); return mk([]); }
  async batch(stmts){ this.db.exec("BEGIN"); try { const r = stmts.map(s => s._batch()); this.db.exec("COMMIT"); return r; } catch (e) { this.db.exec("ROLLBACK"); throw e; } }
}

const lineUsers = { cust: "Ucust1" }; let adminSub = "Uadmin", expNonce = "";
globalThis.fetch = async (url, opt = {}) => {
  const u = String(url);
  if (u.includes("/oauth2/v2.1/verify")) { const p = new URLSearchParams(opt.body);
    if (p.get("client_id") === "ADMINCH") return p.get("nonce") === expNonce ? new Response(JSON.stringify({ sub: adminSub, name: "Admin" })) : new Response("{}", { status: 400 });
    return new Response(JSON.stringify({ sub: lineUsers.cust, name: "客人" })); }
  if (u.includes("/oauth2/v2.1/token")) return new Response(JSON.stringify({ id_token: "idt" }));
  if (u.includes("api.line.me/v2/bot")) return new Response("{}");
  throw new Error("unexpected fetch " + u);
};
const B = "https://x.test";
const env = { BOOKINGS: new KV(), ADMIN_LOGIN_CHANNEL_ID: "ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET: "s", ADMIN_LINE_USER_IDS: "Uadmin" };
const ctx = { waitUntil(){} };
const call = (p, opt = {}) => worker.fetch(new Request(B + p, opt), env, ctx);
const tw = (d, hm) => new Date(Date.now() + 8 * 3600e3 + d * 86400e3).toISOString().slice(0, 10) + " " + hm;
const book = (body, uid = "Ucust1") => { lineUsers.cust = uid; return call("/bookings", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify(body) }); };
const base = { type: "長程接送", dir: "", address: "台中市西屯區", addressLabel: "上車地址", dest: "彰化", pin: "24.16,120.64", pinDest: "24.17,120.65", people: 2, bags: 1, phone: "0912345678" };
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
async function adminLogin(){ adminSub = "Uadmin"; let r = await call("/admin/login"); const q = new URL(r.headers.get("Location")).searchParams; expNonce = q.get("nonce");
  r = await call("/admin/callback?code=c&state=" + q.get("state"), { headers: { Cookie: r.headers.get("Set-Cookie").split(";")[0] } });
  return r.headers.get("Set-Cookie").match(/fs=[0-9a-f]+/)[0]; }

// ---- 1. 種 KV 舊資料（模擬線上 Felix） ----
const K = env.BOOKINGS.m; const ids = [];
const users = Array.from({ length: 30 }, (_, i) => "Uold" + i);
for (let i = 0; i < 120; i++) {
  const id = "old" + String(i).padStart(3, "0"); ids.unshift(id);
  const rec = { id, userId: users[i % 30], name: "舊客" + (i % 30), status: ["completed", "cancelled", "noshow", "completed"][i % 4], createdAt: new Date(Date.UTC(2026, 9, 1) + i * 3600e3).toISOString(),
    type: "機場接送", dir: "送機", datetime: "2026-10-" + String(1 + (i % 28)).padStart(2, "0") + " 08:00", address: "地址" + i, addressLabel: "上車地址", pin: "24.1,120.6", people: 2, bags: 1, phone: "09000000" + String(i % 100).padStart(2, "0") };
  if (i === 5) rec.note = "舊表單的備註欄"; // 舊資料可能有額外欄位
  if (i === 7) rec.people = "3";              // 舊資料型別可能是字串
  if (i % 4 === 1) rec.cancelledAt = rec.createdAt;
  K.set("booking:" + id, JSON.stringify(rec));
  const ul = JSON.parse(K.get("user:" + rec.userId) || "[]"); ul.unshift(id); K.set("user:" + rec.userId, JSON.stringify(ul));
}
// 一筆進行中、在未來的訂單
const act = { id: "act001", userId: "Uold1", name: "舊客1", status: "confirmed", createdAt: new Date().toISOString(), type: "長程接送", dir: "", datetime: tw(2, "10:00"), address: "A", addressLabel: "上車地址", dest: "B", pin: "24.16,120.64", pinDest: "24.17,120.65", pinx: undefined, people: 1, bags: 0, phone: "0911111111" };
K.set("booking:act001", JSON.stringify(act)); ids.unshift("act001");
K.set("user:Uold1", JSON.stringify(["act001", ...JSON.parse(K.get("user:Uold1"))]));
K.set("all-bookings", JSON.stringify(ids));
K.set("customer-meta", JSON.stringify({ Uold2: { callName: "王大哥", note: "常去機場" }, Uold3: { blacklisted: true }, Uold4: { cancelStreak: 2, noShow: 1 }, Uold5: { frozenUntil: new Date(Date.now() + 5 * 86400e3).toISOString() } }));
K.set("driver-settings", JSON.stringify({ tier: "Pro", brand: "Felix Taxi", plate: "TEH-5858", speed: 40 }));
K.set("driver-accounts", JSON.stringify({ Udriver: "felix" }));
K.set("audit-log", JSON.stringify([{ at: "2026-12-27T01:00:00Z", action: "login", actor: "Uadmin", role: "admin", driverId: "felix" }]));

// ---- 2. 沒綁 D1 時，DATA_MODE=d1 會退回 KV ----
env.DATA_MODE = "d1";
let fs1 = await adminLogin();
let r = await call("/admin/data?driver=felix", { headers: { Cookie: fs1 } }); let j = await r.json();
ok(r.status === 200 && j.dataMode === "kv" && j.d1Bound === false, "no D1 binding -> falls back to kv");
r = await call("/admin/migrate", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: "{}" }); ok(r.status === 400, "migrate without D1 -> 400");

// ---- 3. 綁 D1、套 schema、雙寫模式、搬遷 ----
const db = new D1(); db.exec(fs.readFileSync(path.join(here, "..", "schema.sql"), "utf8")); env.DB = db; env.DATA_MODE = "dual";
r = await call("/admin/migrate", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: "{}" }); ok(r.status === 200 || r.status === 403, "migrate reachable");
// 角色：driver 不能搬
r = await call("/admin/migrate", { method: "POST", headers: { "x-admin-key": "secret", "Content-Type": "application/json" }, body: "{}" }); ok(r.status === 401, "old admin key header cannot migrate (key login removed)");
let cursor = 0, steps = 0; do { kvOps = 0; r = await call("/admin/migrate", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json", Origin: B }, body: JSON.stringify({ cursor }) }); j = await r.json(); cursor = j.next; steps++; ok(kvOps < 1000, `  step ${steps}: ${j.migrated}/${j.total}, KV ops ${kvOps}`); } while (!j.done && steps < 20);
ok(j.done && j.total === 121, "migration done (121 bookings)");
r = await call("/admin/migrate/verify", { headers: { Cookie: fs1 } }); j = await r.json();
ok(j.ok === true, "verify after migration ok: " + JSON.stringify({ b: j.bookings, c: j.customers, a: j.active, s: j.settingsEqual, d: j.different, m: j.metaDiff }));
// 搬遷可重跑（冪等），舊操作紀錄只搬一次
await call("/admin/migrate", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: JSON.stringify({ cursor: 0 }) });
const auditOld = db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='login' AND at='2026-12-27T01:00:00Z'").get().n;
ok(auditOld === 1, "old KV audit migrated exactly once (" + auditOld + ")");
ok(db.db.prepare("SELECT driver_id FROM driver_accounts WHERE line_user_id='Udriver'").get().driver_id === "felix", "driver-accounts migrated");
ok(db.db.prepare("SELECT extra FROM bookings WHERE id='old005'").get().extra.includes("舊表單的備註欄"), "unknown old field kept in extra");
ok(db.db.prepare("SELECT first_seen_at f FROM customers WHERE line_user_id='Uold0'").get().f === "2026-10-01T00:00:00.000Z", "customer first_seen_at = earliest booking");

// ---- 4. 雙寫模式下的新操作，兩邊都要有 ----
r = await book({ ...base, datetime: tw(3, "09:00") }, "Unew1"); j = await r.json(); ok(r.status === 200, "dual: new booking");
const newId = j.id;
ok(!!K.get("booking:" + newId) && !!db.db.prepare("SELECT 1 FROM bookings WHERE id=?").get(newId), "dual: booking written to KV and D1");
r = await call("/admin/bookings/" + newId + "/status?driver=felix", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: JSON.stringify({ status: "confirmed" }) }); ok(r.status === 200, "dual: confirm");
r = await call("/admin/customers/Unew1?driver=felix", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: JSON.stringify({ callName: "新朋友" }) }); ok(r.status === 200, "dual: set callName");
r = await call("/admin/settings?driver=felix", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: JSON.stringify({ plate: "ABC-1234" }) }); ok(r.status === 200, "dual: save settings");
r = await call("/admin/migrate/verify", { headers: { Cookie: fs1 } }); j = await r.json(); ok(j.ok, "dual: still consistent after writes");
ok(!K.get("sync-errors"), "dual: no sync errors");

// ---- 5. 切到 D1 模式 ----
env.DATA_MODE = "d1";
r = await call("/admin/data?driver=felix", { headers: { Cookie: fs1 } }); j = await r.json(); ok(j.dataMode === "d1" && j.bookings.length === 122, "d1: admin list from D1 (" + j.bookings.length + ")");
ok(j.bookings[0].id === newId, "d1: newest first like KV");
ok(j.settings.plate === "ABC-1234" && j.settings.tier === "Premium", "d1: settings from D1 (old Pro shown as Premium)");
ok(j.customers.find(c => c.userId === "Uold2").callName === "王大哥", "d1: meta from D1");
// 衝突檢查（act001 在 2 天後 10:00）
r = await book({ ...base, datetime: tw(2, "10:20") }, "Uold1"); ok(r.status === 409, "d1: conflict with active booking detected");
r = await book({ ...base, datetime: tw(2, "14:00") }, "Uold1"); ok(r.status === 200, "d1: non-conflicting booking ok");
// 黑名單、凍結來自 D1
r = await book({ ...base, datetime: tw(4, "08:00") }, "Uold3"); ok(r.status === 403 && (await r.json()).error === "blocked", "d1: blacklist enforced");
r = await book({ ...base, datetime: tw(4, "08:00") }, "Uold5"); ok(r.status === 403 && (await r.json()).error === "frozen", "d1: freeze enforced");
// 取消計數（Uold4 已 2 次，取消一筆 → 凍結）
r = await book({ ...base, datetime: tw(5, "08:00") }, "Uold4"); const cid = (await r.json()).id;
r = await call("/bookings/" + cid + "/cancel", { method: "POST", headers: { Authorization: "Bearer t" } }); lineUsers.cust = "Uold4";
r = await call("/bookings/" + cid + "/cancel", { method: "POST", headers: { Authorization: "Bearer t" } });
const m4 = db.db.prepare("SELECT * FROM customer_meta WHERE line_user_id='Uold4'").get();
ok(m4.frozen_until !== "" && m4.cancel_streak === 0, "d1: 3rd cancel freezes customer");
// 客人看自己的預約
lineUsers.cust = "Uold1"; r = await call("/bookings", { headers: { Authorization: "Bearer t" } }); j = await r.json(); ok(j.bookings.length >= 5 && j.bookings[0].userId === "Uold1", "d1: customer sees own bookings");
// KV 也同步（可回退）
r = await call("/admin/migrate/verify", { headers: { Cookie: fs1 } }); j = await r.json(); ok(j.ok, "d1: KV shadow still consistent (rollback possible)");
// 每次預約的 KV 操作數（D1 模式下不再讀全部訂單）
kvOps = 0; db.queries = 0; r = await book({ ...base, datetime: tw(6, "08:00") }, "Uold6"); ok(r.status === 200, "d1: booking ok");
console.log(`  d1 booking: KV ops ${kvOps} (shadow writes only), D1 queries ${db.queries}`);
ok(kvOps < 15 && db.queries < 50, "d1: booking cost bounded");

// ---- 6. 名額：同一個交易內檢查 ----
await call("/admin/tier?driver=felix", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: JSON.stringify({ tier: "Lite" }) });
const n0 = db.db.prepare("SELECT COUNT(*) n FROM customers WHERE driver_id='felix'").get().n;
for (let i = n0; i < 100; i++) db.db.prepare("INSERT INTO customers (driver_id,line_user_id,first_seen_at) VALUES ('felix',?, '2026-01-01')").run("Ufill" + i);
r = await book({ ...base, datetime: tw(6, "16:00") }, "Ubrandnew"); j = await r.json(); ok(r.status === 403 && j.error === "customer_limit", "d1: new customer blocked at Lite 100");
ok(!db.db.prepare("SELECT 1 FROM customers WHERE line_user_id='Ubrandnew'").get() && !db.db.prepare("SELECT 1 FROM bookings WHERE line_user_id='Ubrandnew'").get(), "d1: nothing written when over limit");
r = await book({ ...base, datetime: tw(6, "18:00") }, "Uold1"); ok(r.status === 200, "d1: existing customer still allowed");
// 直接測交易：bookingContext 之後才滿額的競態
const before = db.db.prepare("SELECT COUNT(*) n FROM customers").get().n;
ok(before === 100, "customers at limit (" + before + ")");
// 競態：預檢時看到 99 位（另一位新客人同時搶到第 100 位），交易內仍要擋下
db.fakeCount = 99;
r = await book({ ...base, datetime: tw(6, "20:00") }, "Urace"); j = await r.json();
ok(r.status === 403 && j.error === "customer_limit" && !db.db.prepare("SELECT 1 FROM bookings WHERE line_user_id='Urace'").get() && !db.db.prepare("SELECT 1 FROM customers WHERE line_user_id='Urace'").get(), "d1: limit enforced inside the batch transaction (race)");
// 管理者在 D1 admins 表也算
db.db.prepare("INSERT INTO admins (line_user_id,created_at) VALUES ('Uadmin2','x')").run(); adminSub = "Uadmin2";
r = await call("/admin/login"); let q = new URL(r.headers.get("Location")).searchParams; expNonce = q.get("nonce");
r = await call("/admin/callback?code=c&state=" + q.get("state"), { headers: { Cookie: r.headers.get("Set-Cookie").split(";")[0] } }); ok(r.status === 302, "d1: admin from admins table can log in");
// 司機帳號來自 D1
adminSub = "Udriver"; r = await call("/admin/login"); q = new URL(r.headers.get("Location")).searchParams; expNonce = q.get("nonce");
r = await call("/admin/callback?code=c&state=" + q.get("state"), { headers: { Cookie: r.headers.get("Set-Cookie").split(";")[0] } });
const fsd = r.headers.get("Set-Cookie").match(/fs=[0-9a-f]+/)[0];
r = await call("/admin/whoami", { headers: { Cookie: fsd } }); j = await r.json(); ok(j.role === "driver", "d1: driver account from D1");
ok(db.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='login'").get().n >= 3, "d1: logins audited in D1");

// ---- 7. 只用 D1 ----
env.DATA_MODE = "d1only"; await call("/admin/tier?driver=felix", { method: "POST", headers: { Cookie: fs1, "Content-Type": "application/json" }, body: JSON.stringify({ tier: "Pro" }) });
r = await book({ ...base, datetime: tw(7, "08:00") }, "Uonly"); j = await r.json(); ok(r.status === 200 && !K.get("booking:" + j.id), "d1only: booking only in D1");

// ---- 8. 回退：切回 kv 仍可用（KV 有 d1 模式期間的資料，沒有 d1only 期間的） ----
env.DATA_MODE = "kv"; r = await call("/admin/data?driver=felix", { headers: { Cookie: fs1 } }); j = await r.json(); ok(j.dataMode === "kv" && j.bookings.some(b => b.id === newId), "rollback to kv works");
fs.rmSync(path.join(here, ".worker.mjs"));
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
