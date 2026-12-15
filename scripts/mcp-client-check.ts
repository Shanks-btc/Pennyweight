// A real MCP client (the MCP SDK's stdio client) starts the buyer proxy exactly as the README's MCP config says, with no environment
// passed in (as a desktop MCP client does), and talks to a seller on devnet through the vault scheme:
//   npx tsx scripts/mcp-client-check.ts
// Checks: tools/list; a paid call that settles on chain; pennyweight_budget; pennyweight_kill and the refusal after it; and a server URL
// with two query parameters ("&"), which the Windows `cmd /c` form needs quoted. Public values only go to docs/mcp-client-check.txt.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signature as toSignature } from "@solana/kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { z } from "zod";
import { SOLANA_DEVNET, shortAddress, type LedgerRow } from "@pennyweight/core";
import { createSeller } from "@pennyweight/seller";
import { accountData, ataOf, budgetPda, createBudgetIx, decodeTool, depositIx, registerToolIx, send, toolIdFor, toolPda, VAULT_PROGRAM_ID, VaultSvmServerScheme } from "@pennyweight/vault";
import { serveHttp } from "../packages/seller/src/serve";
import { devnet, ensureMint, ensureTokens, explorer, key, keyFile, ROOT, topUp, transcript } from "./devnet-common";

const PRICE = 1000n;
const freePort = () => new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as AddressInfo; probe.close(() => done(port)); });
});

function lines(stream: NodeJS.ReadableStream) {
  const seen: string[] = [];
  let rest = "";
  stream.on("data", (chunk) => { const parts = (rest + String(chunk)).split("\n"); rest = parts.pop()!; seen.push(...parts.map((p) => p.trimEnd())); });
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

async function main() {
  const out = transcript();
  const placeholder = (s: string) => s.split(ROOT).join("<path-to-pennyweight>").split(ROOT.replace(/\\/g, "/")).join("<path-to-pennyweight>");
  const { rpc } = await devnet();
  const [deployer, owner, agent, seller, facilitatorKey, mintKey] = await Promise.all(["deployer", "owner", "agent", "seller", "facilitator", "mint"].map(key));
  const mint = mintKey!.address;
  const windows = process.platform === "win32";

  out.say(`MCP client check on Solana DEVNET (test token), ${new Date().toISOString()}`);
  out.say(`client: @modelcontextprotocol/sdk StdioClientTransport on ${process.platform}, node ${process.version}; no environment is passed to the buyer, as a desktop client does`);

  await topUp(rpc, deployer!, owner!.address, 10_000_000n);
  await topUp(rpc, deployer!, seller!.address, 5_000_000n);
  await topUp(rpc, deployer!, facilitatorKey!.address, 5_000_000n);
  await ensureMint(rpc, deployer!, mintKey!);
  await ensureTokens(rpc, deployer!, owner!.address, mint, 6000n);
  const sellerToken = await ensureTokens(rpc, deployer!, seller!.address, mint, 0n);
  const toolId = toolIdFor("mcp-client-check:echo");
  const tool = await toolPda(seller!.address, toolId);
  const existing = await accountData(rpc, tool);
  if (existing) {
    const d = decodeTool(existing.data);
    if (d.pricePerCall !== PRICE || d.payee !== seller!.address || d.mint !== mint || !d.active) throw new Error("the echo registry account exists with other terms");
  } else {
    await send(rpc, deployer!, [await registerToolIx({ seller: seller!, toolId, payee: seller!.address, mint, price: PRICE })]);
  }
  const id = BigInt(Date.now());
  const budget = await budgetPda(owner!.address, id);
  await send(rpc, deployer!, [await createBudgetIx({
    owner: owner!, id, agent: agent!.address, mint, totalCap: 6000n, perCallCap: 2000n,
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3600), sellers: [seller!.address],
  })]);
  await send(rpc, deployer!, [await depositIx({ owner: owner!, budget, mint, amount: 6000n })]);
  const vaultToken = await ataOf(budget, mint);
  out.say(`devnet vault budget ${shortAddress(budget)} (total 6000, per call 2000, test token); echo tool price ${PRICE}; seller ${shortAddress(seller!.address)}`);
  out.say();

  const facilitatorPort = await freePort();
  const facilitator = spawn(process.execPath, [
    "--import", "tsx", "packages/facilitator/src/cli.ts", "--fee-payer", keyFile("facilitator"), "--network", "devnet",
    "--vault-program", VAULT_PROGRAM_ID, "--pay-to", seller!.address, "--asset", mint, "--port", String(facilitatorPort),
  ], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
  const facilitatorLog = lines(facilitator.stderr!);
  let httpServer: ReturnType<typeof serveHttp> | undefined;
  const stateDirs: string[] = [];
  const settled: string[] = [];
  try {
    await facilitatorLog.until("facilitator on", facilitator);
    let toolRuns = 0;
    const sell = await createSeller({
      payTo: seller!.address, facilitator: new HTTPFacilitatorClient({ url: `http://127.0.0.1:${facilitatorPort}` }), network: SOLANA_DEVNET,
      serviceName: "Pennyweight MCP client check", scheme: { server: new VaultSvmServerScheme({ mint, decimals: 6 }), extraFor: () => ({ tool }) },
      tools: [{ name: "echo", description: "Echoes the text back.", price: "$0.001", inputSchema: { text: z.string() },
        handler: async (a) => { toolRuns++; return { content: [{ type: "text", text: String(a.text) }] }; } }],
    });
    const sellerPort = await freePort();
    httpServer = serveHttp({ newServer: sell.newServer, manifest: sell.manifest, port: sellerPort });
    const requestUrls: string[] = [];
    httpServer.on("request", (req) => { if (req.method === "POST") requestUrls.push(req.url ?? ""); });

    // The three ways to start the buyer. The first two are the README's two snippets; the third is the alternative the README gives for "&".
    const npmArgs = (flags: string[]) => ["--silent", "--prefix", ROOT, "run", "buy", "--", ...flags];
    const forms = {
      "README, Windows form (cmd /c npm ...)": (flags: string[]) => ({ command: "cmd", args: ["/c", "npm", ...npmArgs(flags)] }),
      "README, default form (npm ...)": (flags: string[]) => ({ command: "npm", args: npmArgs(flags) }),
      "README, node form (node --import tsx ...)": (flags: string[]) => ({
        command: process.execPath,
        args: ["--import", pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "esm", "index.mjs")).href, join(ROOT, "packages", "buyer", "src", "cli.ts"), ...flags],
      }),
    } as const;
    type Form = keyof typeof forms;

    const flagsFor = (url: string, stateDir: string, budgetUsd: string) => [
      "--upstream-url", url, "--budget", budgetUsd, "--per-call", "0.002", "--allow", `echo=${seller!.address}`,
      "--keypair", keyFile("agent"), "--vault", `${owner!.address}:${id}`, "--state-dir", stateDir,
    ];

    /** Starts the buyer the way a client reads a config entry; returns null (and says why) if it never became ready. */
    async function open(form: Form, url: string, budgetUsd: string, shownAs: string) {
      const stateDir = mkdtempSync(join(tmpdir(), "pw-mcp-"));
      stateDirs.push(stateDir);
      const spec = forms[form](flagsFor(url, stateDir, budgetUsd));
      const transport = new StdioClientTransport({ command: spec.command, args: [...spec.args], stderr: "pipe" });
      const log = lines(transport.stderr as unknown as NodeJS.ReadableStream);
      const client = new Client({ name: "mcp-client-check", version: "0.1.0" });
      out.say(`start: ${form}, server URL ${shownAs}`);
      try {
        await client.connect(transport, { timeout: 120_000 });
        await log.until("proxy ready", undefined, 120_000);
      } catch (e) {
        await client.close().catch(() => {});
        out.say(`  NOT READY: ${placeholder(e instanceof Error ? e.message : String(e))}`);
        for (const l of log.seen.slice(-4)) out.say(`  proxy stderr: ${placeholder(l).slice(0, 200)}`);
        return null;
      }
      const ledger = () => (existsSync(join(stateDir, "ledger.jsonl")) ? readFileSync(join(stateDir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as LedgerRow) : []);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
        return { text: (res.content as Array<{ text?: string }>)[0]?.text ?? "", isError: res.isError === true };
      };
      return { client, call, ledger };
    }
    type Open = NonNullable<Awaited<ReturnType<typeof open>>>;

    const listed = async (s: Open) => {
      const names = (await s.client.listTools()).tools.map((t) => t.name);
      for (const need of ["echo", "pennyweight_budget", "pennyweight_kill"]) if (!names.includes(need)) throw new Error(`tools/list is missing ${need}: ${names.join(", ")}`);
      out.say(`  tools/list: ${names.join(", ")}`);
    };
    const pay = async (s: Open, text: string) => {
      const answer = await s.call("echo", { text });
      const row = s.ledger().at(-1);
      if (answer.isError || row?.status !== "settled" || !row.tx || answer.text !== text) throw new Error(`the paid call did not settle: ${answer.text} ${row?.code ?? ""}`);
      settled.push(row.tx);
      out.say(`  paid call: tool answered "${answer.text}", ${row.amount} base units, settlement ${row.tx}`);
      out.say(`    ${explorer(row.tx)}`);
      return row.tx;
    };
    const budgetNow = async (s: Open) => JSON.parse((await s.call("pennyweight_budget")).text) as { remaining: string; payments: number; killed: unknown; totalCap: string };

    // ---- 1. the full check through the README's Windows form (or the default form off Windows) ----
    const first: Form = windows ? "README, Windows form (cmd /c npm ...)" : "README, default form (npm ...)";
    out.say("1. tools/list, paid call, budget, kill");
    const a = await open(first, `http://127.0.0.1:${sellerPort}/mcp`, "0.004", "http://127.0.0.1:<port>/mcp");
    if (!a) throw new Error("the README's own form did not start the buyer");
    await listed(a);
    const before = await budgetNow(a);
    await pay(a, "first call");
    const after = await budgetNow(a);
    out.say(`  pennyweight_budget: remaining ${before.remaining} -> ${after.remaining}, payments ${before.payments} -> ${after.payments}, killed ${JSON.stringify(after.killed)}`);
    if (before.remaining !== "0.004000" || after.remaining !== "0.003000" || after.payments !== 1) throw new Error("pennyweight_budget does not show the right remaining budget");
    const kill = await a.call("pennyweight_kill");
    const opsBefore = facilitatorLog.seen.filter((l) => l.includes("op=")).length;
    const runsBefore = toolRuns;
    const refused = await a.call("echo", { text: "after kill" });
    const blocked = a.ledger().at(-1);
    out.say(`  pennyweight_kill: "${kill.text}"`);
    out.say(`  next paid call: ${refused.isError ? "refused" : "NOT refused"}: ${refused.text}`);
    if (!refused.isError || blocked?.status !== "blocked" || blocked.code !== "killed") throw new Error("the paid call after pennyweight_kill was not refused as killed");
    if (facilitatorLog.seen.filter((l) => l.includes("op=")).length !== opsBefore || toolRuns !== runsBefore) throw new Error("the refused call reached the facilitator or the tool");
    const stopped = await budgetNow(a);
    out.say(`  pennyweight_budget after the kill: killed ${JSON.stringify(stopped.killed)}, remaining ${stopped.remaining} (the refused call spent nothing)`);
    await a.client.close();
    out.say();

    // ---- 2. the other README forms ----
    out.say("2. the other README forms, one paid call each");
    for (const form of (windows ? ["README, default form (npm ...)", "README, node form (node --import tsx ...)"] : ["README, node form (node --import tsx ...)"]) as Form[]) {
      const s = await open(form, `http://127.0.0.1:${sellerPort}/mcp`, "0.002", "http://127.0.0.1:<port>/mcp");
      if (!s) { out.say("  RESULT: does not start in this client"); continue; }
      await listed(s);
      await pay(s, `form ${form}`);
      out.say("  RESULT: works");
      await s.client.close();
    }
    out.say();

    // ---- 3. a server URL with two query parameters ----
    out.say("3. a server URL with two query parameters (room=alpha&tag=beta)");
    const query = "room=alpha&tag=beta";
    const seenWithQuery = () => requestUrls.some((u) => u.endsWith(`/mcp?${query}`));
    const tries: Array<{ label: string; form: Form; url: string; shown: string }> = [
      { label: "unquoted, node form (no shell involved)", form: "README, node form (node --import tsx ...)", url: `http://127.0.0.1:${sellerPort}/mcp?${query}`, shown: `http://127.0.0.1:<port>/mcp?${query}` },
    ];
    if (windows) {
      tries.push(
        { label: "unquoted, Windows form (cmd /c)", form: "README, Windows form (cmd /c npm ...)", url: `http://127.0.0.1:${sellerPort}/mcp?${query}`, shown: `http://127.0.0.1:<port>/mcp?${query}` },
        { label: "wrapped in double quotes, Windows form (cmd /c)", form: "README, Windows form (cmd /c npm ...)", url: `"http://127.0.0.1:${sellerPort}/mcp?${query}"`, shown: `"http://127.0.0.1:<port>/mcp?${query}"` },
      );
    }
    for (const t of tries) {
      out.say(`  ${t.label}`);
      requestUrls.length = 0;
      const s = await open(t.form, t.url, "0.002", t.shown);
      if (!s) { out.say("    RESULT: broken (the buyer did not start with this URL)"); continue; }
      try {
        await pay(s, "query test");
        out.say(`    RESULT: ${seenWithQuery() ? "works, the seller received both query parameters" : "the call settled but the seller did NOT receive both query parameters"}`);
      } catch (e) {
        out.say(`    RESULT: broken (${placeholder(e instanceof Error ? e.message : String(e)).slice(0, 160)})`);
      }
      await s.client.close();
    }
    out.say();

    // ---- every settlement, from the chain ----
    out.say("Checked on chain");
    for (const sig of settled) {
      let tx = null;
      for (let i = 0; i < 20 && !tx; i++) {
        tx = await rpc.getTransaction(toSignature(sig), { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
        if (!tx) await new Promise((r) => setTimeout(r, 1500));
      }
      if (!tx?.meta) throw new Error(`${sig} was not found on chain`);
      const keys = tx.transaction.message.accountKeys.map(String);
      const change = (account: string) => {
        const at = (list: typeof tx.meta.preTokenBalances) => BigInt(list?.find((b) => Number(b.accountIndex) === keys.indexOf(account))?.uiTokenAmount.amount ?? "0");
        return at(tx.meta!.postTokenBalances) - at(tx.meta!.preTokenBalances);
      };
      const invoked = (tx.meta.logMessages ?? []).includes(`Program ${VAULT_PROGRAM_ID} success`);
      if (tx.meta.err !== null || !invoked || change(sellerToken) !== PRICE || -change(vaultToken) !== PRICE) throw new Error(`${sig} failed the chain check`);
      out.say(`  ${sig.slice(0, 16)}...: succeeded, vault program ran, payee +${PRICE}, vault -${PRICE}`);
    }
    out.say(`${settled.length} paid calls, tool ran ${toolRuns} times`);
    if (toolRuns !== settled.length) throw new Error(`the tool ran ${toolRuns} times for ${settled.length} paid calls`);
    out.save("docs/mcp-client-check.txt");
  } finally {
    httpServer?.closeAllConnections();
    httpServer?.close();
    facilitator.kill();
    for (const d of stateDirs) rmSync(d, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
