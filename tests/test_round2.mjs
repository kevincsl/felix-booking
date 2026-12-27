import nfs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
nfs.copyFileSync(path.join(here, "..", "worker.js"), path.join(here, ".worker2.mjs"));
const worker = (await import("./.worker2.mjs")).default;
let ops = 0;
class KV { constructor(){this.m=new Map();} async get(k){ops++;return this.m.has(k)?this.m.get(k):null;} async put(k,v){ops++;this.m.set(k,v);} async delete(k){ops++;this.m.delete(k);} }
let lineUser = "Ucust1";
globalThis.fetch = async (url, opt={}) => {
  const u = String(url);
  if (u.includes("/oauth2/v2.1/verify")) {
    const p = new URLSearchParams(opt.body);
    if (p.get("client_id")==="ADMINCH") { if (p.get("nonce")!==globalThis.expNonce) return new Response("{}",{status:400}); return new Response(JSON.stringify({sub:globalThis.adminSub,name:"Admin<b>"}),{status:200}); }
    return new Response(JSON.stringify({sub:lineUser,name:"客人"}),{status:200});
  }
  if (u.includes("/oauth2/v2.1/token")) return new Response(JSON.stringify({id_token:"idt"}),{status:200});
  if (u.includes("api.line.me/v2/bot")) return new Response("{}");
  throw new Error("unexpected fetch "+u);
};
const env = { BOOKINGS: new KV(), ADMIN_LOGIN_CHANNEL_ID:"ADMINCH", ADMIN_LOGIN_CHANNEL_SECRET:"s", ADMIN_LINE_USER_IDS:"Uadmin" };
const ctx = { waitUntil(){} };
const B = "https://x.test";
const call = (path, opt={}) => worker.fetch(new Request(B+path, opt), env, ctx);
const tw = (dayOffset, hm) => { const d = new Date(Date.now()+8*3600e3+dayOffset*86400e3); return d.toISOString().slice(0,10)+" "+hm; };
const book = (body, user="Ucust1") => { lineUser=user; return call("/bookings",{method:"POST",headers:{Authorization:"Bearer t","Content-Type":"application/json"},body:JSON.stringify(body)}); };
const base = { type:"長程接送", dir:"", datetime: tw(1,"10:00"), address:"台中市西屯區", addressLabel:"上車地址", dest:"彰化", pin:"24.1612345678901,120.6456789012", pinDest:"24.08,120.54", people:2, bags:1, phone:"0912345678" };
let fails=0; const ok=(c,msg)=>{console.log((c?"PASS ":"FAIL ")+msg); if(!c)fails++;};

// 1 validation
let r = await book({...base, pin:'"><svg onload=import(1)>'}); ok(r.status===400, "bad pin rejected ("+r.status+")");
r = await book({...base, pin:"x,y"}); ok(r.status===400, "NaN pin rejected");
r = await book({...base, type:"<svg onload=alert()>"}); ok(r.status===400, "bad type rejected");
r = await book({...base, type:"機場接送", dir:""}); ok(r.status===400, "airport without dir rejected");
r = await book({...base, addressLabel:"<img>"}); ok(r.status===400, "bad addressLabel rejected");
r = await book({...base, datetime: 12345}); ok(r.status===400, "non-string datetime -> 400 not 500 ("+r.status+")");
r = await book({...base, phone:"abc"}); ok(r.status===400, "bad phone rejected");
r = await book({...base, status:"confirmed", userId:"Uother", id:"x"}); let j=await r.json(); ok(r.status===200, "valid booking ok");
let rec = JSON.parse(await env.BOOKINGS.get("booking:"+j.id));
ok(rec.status==="pending" && rec.userId==="Ucust1" && rec.pin==="24.161235,120.645679", "server fields + pin normalized: "+rec.pin);
r = await book({...base, datetime: tw(1,"10:30")}, "Ucust2"); ok(r.status===409, "conflict 30min later detected");
// 2 conflict uses driver settings: speed 80, buffer 0 -> short trip; set via settings API as a driver (LINE session; 管理密碼已移除)
await env.BOOKINGS.put("driver-accounts", JSON.stringify({Udrv0:"felix"}));
globalThis.adminSub="Udrv0"; r = await call("/admin/login"); { const q=new URL(r.headers.get("Location")).searchParams; globalThis.expNonce=q.get("nonce"); r = await call("/admin/callback?code=c&state="+q.get("state"),{headers:{Cookie:r.headers.get("Set-Cookie").split(";")[0]}}); }
const fsK = r.headers.get("Set-Cookie").match(/fs=[0-9a-f]+/)[0];
r = await call("/admin/settings?driver=felix",{method:"POST",headers:{"x-admin-key":"secret","Content-Type":"application/json"},body:JSON.stringify({speed:"80"})}); ok(r.status===401, "old admin key header no longer logs in");
r = await call("/admin/settings?driver=felix",{method:"POST",headers:{Cookie:fsK,"Content-Type":"application/json"},body:JSON.stringify({speed:"80"})});
ok(r.status===200, "settings save as driver");
let st = JSON.parse(await env.BOOKINGS.get("driver-settings")); ok(st.speed===80 && st.tier==="Lite" && st.buffer===undefined, "partial save merges, tier Lite default: "+JSON.stringify(st));
// trip ~ 13km: default speed35 -> 23+15=38 + travel. with speed 80 -> 10+15=25.
// 3 tier: driver cannot set; driver body tier ignored
r = await call("/admin/settings?driver=felix",{method:"POST",headers:{Cookie:fsK,"Content-Type":"application/json"},body:JSON.stringify({tier:"Premium"})});
st = JSON.parse(await env.BOOKINGS.get("driver-settings")); ok(st.tier==="Lite", "driver cannot set tier via settings");
r = await call("/admin/tier?driver=felix",{method:"POST",headers:{Cookie:fsK,"Content-Type":"application/json"},body:JSON.stringify({tier:"Premium"})});
ok(r.status===403, "driver login cannot change tier");
// 4 login flow
globalThis.adminSub="Uadmin";
r = await call("/admin/login"); ok(r.status===302 && r.headers.get("Location").startsWith("https://access.line.me/"), "login redirects to LINE");
const loc = new URL(r.headers.get("Location")); const state=loc.searchParams.get("state"); globalThis.expNonce=loc.searchParams.get("nonce");
const fl = r.headers.get("Set-Cookie").split(";")[0];
ok(loc.searchParams.get("redirect_uri")===B+"/admin/callback", "redirect_uri ok");
r = await call("/admin/callback?code=c&state=wrong",{headers:{Cookie:fl}}); ok(r.status===400, "bad state rejected");
r = await call("/admin/callback?code=c&state="+state,{headers:{Cookie:fl}}); ok(r.status===302, "callback ok");
const sc = r.headers.get("Set-Cookie"); const fs = sc.match(/fs=[0-9a-f]+/)[0];
ok(/HttpOnly/.test(sc)&&/SameSite=Strict/.test(sc)&&/Secure/.test(sc), "session cookie flags");
r = await call("/admin/whoami",{headers:{Cookie:fs}}); j=await r.json(); ok(j.loggedIn && j.role==="admin" && !("keyLogin" in j), "whoami admin (no keyLogin flag)");
r = await call("/admin/tier?driver=felix",{method:"POST",headers:{Cookie:fs,"Content-Type":"application/json",Origin:B},body:JSON.stringify({tier:"Pro"})}); ok(r.status===200,"admin sets tier (old name Pro accepted)");
r = await call("/admin/tier?driver=felix",{method:"POST",headers:{Cookie:fs,"Content-Type":"application/json",Origin:"https://evil.test"},body:JSON.stringify({tier:"Lite"})}); ok(r.status===403,"cross-origin POST blocked");
// reset keeps tier
r = await call("/admin/settings?driver=felix",{method:"POST",headers:{Cookie:fs,"Content-Type":"application/json"},body:JSON.stringify({reset:true})});
st = JSON.parse(await env.BOOKINGS.get("driver-settings")); ok(st.tier==="Premium" && st.speed===undefined, "reset keeps tier, Pro saved as Premium: "+JSON.stringify(st));
// unauthorized user denied
globalThis.adminSub="Ustranger";
r = await call("/admin/login"); const st2=new URL(r.headers.get("Location")).searchParams; globalThis.expNonce=st2.get("nonce");
r = await call("/admin/callback?code=c&state="+st2.get("state"),{headers:{Cookie:r.headers.get("Set-Cookie").split(";")[0]}}); ok(r.status===403, "unknown LINE user denied");
// driver account mapping
await env.BOOKINGS.put("driver-accounts", JSON.stringify({Ustranger:"felix"}));
r = await call("/admin/login"); const st3=new URL(r.headers.get("Location")).searchParams; globalThis.expNonce=st3.get("nonce");
r = await call("/admin/callback?code=c&state="+st3.get("state"),{headers:{Cookie:r.headers.get("Set-Cookie").split(";")[0]}});
const fs2 = r.headers.get("Set-Cookie").match(/fs=[0-9a-f]+/)[0];
r = await call("/admin/tier?driver=felix",{method:"POST",headers:{Cookie:fs2,"Content-Type":"application/json"},body:JSON.stringify({tier:"Lite"})}); ok(r.status===403,"driver (LINE) cannot set tier");
r = await call("/admin/data?driver=felix",{headers:{Cookie:fs2}}); j=await r.json(); ok(r.status===200 && j.me.role==="driver" && j.bookings.length===1, "driver sees data");
// logout
r = await call("/admin/logout",{method:"POST",headers:{Cookie:fs2}}); r = await call("/admin/data?driver=felix",{headers:{Cookie:fs2}}); ok(r.status===401,"logout invalidates session");
// key login off
env.ADMIN_KEY="secret"; r = await call("/admin/data?driver=felix",{headers:{"x-admin-key":"secret"}}); ok(r.status===401,"admin key ignored even if ADMIN_KEY is still set"); delete env.ADMIN_KEY;
// 5 quota with Lite + ops count
await env.BOOKINGS.put("driver-settings", JSON.stringify({tier:"Lite"}));
const ids=[]; for (let i=0;i<99;i++){ const id="q"+i; ids.push(id); await env.BOOKINGS.put("booking:"+id, JSON.stringify({id,userId:"Uq"+i,status:"completed",datetime:"2026-01-01 10:00",type:"長程接送"})); }
const allIds = JSON.parse(await env.BOOKINGS.get("all-bookings")); await env.BOOKINGS.put("all-bookings", JSON.stringify([...allIds,...ids]));
ops=0; r = await book({...base, datetime: tw(2,"15:00")}, "Unew"); j=await r.json(); ok(r.status===403 && j.error==="customer_limit", "quota blocks new customer at 100 distinct ("+r.status+")");
console.log("  KV ops for new-customer request with", ids.length+1, "bookings:", ops);
r = await book({...base, datetime: tw(2,"15:00")}, "Ucust1"); ok(r.status===200, "existing customer not blocked");
// 6 conflict honours speed setting: two long trips, close together
await env.BOOKINGS.put("driver-settings", JSON.stringify({tier:"Pro", speed:80, buffer:0, travelSpeed:80, travelBuffer:0}));
r = await book({...base, datetime: tw(3,"08:00"), pin:"24.16,120.64", pinDest:"24.17,120.65"}, "Ucust1"); ok(r.status===200,"trip A");
r = await book({...base, datetime: tw(3,"08:10"), pin:"24.17,120.65", pinDest:"24.18,120.66"}, "Ucust1"); ok(r.status===200,"trip B 10 min later allowed with fast settings ("+r.status+")");
await env.BOOKINGS.put("driver-settings", JSON.stringify({tier:"Pro"}));
r = await book({...base, datetime: tw(3,"08:20"), pin:"24.18,120.66", pinDest:"24.19,120.67"}, "Ucust1"); ok(r.status===409,"trip C 10 min later blocked with default settings ("+r.status+")");
console.log(fails? fails+" FAILED" : "ALL PASSED");
nfs.rmSync(path.join(here, ".worker2.mjs"));
