#!/usr/bin/env python3
"""合併 src/ 原始檔成根目錄的 worker.js 與 index.html。

用法（在 repo 根目錄）：python3 tools/build.py
- 每次都從 src/worker.src.js 重新產生 worker.js，不會在舊的 worker.js 上再插一次，所以不會重複插入頁面 handler。
- src/index.html 是客人表單原始檔（API="__API_URL__"），嵌進 Worker 時改成 API=""。
- 不要手改根目錄的 worker.js；要改就改 src/ 再重跑本程式。
"""
import base64, pathlib, sys
root = pathlib.Path(__file__).resolve().parent.parent
src = root / "src"
b64 = lambda b: base64.b64encode(b).decode()
tpl = (src / "worker.src.js").read_text(encoding="utf-8")
idx = (src / "index.html").read_text(encoding="utf-8")
adm = (src / "admin.html").read_text(encoding="utf-8")
icon = (src / "icon.png").read_bytes()
for ph in ("@@PAGE_B64@@", "@@ADMIN_B64@@", "@@ICON_B64@@"):
    if tpl.count(ph) != 1:
        sys.exit(f"src/worker.src.js 裡 {ph} 應該剛好出現 1 次，實際 {tpl.count(ph)} 次")
if idx.count('const API="__API_URL__";') != 1:
    sys.exit('src/index.html 裡找不到 const API="__API_URL__";')
embedded = idx.replace('const API="__API_URL__";', 'const API="";')
out = tpl.replace("@@PAGE_B64@@", b64(embedded.encode())).replace("@@ADMIN_B64@@", b64(adm.encode())).replace("@@ICON_B64@@", b64(icon))
(root / "worker.js").write_text(out, encoding="utf-8")
(root / "index.html").write_text(idx, encoding="utf-8")
for name in ("PAGE_B64", "ADMIN_PAGE_B64", "ICON_B64"):
    assert out.count("const " + name + "=") == 1
print(f"worker.js 已產生（{len(out):,} 字元），index.html 已同步")
