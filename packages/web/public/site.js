// Pennyweight site script. No dependencies. Pages mark their widgets with data- attributes.
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const usd = (micro) => (micro / 1e6).toFixed(6);
  const money = (micro) => { const t = (micro / 1e6).toFixed(6).replace(/0+$/, ""); return t.endsWith(".") ? t + "00" : t.split(".")[1].length < 2 ? t + "0" : t; };
  const toMicro = (v) => Math.round(parseFloat(v) * 1e6);

  // Real results from the mainnet test round (3 paid calls of 0.001 USDC, then a refusal). Every signature is on Solana mainnet.
  const PROOF = {
    seller: "U7vg…36T6", feePayer: "8LDW…9RUP",
    txs: [
      "MfjQyLG3wmFrUiJxSj4G9bY81G39Cfo4DyFxCGkXJQboT2ZwJE6DuZB3ySYqUR5njA54dcZxnpTd4G9CTD1UmYP",
      "5wtUCwdaCY9oZmy3fBsuTJiAi9s33CqUcPyLBCPtRuMopAwsN2jqx7JmRpwtUzXxUPg5CHUSxkttGhJfXefkwR3Q",
      "62wMBRQPqD7TwejK8f9fxiCfC83FwQKYh3yqvUdF9URvmdpmHT8ZRqpk9pMCos2xEPfFkvxJYEgBKY4kEw42v9p8",
    ],
  };
  const shortSig = (s) => s.slice(0, 4) + "…" + s.slice(-4);
  const scan = (s) => "https://solscan.io/tx/" + s;
  window.PW_PROOF = PROOF;

  const MARK = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" fill="#0e5a3a"/><circle cx="16" cy="12" r="6" fill="#c8f169"/><rect x="5" y="22" width="22" height="3" fill="#fff"/><rect x="15" y="17" width="2" height="5" fill="#fff"/></svg>';
  const page = document.body.dataset.page || "";

  // ---- nav and footer ----
  const REPO = "https://github.com/Shanks-btc/Pennyweight";
  const links = [["/", "Product", "home"], ["/seller", "Sell a tool", "seller"], ["/buyer", "Run an agent", "buyer"], ["/docs", "Docs", "docs"]];
  const nav = $("#nav");
  if (nav) nav.outerHTML = `<header class="nav"><div class="wrap">
    <a class="brand" href="/">${MARK}Pennyweight</a>
    <button class="navtoggle" id="navtoggle" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="menu"><span class="bars" aria-hidden="true"><i></i><i></i><i></i></span></button>
    <ul id="menu">${links.map(([h, t, k]) => `<li><a href="${h}"${k === page ? " aria-current=page" : ""}>${t}</a></li>`).join("")}<li><a href="/#proof">Evidence</a></li><li class="menu-cta"><a class="btn" href="/docs"><span>Read the docs</span><i>→</i></a></li></ul>
    <span class="pill"><i class="dot"></i>Solana mainnet</span>
    <a class="btn sm" href="/docs"><span>Read the docs</span><i>→</i></a></div></header>`;

  // ---- mobile menu ----
  const wireMenu = () => {
    const btn = $("#navtoggle"), menu = $("#menu");
    if (!btn || !menu) return;
    const isOpen = () => menu.classList.contains("open");
    const set = (open) => { menu.classList.toggle("open", open); btn.setAttribute("aria-expanded", String(open)); btn.setAttribute("aria-label", open ? "Close menu" : "Open menu"); };
    btn.addEventListener("click", () => set(!isOpen()));
    menu.addEventListener("click", (e) => { if (e.target.closest("a")) set(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && isOpen()) { set(false); btn.focus(); } });
    document.addEventListener("click", (e) => { if (isOpen() && !e.target.closest(".nav")) set(false); });
    matchMedia("(min-width: 981px)").addEventListener("change", (e) => { if (e.matches) set(false); });
  };
  wireMenu();

  const foot = $("#foot");
  if (foot) foot.outerHTML = `<footer class="foot"><div class="wrap">
    <div><a class="brand" href="/">${MARK}Pennyweight</a>
      <p>Payments middleware for AI agents and MCP builders on Solana. Price a tool in USDC, or give an agent a budget it cannot overspend.</p>
      <span class="pill tag"><i class="dot"></i>Solana mainnet · USDC</span></div>
    <div><h4>Product</h4><a href="/seller">Sell a tool</a><a href="/buyer">Run an agent</a><a href="/#try">Try the budget</a><a href="/#proof">Mainnet proof</a></div>
    <div><h4>Reference</h4><a href="/docs#quickstart">Quickstart</a><a href="/docs#rules">Refusal rules</a><a href="/docs#limits">Limits</a><a href="/#faq">FAQ</a></div>
    <div><h4>Project</h4><a href="${REPO}" target="_blank" rel="noopener">GitHub ↗</a><a href="/docs#data">Data and attribution</a><a href="#top" class="top">Back to top ↑</a></div></div>
    <div class="legal"><div class="wrap"><span><a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">Powered by CoinGecko API</a> · <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">On-chain data provided by GeckoTerminal</a></span></div></div></footer>`;
  document.body.id = document.body.id || "top";

  // ---- ticker: the real ledger of the test round ----
  const tk = $("[data-ticker]");
  if (tk) {
    const items = [
      ...PROOF.txs.map((t) => `<div class="tick">echo <em>0.001000 USDC</em> <em>${shortSig(t)}</em> <span class="ok">SETTLED</span></div>`),
      `<div class="tick">echo <em>4th call</em> <em>OVER_TOTAL_CAP</em> <span class="no">BLOCKED</span></div>`,
      `<div class="tick">other <em>not on allowlist</em> <em>UNKNOWN_TOOL</em> <span class="no">BLOCKED</span></div>`,
    ].join("");
    tk.innerHTML = `<b>Ledger</b><div style="overflow:hidden;flex:1"><div class="track">${items}${items}</div></div>`;
  }

  // ---- proof table ----
  const pf = $("[data-proof]");
  if (pf) pf.innerHTML = `<table><thead><tr><th>#</th><th>Tool</th><th>Amount</th><th>Network fee</th><th>Signature</th></tr></thead><tbody>${
    PROOF.txs.map((t, i) => `<tr><td class="mono">${i + 1}</td><td class="mono">echo</td><td class="mono">0.001000 USDC</td><td class="mono">10,001 lamports</td><td class="mono"><a class="mut" href="${scan(t)}" target="_blank" rel="noopener">${shortSig(t)} ↗</a></td></tr>`).join("")}</tbody></table>`;

  // ---- tabs and copy ----
  $$("[data-tabs]").forEach((box) => {
    const btns = $$("[data-t]", box), panes = $$("[data-pane]", box);
    const show = (k) => { btns.forEach((b) => b.setAttribute("aria-selected", String(b.dataset.t === k))); panes.forEach((p) => p.classList.toggle("hide", p.dataset.pane !== k)); };
    btns.forEach((b) => b.addEventListener("click", () => show(b.dataset.t)));
    show(btns[0]?.dataset.t);
  });
  const wireCopy = () => $$(".codebox").forEach((box) => {
    if ($(".copy", box)) return;
    const b = document.createElement("button"); b.className = "copy"; b.textContent = "Copy"; box.appendChild(b);
    b.addEventListener("click", async () => { try { await navigator.clipboard.writeText($("pre", box).textContent); b.textContent = "Copied"; } catch { b.textContent = "Select + copy"; } setTimeout(() => (b.textContent = "Copy"), 1400); });
  });

  // ---- budget planner ----
  $$("[data-calc]").forEach((box) => {
    const total = $("[name=total]", box), price = $("[name=price]", box), out = $("[data-out]", box), left = $("[data-left]", box);
    const run = () => {
      const t = toMicro(total.value), p = toMicro(price.value);
      if (!(t > 0) || !(p > 0)) { out.textContent = "–"; left.textContent = "Enter a budget and a price."; return; }
      const n = Math.floor(t / p);
      out.textContent = n.toLocaleString("en-GB") + (n === 1 ? " call" : " calls");
      left.textContent = `Spend stops at $${money(n * p)}. $${money(t - n * p)} stays unspent. The network fee (about 10,001 lamports per settle) is paid by the seller's fee payer, not from this budget.`;
    };
    $$("input", box).forEach((i) => i.addEventListener("input", run)); run();
  });

  // ---- budget simulator: the same rules the proxy applies, run in the page. No money moves. ----
  $$("[data-sim]").forEach((box) => {
    const TOOLS = { echo: { price: 1000, allowed: true }, token_risk_brief: { price: 5000, allowed: true }, other: { price: 1000, allowed: false } };
    box.innerHTML = `<div class="grid2">
      <div><div class="row2"><div class="field"><label>Total budget (USD)</label><input name="total" value="0.003" inputmode="decimal"></div>
        <div class="field"><label>Per-call cap (USD)</label><input name="cap" value="0.002" inputmode="decimal"></div></div>
        <div class="field"><label>Agent calls tool</label><select name="tool">
          <option value="echo">echo · $0.001 · on the allowlist</option>
          <option value="token_risk_brief">token_risk_brief · $0.005 · on the allowlist</option>
          <option value="other">other · $0.001 · NOT on the allowlist</option></select></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn sm" data-call><span>Call tool</span><i>→</i></button>
          <button class="btn sm plain" data-kill><span>Stop all payments</span></button><button class="btn sm plain" data-reset><span>Reset</span></button></div>
        <p class="note">Simulation of the proxy's rules. No wallet, no network, no money.</p></div>
      <div><div class="rh"><span>Budget</span><span data-state class="stamp">ACTIVE</span></div>
        <div class="rt" data-rem>0.003000<small> USDC left</small></div><div class="meter"><i data-fill style="width:0"></i></div>
        <div class="log" data-log></div></div></div>`;
    let spent = 0, killed = false;
    const q = (s) => $(s, box), log = q("[data-log]");
    const paint = () => {
      const t = toMicro(q("[name=total]").value) || 0;
      q("[data-rem]").innerHTML = `${usd(Math.max(0, t - spent))}<small> USDC left</small>`;
      q("[data-fill]").style.width = (t ? Math.min(100, (spent / t) * 100) : 0) + "%";
      const s = q("[data-state]"); s.textContent = killed ? "STOPPED" : "ACTIVE"; s.className = "stamp" + (killed ? " no" : "");
      q("[data-kill] span").textContent = killed ? "Resume payments" : "Stop all payments";
    };
    const add = (name, ok, text) => { const d = document.createElement("div"); d.innerHTML = `<span>${esc(name)}</span><span class="${ok ? "s-settled" : "s-blocked"}">${esc(text)}</span>`; log.prepend(d); };
    q("[data-call]").addEventListener("click", () => {
      const t = toMicro(q("[name=total]").value), cap = toMicro(q("[name=cap]").value), name = q("[name=tool]").value, tool = TOOLS[name];
      if (!(t > 0) || !(cap > 0)) return add(name, false, "invalid_amount");
      if (killed) return add(name, false, "killed");
      if (!tool.allowed) return add(name, false, "unknown_tool");
      if (tool.price > cap) return add(name, false, "over_per_call_cap");
      if (spent + tool.price > t) return add(name, false, "over_total_cap");
      spent += tool.price; add(name, true, `settled ${usd(tool.price)}`); paint();
    });
    q("[data-kill]").addEventListener("click", () => { killed = !killed; paint(); });
    q("[data-reset]").addEventListener("click", () => { spent = 0; killed = false; log.innerHTML = ""; paint(); });
    $$("input", box).forEach((i) => i.addEventListener("input", paint)); paint();
  });

  // ---- seller builder ----
  const sb = $("[data-seller-builder]");
  if (sb) {
    const f = (n) => $(`[name=${n}]`, sb).value.trim();
    const set = (id, text) => { $(id).textContent = text; };
    const run = () => {
      const service = f("service") || "My MCP service", tool = f("tool"), price = f("price") || "$0.005", payTo = f("payto"), desc = f("desc") || "What this tool returns";
      const warn = [];
      if (!/^[a-z][a-z0-9_]{1,63}$/.test(tool)) warn.push("Tool name: lower-case letters, digits and underscores, starting with a letter (2 to 64 characters).");
      if (!/^\$\d+(\.\d+)?$/.test(price)) warn.push('Price looks like "$0.005".');
      if (payTo && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo)) warn.push("Pay-to is not a valid Solana address.");
      $("[data-warn]", sb).innerHTML = warn.map((w) => `<div class="s-unresolved">• ${esc(w)}</div>`).join("");
      const manifest = { service, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payTo: payTo || "<your wallet address>", tools: [{ name: tool || "tool_name", description: desc, price, tags: [] }] };
      set("#out-manifest", JSON.stringify(manifest, null, 2));
      set("#out-lib", `import { z } from "zod";
import { createSeller, createLocalFacilitator, serveHttp } from "@pennyweight/seller";
import { loadSigner } from "@pennyweight/buyer";

// The fee payer is a wallet that holds a little SOL. It pays the network fee, so buyers need USDC only.
const feePayer = await loadSigner("./fee-payer.json");
const facilitator = createLocalFacilitator({ feePayer, rpcUrl: process.env.SOLANA_RPC_URL! });

const seller = await createSeller({
  payTo: "${payTo || "<your wallet address>"}",
  facilitator,
  serviceName: ${JSON.stringify(service)},
  tools: [{
    name: ${JSON.stringify(tool || "tool_name")},
    description: ${JSON.stringify(desc)},
    price: ${JSON.stringify(price)},
    inputSchema: { text: z.string() },
    handler: async ({ text }) => ({ content: [{ type: "text", text: String(text) }] }),
  }],
});

serveHttp({ newServer: seller.newServer, manifest: seller.manifest, port: 8788 });`);
      set("#out-cli", `# the built-in demo tools (CoinGecko on-chain data) behind USDC prices
# needs COINGECKO_PRO_API_KEY and SOLANA_RPC_URL in .env
npm run sell -- --pay-to ${payTo || "<your wallet address>"} --fee-payer ./fee-payer.json --port 8788`);
    };
    $$("input,textarea", sb).forEach((i) => i.addEventListener("input", run)); run(); wireCopy();
  }

  // ---- buyer builder ----
  const bb = $("[data-buyer-builder]");
  if (bb) {
    const f = (n) => $(`[name=${n}]`, bb).value.trim();
    $("[name=os]", bb).value = navigator.userAgent.includes("Windows") ? "win" : "unix";
    const run = () => {
      const url = f("url") || "http://127.0.0.1:8788/mcp", budget = f("budget") || "0.05", cap = f("cap") || "0.01", exp = f("expires") || "60m";
      const tool = f("tool") || "token_risk_brief", payTo = f("payto") || "<seller pay-to address>", key = f("key") || "./payer.json", dash = f("dash") || "8787";
      const warn = [];
      if (!/^\d+(\.\d+)?$/.test(budget) || !/^\d+(\.\d+)?$/.test(cap)) warn.push("Budget and per-call cap are plain dollar amounts such as 0.05.");
      else if (parseFloat(cap) > parseFloat(budget)) warn.push("The per-call cap is larger than the total budget, so the total will always bind first.");
      if (!/^\d+(m|h)$/.test(exp)) warn.push("Expiry looks like 30m or 2h.");
      $("[data-warn]", bb).innerHTML = warn.map((w) => `<div class="s-unresolved">• ${esc(w)}</div>`).join("");
      const args = ["--upstream-url", url, "--budget", budget, "--per-call", cap, "--expires", exp, "--allow", `${tool}=${payTo}`, "--keypair", key, "--dashboard", dash];
      $("#out-cmd").textContent = "npm run buy -- " + args.join(" ");
      // MCP clients start the command without a shell, and on Windows that cannot find npm (it is npm.cmd).
      const npm = ["--silent", "--prefix", "<path-to-pennyweight>", "run", "buy", "--", ...args];
      const server = f("os") === "win" ? { command: "cmd", args: ["/c", "npm", ...npm] } : { command: "npm", args: npm };
      $("#out-mcp").textContent = JSON.stringify({ mcpServers: { pennyweight: server } }, null, 2);
    };
    $$("input,select", bb).forEach((i) => i.addEventListener("input", run)); run(); wireCopy();
  }
  // ---- motion: progress bar, nav state, scroll reveals, counters, tx links ----
  $$("[data-sigshort]").forEach((el) => { el.textContent = shortSig(PROOF.txs[Number(el.dataset.sigshort)]); });
  $$("[data-tx]").forEach((a) => { a.href = scan(PROOF.txs[Number(a.dataset.tx)]); a.target = "_blank"; a.rel = "noopener"; });
  const bar = document.createElement("div"); bar.className = "progress"; document.body.appendChild(bar);
  const navEl = $(".nav"); let tick = false;
  const onScroll = () => {
    if (tick) return; tick = true;
    requestAnimationFrame(() => {
      const h = document.documentElement.scrollHeight - innerHeight;
      bar.style.transform = `scaleX(${h > 0 ? Math.min(1, scrollY / h) : 0})`;
      navEl?.classList.toggle("scrolled", scrollY > 8); tick = false;
    });
  };
  addEventListener("scroll", onScroll, { passive: true }); onScroll();

  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const sel = ".sechead,.panel,.rule8,.tbl,.flow,.faq details,.phead .wrap>*,.doc>h2,.doc>.tbl,.doc>.codebox,.doc>.callout,.band,.feat,.numbers,.cta";
  if ("IntersectionObserver" in window && !still) {
    const io = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });
    $$(sel).forEach((el) => {
      if (el.closest(".herogrid") || el.closest(".rv")) return;
      el.classList.add("rv");
      const sibs = [...el.parentElement.children].filter((c) => c.matches(sel));
      el.style.setProperty("--d", Math.min(sibs.indexOf(el), 5) * 70 + "ms");
      io.observe(el);
    });
    const cio = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (!e.isIntersecting) return; cio.unobserve(e.target);
      const end = Number(e.target.dataset.count), t0 = performance.now();
      const step = (t) => { const k = Math.min(1, (t - t0) / 1100); e.target.textContent = String(Math.round(end * (1 - Math.pow(1 - k, 3)))); if (k < 1) requestAnimationFrame(step); };
      e.target.textContent = "0"; requestAnimationFrame(step);
    }), { threshold: 0.6 });
    $$("[data-count]").forEach((el) => cio.observe(el));
  }
  wireCopy();
})();
