// The three real CoinGecko tools, sold through the vault program and paid end to end on DEVNET:
//   agent -> buyer proxy (real CLI) -> seller (real CLI, --devnet-vault) -> facilitator (real CLI) -> vault program
//   npx tsx scripts/devnet-coingecko-e2e.ts
// The tools read CoinGecko's live Pro API with the key in .env (1 request per tool run); the payment is a throwaway devnet token.
// CoinGecko responses are shown on screen only: nothing derived from them is written to a file. Only public values go to
// docs/devnet-coingecko-proof.txt and deployments/devnet.json (tool names, prices, signatures, sizes, attribution, counts).
// A shared request count and cap can be set with PW_CG_COUNT_FILE and PW_CG_MAX (see scripts/cg-counter.mjs).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signature as toSignature } from "@solana/kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BRAND, shortAddress, type LedgerRow } from "@pennyweight/core";
import { CoinGecko, coingeckoTools } from "@pennyweight/tools-coingecko";
import {
  accountData, ataOf, budgetPda, createBudgetIx, decodeBudget, decodeTool, depositIx, registerToolIx, send, toolIdFor, toolPda,
  VAULT_PROGRAM_ID, REGISTRY_PROGRAM_ID,
} from "@pennyweight/vault";
import { devnet, ensureMint, ensureTokens, explorer, key, keyFile, OUT, ROOT, tokenBalance, topUp, transcript } from "./devnet-common";

const SOL = "So11111111111111111111111111111111111111112";
/** "$0.005" -> 5000 base units of a 6-decimal token. */
const baseUnits = (price: string) => BigInt(Math.round(Number(price.replace("$", "")) * 1e6));

const freePort = () => new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => done(port));
  });
});

/** Collects a child's stderr lines and waits for the one that says it is ready. */
function lines(stream: NodeJS.ReadableStream) {
  const seen: string[] = [];
  let rest = "";
  stream.on("data", (chunk) => {
    const parts = (rest + String(chunk)).split("\n");
    rest = parts.pop()!;
    seen.push(...parts.map((p) => p.trimEnd()));
  });
  return {
    seen,
    async until(needle: string, child?: ChildProcess, ms = 90_000) {
      const end = Date.now() + ms;
      while (!seen.some((l) => l.includes(needle))) {
        if (Date.now() > end || (child && child.exitCode !== null)) throw new Error(`a child process did not become ready: ${seen.slice(-3).join(" | ")}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    },
  };
}

const readLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

async function main() {
  const out = transcript();
  const { rpc } = await devnet();
  const [deployer, owner, agent, seller, facilitatorKey, mintKey] = await Promise.all(["deployer", "owner", "agent", "seller", "facilitator", "mint"].map(key));
  const mint = mintKey!.address;

  // The tools as the seller CLI will serve them (names and prices only; this client never makes a request).
  const tools = coingeckoTools(new CoinGecko({ apiKey: "unused" })).map((t) => ({ name: t.name, price: t.price as string, units: baseUnits(t.price as string) }));
  const total = tools.reduce((sum, t) => sum + t.units, 0n);
  const perCall = tools.reduce((m, t) => (t.units > m ? t.units : m), 0n);

  out.say(`Pennyweight: three CoinGecko tools paid end to end on Solana DEVNET, ${new Date().toISOString()}`);
  out.say("Data:    the tools read CoinGecko's live Pro API with the project owner's own CoinGecko key (one CoinGecko request per tool run).");
  out.say("Payment: a throwaway devnet test token through the vault program. No real money, no mainnet transaction.");
  out.say("Path:    agent -> buyer proxy (CLI) -> seller (CLI, packages/seller/src/cli.ts --devnet-vault) -> facilitator (CLI) -> vault program");
  out.say("No CoinGecko response is stored in this file or in any other file by this run.");
  out.say(`vault program    ${VAULT_PROGRAM_ID}`);
  out.say(`registry program ${REGISTRY_PROGRAM_ID}`);
  out.say(`owner ${shortAddress(owner!.address)}  agent ${shortAddress(agent!.address)}  seller ${shortAddress(seller!.address)}  fee payer ${shortAddress(facilitatorKey!.address)}  test mint ${shortAddress(mint)}`);

  await topUp(rpc, deployer!, owner!.address, 10_000_000n);
  await topUp(rpc, deployer!, seller!.address, 5_000_000n);
  await topUp(rpc, deployer!, facilitatorKey!.address, 5_000_000n);
  await ensureMint(rpc, deployer!, mintKey!);
  await ensureTokens(rpc, deployer!, owner!.address, mint, total);
  const sellerToken = await ensureTokens(rpc, deployer!, seller!.address, mint, 0n);

  // Registry: one tool account per tool, with the price the seller will quote. An existing account is reused if it matches.
  const accounts: Record<string, string> = {};
  const registered: Record<string, string> = {};
  for (const t of tools) {
    const toolId = toolIdFor(`coingecko:${t.name}`);
    const account = await toolPda(seller!.address, toolId);
    const existing = await accountData(rpc, account);
    if (existing) {
      const d = decodeTool(existing.data);
      if (d.pricePerCall !== t.units || d.payee !== seller!.address || d.mint !== mint || !d.active) throw new Error(`the registry account for ${t.name} exists with other terms`);
    } else {
      registered[t.name] = await send(rpc, deployer!, [await registerToolIx({ seller: seller!, toolId, payee: seller!.address, mint, price: t.units })]);
    }
    accounts[t.name] = account;
  }
  const id = BigInt(Date.now());
  const budget = await budgetPda(owner!.address, id);
  const created = await send(rpc, deployer!, [await createBudgetIx({
    owner: owner!, id, agent: agent!.address, mint, totalCap: total, perCallCap: perCall,
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3600), sellers: [seller!.address],
  })]);
  const deposited = await send(rpc, deployer!, [await depositIx({ owner: owner!, budget, mint, amount: total })]);
  out.say();
  out.say(`registry accounts: ${tools.map((t) => `${t.name} ${shortAddress(accounts[t.name]!)} (price ${t.units})`).join(", ")}`);
  out.say(`budget account ${shortAddress(budget)}: total cap ${total}, per call cap ${perCall}, deposit ${total}, one seller, expires in 1 hour`);
  for (const [name, sig] of Object.entries(registered)) out.say(`setup: register ${name}: ${sig}`);
  out.say(`setup: create budget: ${created}`);
  out.say(`setup: deposit ${total}: ${deposited}`);
  out.say();

  const stateDir = mkdtempSync(join(tmpdir(), "pw-cg-buyer-"));
  const sellerState = mkdtempSync(join(tmpdir(), "pw-cg-seller-"));
  const cgFile = process.env.PW_CG_COUNT_FILE ?? join(sellerState, "coingecko-requests.log");
  const cgBefore = readLines(cgFile).length;
  const facilitatorPort = await freePort();
  const sellerPort = await freePort();
  const facilitator = spawn(process.execPath, [
    "--import", "tsx", "packages/facilitator/src/cli.ts", "--fee-payer", keyFile("facilitator"), "--network", "devnet",
    "--vault-program", VAULT_PROGRAM_ID, "--pay-to", seller!.address, "--asset", mint, "--port", String(facilitatorPort),
  ], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
  const facilitatorLog = lines(facilitator.stderr!);
  // The real seller CLI, started the way the README says for devnet; it reads COINGECKO_PRO_API_KEY from .env itself.
  const sellerProc = spawn(process.execPath, [
    "--import", "tsx", "--import", pathToFileURL(join(ROOT, "scripts", "cg-counter.mjs")).href, "packages/seller/src/cli.ts",
    "--pay-to", seller!.address, "--facilitator-url", `http://127.0.0.1:${facilitatorPort}`, "--devnet-vault", mint,
    ...tools.flatMap((t) => ["--tool-account", `${t.name}=${accounts[t.name]}`]), "--port", String(sellerPort), "--state-dir", sellerState,
  ], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, PW_CG_COUNT_FILE: cgFile } });
  const sellerLog = lines(sellerProc.stderr!);
  const client = new Client({ name: "coingecko-e2e-agent", version: "0.1.0" });
  try {
    await facilitatorLog.until("facilitator on", facilitator);
    await sellerLog.until("seller on", sellerProc);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import", "tsx", "packages/buyer/src/cli.ts", "--upstream-url", `http://127.0.0.1:${sellerPort}/mcp`,
        "--budget", (Number(total) / 1e6).toString(), "--per-call", (Number(perCall) / 1e6).toString(),
        ...tools.flatMap((t) => ["--allow", `${t.name}=${seller!.address}`]),
        "--keypair", keyFile("agent"), "--vault", `${owner!.address}:${id}`, "--state-dir", stateDir,
      ],
      cwd: ROOT,
      env: process.env as Record<string, string>,
      stderr: "pipe",
    });
    const proxyLog = lines(transport.stderr as unknown as NodeJS.ReadableStream);
    await client.connect(transport);
    await proxyLog.until("proxy ready");
    const listed = (await client.listTools()).tools.map((t) => t.name);
    out.say(`tools the agent sees: ${listed.join(", ")}`);
    out.say(`buyer proxy: budget ${Number(total) / 1e6}, per call ${Number(perCall) / 1e6}, paying only the seller's wallet`);
    out.say();

    const ledgerFile = join(stateDir, "ledger.jsonl");
    const ledger = () => readLines(ledgerFile).map((l) => JSON.parse(l) as LedgerRow);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
      return { text: (res.content as Array<{ text?: string }>)[0]?.text ?? "", isError: res.isError === true };
    };

    const paid: Array<{ tool: string; amount: string; signature: string; responseBytes: number; attribution: string[] }> = [];
    let pool = "";
    const plan: Array<{ tool: string; args: () => Record<string, unknown>; show: (j: any) => string }> = [
      { tool: "token_risk_brief", args: () => ({ mint: SOL }), show: (j) => `price ${j.tokenPriceUsd} USD, ${j.pools} pools (${j.poolsUsed} used), top pool ${j.topPool?.name}` },
      { tool: "pool_momentum", args: () => ({ pool, token: SOL, hours: 48 }), show: (j) => `${j.candles} candles, return ${j.returnPct}%, newest candle ${j.newestAgeMinutes} min old` },
      { tool: "trending_screen", args: () => ({ minLiquidityUsd: 50_000, minVolumeUsd: 10_000, limit: 5 }), show: (j) => `${j.considered} considered, ${j.returned} returned, first ${j.pools?.[0]?.name}` },
    ];
    for (const [n, step] of plan.entries()) {
      const answer = await call(step.tool, step.args());
      const row = ledger().at(-1);
      if (answer.isError || row?.status !== "settled" || !row.tx) throw new Error(`call ${n + 1} (${step.tool}) did not settle: ${answer.text.slice(0, 200)} ${row?.code ?? ""}`);
      const json = JSON.parse(answer.text);
      if (step.tool === "token_risk_brief") pool = json.topPool.address;
      const attribution: string[] = json.attribution;
      if (JSON.stringify(attribution) !== JSON.stringify(BRAND.attribution)) throw new Error(`${step.tool} did not return the attribution text`);
      const responseBytes = Buffer.byteLength(answer.text);
      paid.push({ tool: step.tool, amount: row.amount, signature: row.tx, responseBytes, attribution });
      console.log(`  (screen only) ${step.tool}: ${step.show(json)}`);
      out.say(`call ${n + 1}: ${step.tool}, paid ${row.amount} base units (${Number(row.amount) / 1e6} test token) through the vault`);
      out.say(`  settlement ${row.tx}`);
      out.say(`  ${explorer(row.tx)}`);
      out.say(`  response ${responseBytes} bytes; attribution returned: ${attribution.map((a) => `"${a}"`).join(", ")}`);
    }

    const opsBefore = facilitatorLog.seen.filter((l) => l.includes("op=")).length;
    const requestsBefore = readLines(cgFile).length;
    const fourth = await call("token_risk_brief", { mint: SOL });
    const blocked = ledger().at(-1);
    if (!fourth.isError || blocked?.status !== "blocked" || blocked.code !== "over_total_cap") throw new Error(`call 4 was not refused by the proxy: ${fourth.text.slice(0, 200)}`);
    if (facilitatorLog.seen.filter((l) => l.includes("op=")).length !== opsBefore) throw new Error("the facilitator was asked about call 4");
    if (readLines(cgFile).length !== requestsBefore) throw new Error("the tool ran for call 4");
    out.say();
    out.say(`call 4: token_risk_brief again -> ${fourth.text}`);
    out.say("  refused by the PROXY (over_total_cap) before anything was signed; the facilitator was not asked and the tool made no CoinGecko request");
    out.say();

    // ---- counters ----
    const requests = readLines(cgFile).slice(cgBefore).map((l) => l.slice(l.indexOf(" ") + 1));
    const earned = readLines(join(sellerState, "earnings.jsonl")).map((l) => JSON.parse(l) as LedgerRow & { tx?: string });
    const verifies = facilitatorLog.seen.filter((l) => l.includes("op=verify") && l.includes("ok=true")).length;
    const settles = facilitatorLog.seen.filter((l) => l.includes("op=settle") && l.includes("ok=true")).length;
    out.say("Counters (paid calls: 3)");
    out.say(`  CoinGecko requests made by the seller's tools during this run: ${requests.length}`);
    for (const r of requests) out.say(`    ${r}`);
    out.say(`  seller earnings rows (settled): ${earned.filter((r) => r.status === "settled").length}, facilitator verify ok: ${verifies}, settle ok: ${settles}`);
    if (requests.length !== paid.length) throw new Error(`the tools made ${requests.length} CoinGecko requests for ${paid.length} paid calls`);
    if (earned.filter((r) => r.status === "settled").length !== paid.length || settles !== paid.length || verifies < paid.length) throw new Error("the seller or facilitator counts do not match the paid calls");
    if (!paid.every((p) => earned.some((r) => r.id === p.signature || r.tx === p.signature))) throw new Error("a settlement is missing from the seller's earnings ledger");
    out.say();

    // ---- proof from the chain, not from our own logs ----
    out.say("Checked on chain (getTransaction and the Budget account on devnet)");
    const vaultToken = await ataOf(budget, mint);
    const moved: Array<{ tool: string; signature: string; payeeReceived: string; vaultPaid: string }> = [];
    for (const p of paid) {
      const expected = tools.find((t) => t.name === p.tool)!.units;
      let tx = null;
      for (let i = 0; i < 20 && !tx; i++) {
        tx = await rpc.getTransaction(toSignature(p.signature), { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
        if (!tx) await new Promise((r) => setTimeout(r, 1500));
      }
      if (!tx?.meta) throw new Error(`${p.signature} was not found on chain`);
      const keys = tx.transaction.message.accountKeys.map(String);
      const change = (account: string) => {
        const at = (list: typeof tx.meta.preTokenBalances) => BigInt(list?.find((b) => Number(b.accountIndex) === keys.indexOf(account))?.uiTokenAmount.amount ?? "0");
        return at(tx.meta!.postTokenBalances) - at(tx.meta!.preTokenBalances);
      };
      const invoked = (tx.meta.logMessages ?? []).includes(`Program ${VAULT_PROGRAM_ID} success`);
      const received = change(sellerToken);
      const spent = -change(vaultToken);
      if (tx.meta.err !== null || !invoked || received !== expected || spent !== expected || p.amount !== expected.toString()) throw new Error(`${p.signature} failed the chain check`);
      moved.push({ tool: p.tool, signature: p.signature, payeeReceived: received.toString(), vaultPaid: spent.toString() });
      out.say(`  ${p.tool}: ${p.signature.slice(0, 16)}...: succeeded, invoked the vault program, payee token account +${received}, vault -${spent}`);
    }
    const account = await accountData(rpc, budget);
    if (!account || account.owner !== VAULT_PROGRAM_ID) throw new Error("the Budget account is missing");
    const b = decodeBudget(account.data);
    const decoded = {
      totalCap: b.totalCap.toString(), perCallCap: b.perCallCap.toString(), spent: b.spent.toString(), callCount: b.callCount.toString(),
      killed: b.killed, expiresAt: b.expiresAt.toString(), vaultBalance: (await tokenBalance(rpc, vaultToken)).toString(),
    };
    out.say(`  Budget account: spent = ${decoded.spent}, call_count = ${decoded.callCount}, killed = ${decoded.killed}, total_cap = ${decoded.totalCap}, per_call_cap = ${decoded.perCallCap}, vault balance = ${decoded.vaultBalance}`);
    if (b.spent !== total || b.callCount !== 3n || b.killed) throw new Error("the Budget account does not show the three payments");

    out.save("docs/devnet-coingecko-proof.txt");
    const deploymentFile = join(OUT, "deployments", "devnet.json");
    const deployment = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : {};
    deployment.coingeckoEndToEnd = {
      date: new Date().toISOString(), testMint: mint, budgetAccount: budget,
      tools: tools.map((t) => ({ name: t.name, priceBaseUnits: t.units.toString(), registryAccount: accounts[t.name] })),
      setup: { registerTools: registered, createBudget: created, deposit: deposited },
      calls: paid.map((p, i) => ({ ...p, explorer: explorer(p.signature), chain: moved[i] })),
      budget: decoded,
      refusals: [{ what: "4th call through the proxy (token_risk_brief)", layer: "proxy", error: "over_total_cap" }],
      counters: { paidCalls: paid.length, coingeckoRequests: requests.length, sellerEarningsRows: earned.length, facilitatorVerifyOk: verifies, facilitatorSettleOk: settles },
    };
    writeFileSync(deploymentFile, JSON.stringify(deployment, null, 2) + "\n");
  } finally {
    await client.close().catch(() => {});
    sellerProc.kill();
    facilitator.kill();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(sellerState, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
