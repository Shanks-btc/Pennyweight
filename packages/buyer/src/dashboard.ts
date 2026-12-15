// The local app. Styled by the same stylesheet as the website (packages/web/public/site.css), read once at first request.
// A local page showing the budget, every receipt (with a Solscan link), every blocked call with its reason, and a kill
// button. It binds to 127.0.0.1 only. The kill endpoint refuses requests whose Host header is not local.
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { formatUsd } from "@pennyweight/core";
import type { PaymentGuard } from "./guard";

const local = (h: string | undefined) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h ?? "");

export function state(guard: PaymentGuard) {
  const s = guard.policy.snapshot();
  return {
    budget: { total: formatUsd(s.totalCap), perCall: formatUsd(s.perCallCap), settled: formatUsd(s.settled), held: formatUsd(s.reserved + s.unresolved), remaining: formatUsd(s.remaining), payments: s.payments, expiresAt: s.expiresAt, killed: s.killed, expired: s.expired, tools: s.tools },
    rows: guard.ledger.rows().slice(-200).reverse().map((r) => ({ ts: r.ts, tool: r.tool, status: r.status, amount: formatUsd(BigInt(r.amount || "0")), payTo: r.payTo, tx: r.tx, code: r.code, detail: r.detail })),
  };
}

export function startDashboard(guard: PaymentGuard, port: number): Server {
  const srv = createServer((req, res) => {
    if (!local(req.headers.host)) { res.writeHead(403).end("local only"); return; }
    if (req.url === "/api/state") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state(guard))); return; }
    if (req.url === "/api/kill" && req.method === "POST") { guard.policy.kill("stopped from the dashboard"); res.writeHead(200).end("ok"); return; }
    if (req.url === "/api/resume" && req.method === "POST") { guard.policy.resume(); res.writeHead(200).end("ok"); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page());
  });
  srv.listen(port, "127.0.0.1");
  return srv;
}

let cached: string | undefined;
const FALLBACK_CSS = "body{background:#050816;color:#e9edff;font:15px system-ui}table{width:100%}td,th{padding:8px;text-align:left}";
function page(): string {
  if (cached) return cached;
  let css = FALLBACK_CSS;
  try { css = readFileSync(new URL("../../web/public/site.css", import.meta.url), "utf8"); } catch { /* the site folder is optional */ }
  cached = PAGE.replace("/*CSS*/", () => css);
  return cached;
}

const MARK = `<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" fill="#0e5a3a"/><circle cx="16" cy="12" r="6" fill="#c8f169"/><rect x="5" y="22" width="22" height="3" fill="#fff"/><rect x="15" y="17" width="2" height="5" fill="#fff"/></svg>`;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pennyweight</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700;800&display=swap" rel="stylesheet">
<style>/*CSS*/</style></head><body><main class="app">
<div class="apphead"><div><div class="brand">${MARK}Pennyweight</div><p>Budget for paid tool calls on Solana. Local only: this page is served from your own computer.</p></div>
<div style="display:flex;gap:10px;align-items:center"><span class="pill"><i class="dot" id="dot"></i><span id="state">Active</span></span>
<button class="btn sm plain" id="resume" style="display:none"><span>Resume payments</span></button><button class="btn sm danger" id="kill"><span>Stop all payments</span></button></div></div>
<div class="banner" id="banner"></div>
<div class="cards"><div class="card rem"><span>Remaining</span><b id="rem">-</b></div><div class="card"><span>Spent</span><b id="spent">-</b></div><div class="card"><span>Held</span><b id="held">-</b></div><div class="card"><span>Payments</span><b id="n">-</b></div></div>
<div class="meter" style="height:8px;margin:18px 0 8px"><i id="fill" style="width:0"></i></div>
<div class="mono mut" style="font-size:12px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px"><span id="caps"></span><span id="exp"></span></div>
<div class="sechd"><h2>Allowed tools</h2></div><div class="allow" id="allow"></div>
<div class="sechd"><h2>Activity</h2></div>
<div class="tbl"><table><thead><tr><th>Time</th><th>Tool</th><th>Result</th><th>Amount (USDC)</th><th>Receipt or reason</th></tr></thead><tbody id="rows"></tbody></table><div class="empty" id="empty">No calls yet.</div></div>
<p class="attr">Powered by CoinGecko API · On-chain data provided by GeckoTerminal</p>
</main><script>
const $=id=>document.getElementById(id);const t=ts=>new Date(ts*1000).toLocaleTimeString();
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const sig=s=>s.slice(0,4)+"…"+s.slice(-4);
function left(sec){if(sec<=0)return "expired";const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60);return (h?h+"h ":"")+m+"m left"}
async function load(){const s=await (await fetch("/api/state")).json();const b=s.budget;
$("rem").textContent=b.remaining;$("spent").textContent=b.settled;$("held").textContent=b.held;$("n").textContent=b.payments;
$("fill").style.width=Math.min(100,(Number(b.settled)+Number(b.held))/Number(b.total)*100)+"%";
$("caps").textContent="TOTAL "+b.total+" USDC · PER CALL "+b.perCall+" USDC";
$("exp").textContent="BUDGET "+left(b.expiresAt-Math.floor(Date.now()/1000)).toUpperCase();
$("allow").innerHTML=(b.tools||[]).map(x=>"<span><b>"+esc(x)+"</b></span>").join("");
const stopped=!!b.killed||b.expired;const bn=$("banner");bn.style.display=stopped?"block":"none";bn.textContent=b.killed?("Payments are stopped: "+b.killed):(b.expired?"This budget has expired.":"");
$("state").textContent=b.killed?"Stopped":(b.expired?"Expired":"Active");$("dot").className="dot"+(stopped?" off":"");
$("kill").style.display=b.killed?"none":"";$("resume").style.display=b.killed?"":"none";
$("empty").style.display=s.rows.length?"none":"block";
$("rows").innerHTML=s.rows.map(r=>"<tr><td class=mono>"+t(r.ts)+"</td><td class=mono>"+esc(r.tool)+"</td><td><span class='mono s-"+esc(r.status)+"'>"+esc(r.status.toUpperCase())+"</span></td><td class=mono>"+esc(r.amount)+"</td><td class=mono>"+(r.tx?'<a class=mut target=_blank rel=noopener href="https://solscan.io/tx/'+encodeURIComponent(r.tx)+'">'+esc(sig(r.tx))+' ↗</a>':esc(r.code||""))+(r.detail?' <span class=mut>'+esc(r.detail)+'</span>':"")+"</td></tr>").join("");}
$("kill").onclick=async()=>{await fetch("/api/kill",{method:"POST"});load()};$("resume").onclick=async()=>{await fetch("/api/resume",{method:"POST"});load()};
load();setInterval(load,1500);
</script></body></html>`;
