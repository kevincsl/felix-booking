// 官網（根路徑）本機測試：node tests/test_site.mjs（Node 22.5 以上）
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker6.mjs"));
const worker = (await import("./.worker6.mjs")).default;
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
globalThis.fetch = async (u) => { throw new Error("unexpected fetch " + u); };
const db = new D1(); db.exec(fs.readFileSync(path.join(here, "..", "schema.sql"), "utf8"));
const env = { BOOKINGS: new KV(), DB: db, DATA_MODE: "d1", SHARED_LOGIN_CHANNEL_ID: "2099999999", SHARED_LIFF_ID: "2099999999-Shared1" };
const ctx = { waitUntil(){} };
const call = (u, opt = {}, e = env) => worker.fetch(new Request(u, opt), e, ctx);
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const SITE = "https://driver.mirai.tw", OLD = "https://felix-booking-api.kevincsl.workers.dev";
let r, h;

// ---- 自訂網域根路徑 = 官網 ----
r = await call(SITE + "/"); h = await r.text();
ok(r.status === 200 && /text\/html/.test(r.headers.get("Content-Type")), "driver.mirai.tw/ 回 200 HTML");
ok(h.includes("<title>計程車熟客預約系統") && h.includes('name="description"') && h.includes('property="og:title"'), "有 title、description、og");
ok(h.includes('href="https://driver.mirai.tw/"') && h.includes("https://driver.mirai.tw/site/icon.png"), "canonical 與 og:image 用目前網域");
ok(!h.includes("__ORIGIN__") && !h.includes("__CONTACT_URL__"), "樣板佔位都有填掉");
ok(h.includes('href="/admin"'), "有司機後台入口 /admin");
for (const s of ["<h3>Free</h3>", "熟客 20 位", "<h3>Lite</h3>", "熟客 100 位", "<h3>Plus</h3>", "熟客 300 位", "<h3>Premium</h3>", "熟客 2,000 位", "試用期間可選 Free 或 Lite", "不抽成", "即將公布", "不會自動扣款"]) ok(h.includes(s), "收費區有「" + s + "」");
ok(!h.includes("<h3>Pro</h3>") && !h.includes("熟客 99 位"), "舊方案名稱與名額已拿掉");
ok(!h.includes("元／月") && !/>\s*(99|299|699)\s*</.test(h), "官網不顯示月租價格");
for (const s of ["不代你回覆", "隨時可以", "Provider", "不能再接其他預約系統", "一對一對話"]) ok(h.includes(s), "FAQ 誠實說明有「" + s + "」");
ok(h.includes("以你的牌照、所屬車行或車隊") && !h.includes("多元計程車以預約載客為限"), "合規 FAQ 不替司機保證合規");
ok(h.includes("熟客資料（稱呼、電話、上車地址，接機時還有班機號碼）會存在平台上") && !h.includes("不看、不存、不使用你的客人對話與名單"), "隱私承諾和實際存的資料一致");
for (const s of ["衝突", "黑名單", "凍結", "熟客管理", "確認"]) ok(h.includes(s), "功能列表有「" + s + "」");
ok(!/退休|教師/.test(h), "沒有退休教師賣點");
ok(h.includes(".need-contact{display:none!important}"), "沒設 SITE_CONTACT_URL 時「聯絡我們」按鈕隱藏");
ok(h.includes(".need-signup{display:none!important}"), "沒開 SIGNUP 時「申請免費試用」按鈕隱藏");
r = await call(SITE + "/", {}, { ...env, SIGNUP: "mock" }); h = await r.text(); ok(!h.includes(".need-signup{display:none") && h.includes('href="/signup?plan=Free"') && h.includes('href="/signup?plan=Lite"') && !h.includes('href="/signup?plan=Plus"'), "SIGNUP=mock 時顯示申請按鈕（只有 Free、Lite 可試用）");
r = await call(SITE + "/index.html"); ok(r.status === 200, "/index.html 也是官網");
r = await call(SITE + "/", { method: "HEAD" }); ok(r.status === 200 && (await r.text()) === "", "HEAD / 回 200 無內容");

// ---- 聯絡網址 ----
r = await call(SITE + "/", {}, { ...env, SITE_CONTACT_URL: "https://lin.ee/abc123" }); h = await r.text();
ok(h.includes('href="https://lin.ee/abc123"') && !h.includes(".need-contact{display:none"), "設了 SITE_CONTACT_URL 就顯示聯絡按鈕");
r = await call(SITE + "/", {}, { ...env, SITE_CONTACT_URL: "javascript:alert(1)" }); h = await r.text();
ok(!h.includes("javascript:") && h.includes(".need-contact{display:none"), "聯絡網址不是 https 就不用");
r = await call(SITE + "/", {}, { ...env, SITE_CONTACT_URL: 'https://x.test/"><script>' }); h = await r.text();
ok(!h.includes('"><script>'), "聯絡網址有跳脫");

// ---- 不弄壞舊網址與 LIFF ----
r = await call(OLD + "/"); ok(r.status === 302 && r.headers.get("Location") === "/d/felix/", "舊 workers.dev 根路徑照舊導向 /d/felix/");
r = await call(OLD + "/?liff.state=%3Ftype%3Dhsr"); ok(r.status === 302 && r.headers.get("Location") === "/d/felix/?liff.state=%3Ftype%3Dhsr", "舊網址 LIFF 參數照帶");
r = await call(SITE + "/?liff.state=%3Ftype%3Dairport"); ok(r.status === 302 && r.headers.get("Location").startsWith("/d/felix/?liff.state="), "自訂網域帶 liff.state 也導向 Felix 表單");
r = await call(SITE + "/?type=hsr"); ok(r.status === 302 && r.headers.get("Location") === "/d/felix/?type=hsr", "自訂網域帶 type 導向 Felix 表單");
r = await call(SITE + "/?code=x&state=y&liffClientId=1"); ok(r.status === 302, "LIFF 外部瀏覽器登入回來（code/state）導向 Felix 表單");
r = await call(SITE + "/?utm_source=fb"); ok(r.status === 200, "一般廣告參數照樣顯示官網");
r = await call(SITE + "/", {}, { ...env, SITE: "off" }); ok(r.status === 302 && r.headers.get("Location") === "/d/felix/", "SITE=off 回到舊行為");
r = await call(SITE + "/d/felix"); ok(r.status === 301 && r.headers.get("Location") === "/d/felix/", "/d/felix 照舊");
r = await call(SITE + "/d?liff.state=%2Fwang"); ok(r.status === 302 && r.headers.get("Location") === "/d/wang/", "共用 LIFF 入口 /d 照舊");
r = await call(SITE + "/admin"); ok(r.status === 200 && (await r.text()).includes("<html"), "/admin 照舊");
r = await call(SITE + "/nope"); ok(r.status === 404, "其他路徑照舊 404");

// ---- 圖示、robots、sitemap ----
r = await call(SITE + "/site/icon.png"); ok(r.status === 200 && /^image\/(png|jpeg)$/.test(r.headers.get("Content-Type")), "官網圖示");
r = await call(SITE + "/robots.txt"); h = await r.text();
ok(h.includes("Disallow: /admin") && h.includes("Disallow: /d/") && h.includes("Disallow: /pay/") && h.includes("Sitemap: https://driver.mirai.tw/sitemap.xml"), "robots.txt 擋後台與客人表單、指向 sitemap");
r = await call(OLD + "/robots.txt"); h = await r.text(); ok(!h.includes("Sitemap"), "舊網址 robots 不列 sitemap");
r = await call(SITE + "/sitemap.xml"); h = await r.text(); ok(r.status === 200 && h.includes("<loc>https://driver.mirai.tw/</loc>"), "sitemap.xml");
r = await call(OLD + "/sitemap.xml"); ok(r.status === 404, "舊網址沒有 sitemap");

console.log(fails ? `\n${fails} 項失敗` : "\n全部通過");
fs.unlinkSync(path.join(here, ".worker6.mjs"));
process.exit(fails ? 1 : 0);
