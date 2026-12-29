#!/usr/bin/env python3
"""合併 src/ 原始檔成根目錄的 worker.js 與 index.html。

用法（在 repo 根目錄）：python3 tools/build.py
- 每次都從 src/worker.src.js 重新產生 worker.js，不會在舊的 worker.js 上再插一次，所以不會重複插入頁面 handler。
- src/signup.html 是線上申請頁（/signup），__PLANS__、__TRIAL__ 由 Worker 填入。
- src/site.html 是官網首頁（driver.mirai.tw 根路徑），__ORIGIN__、__CONTACT_URL__ 由 Worker 填入。
- src/index.html 是客人表單樣板，__API_URL__、__LIFF_ID__、__PLACES__（營業站點）、__FARE__（車資說明）、__LUGGAGE__（人數行李規範）、__BRAND__、__HEADLINE__ 由 Worker 依司機在送出頁面時填入。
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
menu = (src / "richmenu.jpg").read_bytes()
site = (src / "site.html").read_text(encoding="utf-8")
signup = (src / "signup.html").read_text(encoding="utf-8")
for ph in ("@@PAGE_B64@@", "@@ADMIN_B64@@", "@@ICON_B64@@", "@@RICHMENU_B64@@", "@@SITE_B64@@", "@@SIGNUP_B64@@"):
    if tpl.count(ph) != 1:
        sys.exit(f"src/worker.src.js 裡 {ph} 應該剛好出現 1 次，實際 {tpl.count(ph)} 次")
for ph in ('const API="__API_URL__";', 'const LIFF_ID = "__LIFF_ID__";', '__PLACES__', '__FARE__', '__LUGGAGE__'):
    if idx.count(ph) != 1:
        sys.exit(f"src/index.html 裡 {ph} 應該剛好出現 1 次")
embedded = idx
out = tpl.replace("@@PAGE_B64@@", b64(embedded.encode())).replace("@@ADMIN_B64@@", b64(adm.encode())).replace("@@ICON_B64@@", b64(icon)).replace("@@RICHMENU_B64@@", b64(menu)).replace("@@SITE_B64@@", b64(site.encode())).replace("@@SIGNUP_B64@@", b64(signup.encode()))
(root / "worker.js").write_text(out, encoding="utf-8")
(root / "index.html").write_text(idx, encoding="utf-8")
for name in ("PAGE_B64", "ADMIN_PAGE_B64", "ICON_B64", "RICHMENU_B64", "SITE_B64", "SIGNUP_B64"):
    assert out.count("const " + name + "=") == 1
print(f"worker.js 已產生（{len(out):,} 字元），index.html 已同步")
