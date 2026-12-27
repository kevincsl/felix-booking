// 後台前端跳脫測試：node tests/test_frontend.mjs
import fs from "node:fs"; import vm from "node:vm"; import path from "node:path"; import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, "..", "src", "admin.html"), "utf8");
const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join("\n;\n");
const el = () => ({style:{},textContent:"",innerHTML:"",value:"",append(){},prepend(){},addEventListener(){}});
const ctx = { navigator:{}, localStorage:{getItem(){return null},setItem(){},removeItem(){}}, sessionStorage:{getItem(){return null},setItem(){},removeItem(){}},
  document:{getElementById:()=>el(),querySelectorAll:()=>[],createElement:()=>el(),createTextNode:()=>({})}, fetch:async()=>({ok:false,json:async()=>({})}), alert(){}, confirm(){return true}, window:{}, location:{}, console, URLSearchParams };
ctx.window = ctx; vm.createContext(ctx); vm.runInContext(code, ctx);
const evil = '"><svg onload=alert(1)>';
const b = {id:"abc",status:"pending",type:evil,dir:evil,datetime:evil,address:evil,addressLabel:evil,dest:evil,pin:evil,pinDest:evil,people:evil,bags:evil,name:evil,phone:evil,userId:"U1"};
const out = [vm.runInContext("card",ctx)(b,true), vm.runInContext("calendar",ctx)([{...b,datetime:"2026-12-28 10:00"}]), vm.runInContext("navBtns",ctx)({...b,type:"長程接送"}), vm.runInContext("conflicts",ctx)([{...b,datetime:"2026-12-28 10:00"},{...b,datetime:"2026-12-28 10:05"}]).join("")].join("\n");
const bad = /<svg/.test(out);
console.log(bad ? "FAIL raw <svg found" : "PASS no raw markup injected");
const csvEsc = /const esc=v=>\{[^}]*\}[^;]*;/.exec(code)[0];
const f = vm.runInContext("("+csvEsc.replace(/^const esc=/,"").replace(/;$/,"")+")",ctx);
console.log(f("=HYPERLINK(1)")==='"\'=HYPERLINK(1)"' ? "PASS csv formula prefixed" : "FAIL csv "+f("=1"));
// 管理者司機清單：品牌欄塞惡意字串，不能變成標籤
{
  const outEl = { style: {}, innerHTML: "" };
  ctx.document.getElementById = id => id === "out" ? outEl : el();
  ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({ secretsKey: true, sharedLiff: { liffId: evil, loginChannelId: evil }, total: 1, page: 1, pages: 1, stats: { total: 1 }, cities: [evil], queue: [{ id: "lee", brand: evil, createdAt: evil, ready: false, missing: [evil] }],
    drivers: [{ id: "wang", status: "active", brand: evil, tier: "Lite", limit: 99, customers: 1, active: 0, bookings: 1, accounts: 0, line: { liffId: evil }, formUrl: "https://x/d/wang/",
      contact: evil, phone: evil, city: evil, expiresOn: evil, billing: evil, note: evil, flags: ["near_limit", evil], missing: [evil], fallback: [evil], oa: { name: evil, basicId: evil, checkedAt: evil, richMenu: true, richMenuAt: evil }, menuLink: evil }] }) });
  await vm.runInContext("showDashboard", ctx)();
  console.log(/<svg/.test(outEl.innerHTML) || !outEl.innerHTML.includes("司機管理") || !outEl.innerHTML.includes("待開通佇列") ? "FAIL dashboard injected or empty" : "PASS dashboard renders and escapes driver fields");
}
