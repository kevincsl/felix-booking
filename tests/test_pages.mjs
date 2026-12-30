// 三步分頁容器歸屬測試：node tests/test_pages.mjs
// 每個關鍵欄位必須在正確的 page 容器內，且 page1/2/3 互為兄弟（不可巢狀，
// 否則 showPage 隱藏 page1 時會連 page2 一起藏掉＝第2步整頁空白 bug）。
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, "..", "src", "index.html"), "utf8")
  .replace(/<script>[\s\S]*?<\/script>/g, "");
const VOID = new Set(["input","br","meta","link","img","hr"]);
const stack = [], anc = {};
for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
  const [, close, tag, attrs, self] = m;
  if (close) {
    for (let i = stack.length - 1; i >= 0; i--)
      if (stack[i][0] === tag) { stack.length = i; break; }
    continue;
  }
  const id = (attrs.match(/\bid="([^"]+)"/) || [])[1];
  if (id) anc[id] = stack.map(s => s[1]).filter(Boolean);
  if (!VOID.has(tag) && !self) stack.push([tag, id]);
}
const expect = {
  page1: ["types","typeAir","typeHsr","dirs","dirStep","place","placeBox","flightNo","flightLater","trainNo","date","time","lugTable","people","bags","lugWarn","lugOk"],
  page2: ["endpointStep","endpointInfo","addrTitle","addr","addrHint","addrMapBtn","addrMap","destStep","dest","destMapBtn","destMap"],
  page3: ["summary","phone","phoneList"],
};
let fail = 0;
for (const p of ["page1","page2","page3"]) {
  const a = anc[p] || [];
  const nested = a.some(x => ["page1","page2","page3"].includes(x));
  console.log(nested ? `FAIL ${p} 巢狀在 ${a.join(">")}` : `PASS ${p} 為獨立容器`);
  if (nested) fail++;
}
for (const [page, ids] of Object.entries(expect))
  for (const id of ids) {
    const a = anc[id] || [];
    const ok = a.includes(page) && !["page1","page2","page3"].some(p => p !== page && a.includes(p));
    console.log(ok ? `PASS #${id} ∈ ${page}` : `FAIL #${id} 祖先=${a.join(">") || "(無)"}，應只在 ${page}`);
    if (!ok) fail++;
  }
// 導航列與送出鈕在 page 之外（每步都要看得到）
for (const id of ["nav","prevBtn","nextBtn","send","progress","msg"]) {
  const a = anc[id] || [];
  const ok = !["page1","page2","page3"].some(p => a.includes(p));
  console.log(ok ? `PASS #${id} 在 page 外` : `FAIL #${id} 被藏進 ${a.join(">")}`);
  if (!ok) fail++;
}
// 切到第2步要 invalidateSize（地圖在隱藏容器初始化會空白）
const src = fs.readFileSync(path.join(here, "..", "src", "index.html"), "utf8");
const okInv = /if\(n===2\)\{[^}]*invalidateSize/.test(src);
console.log(okInv ? "PASS showPage(2) 有 invalidateSize" : "FAIL showPage(2) 缺 invalidateSize");
if (!okInv) fail++;
console.log(fail ? `\n${fail} 項失敗` : "\n全部通過");
process.exit(fail ? 1 : 0);
