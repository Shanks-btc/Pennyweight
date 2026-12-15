// The vault in the payment path, end to end, on devnet:
//   agent -> buyer proxy (real CLI) -> seller -> facilitator (real CLI) -> vault program
//   npx tsx scripts/devnet-e2e.ts
// Then the same limits are tried with the proxy bypassed, and every result is checked against the chain.
// Public values only go to docs/devnet-proof.txt and deployments/devnet.json.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBase64EncodedWireTransaction, signature as toSignature, type Address } from "@solana/kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { z } from "zod";
import { SOLANA_DEVNET, shortAddress, type LedgerRow } from "@pennyweight/core";
import { createSeller } from "@pennyweight/seller";
import {
  accountData, ataOf, budgetPda, createBudgetIx, decodeBudget, depositIx, payIx, REGISTRY_PROGRAM_ID, registerToolIx, send,
  signedTransaction, simulate, toolIdFor, toolPda, VAULT_PROGRAM_ID, VaultSvmServerScheme,
} from "@pennyweight/vault";
import { serveHttp } from "../packages/seller/src/serve";
import { devnet, ensureMint, ensureTokens, explorer, key, keyFile, OUT, ROOT, tokenBalance, topUp, transcript } from "./devnet-common";

const PRICE = 1000n;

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
    async until(needle: string, child?: ChildProcess, ms = 60_000) {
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
  const { rpc } = await devnet();
  const [deployer, owner, agent, seller, facilitatorKey, mintKey] = await Promise.all(["deployer", "owner", "agent", "seller", "facilitator", "mint"].map(key));
  const mint = mintKey!.address;

  out.say(`Pennyweight end to end on Solana DEVNET (test token), ${new Date().toISOString()}`);
  out.say("Path: agent -> buyer proxy -> seller -> facilitator -> vault program");
  out.say(`vault program    ${VAULT_PROGRAM_ID}`);
  out.say(`registry program ${REGISTRY_PROGRAM_ID}`);
  out.say(`owner ${shortAddress(owner!.address)}  agent ${shortAddress(agent!.address)}  seller ${shortAddress(seller!.address)}  fee payer ${shortAddress(facilitatorKey!.address)}`);

  await topUp(rpc, deployer!, owner!.address, 10_000_000n);
  await topUp(rpc, deployer!, seller!.address, 5_000_000n);
  await topUp(rpc, deployer!, facilitatorKey!.address, 5_000_000n);
  await ensureMint(rpc, deployer!, mintKey!);
  const ownerToken = await ensureTokens(rpc, deployer!, owner!.address, mint, 5000n);
  const sellerToken = await ensureTokens(rpc, deployer!, seller!.address, mint, 0n);

  const toolId = toolIdFor(`echo-${Date.now()}`);
  const tool = await toolPda(seller!.address, toolId);
  const registered = await send(rpc, deployer!, [await registerToolIx({ seller: seller!, toolId, payee: seller!.address, mint, price: PRICE })]);
  const id = BigInt(Date.now());
  const budget = await budgetPda(owner!.address, id);
  const created = await send(rpc, deployer!, [await createBudgetIx({
    owner: owner!, id, agent: agent!.address, mint, totalCap: 3000n, perCallCap: 2000n,
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3600), sellers: [seller!.address],
  })]);
  const deposited = await send(rpc, deployer!, [await depositIx({ owner: owner!, budget, mint, amount: 5000n })]);
  out.say(`test mint ${mint}`);
  out.say(`tool account ${tool} (echo, price ${PRICE})`);
  out.say(`budget account ${budget} (total cap 3000, per call 2000, deposit 5000)`);
  out.say(`setup: register ${registered}`);
  out.say(`       create budget ${created}`);
  out.say(`       deposit ${deposited}`);
  out.say();

  const stateDir = mkdtempSync(join(tmpdir(), "pw-e2e-"));
  const facilitatorPort = await freePort();
  const facilitator = spawn(process.execPath, [
    "--import", "tsx", "packages/facilitator/src/cli.ts", "--fee-payer", keyFile("facilitator"), "--network", "devnet",
    "--vault-program", VAULT_PROGRAM_ID, "--pay-to", seller!.address, "--asset", mint, "--port", String(facilitatorPort),
  ], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
  const facilitatorLog = lines(facilitator.stderr!);
  let httpServer: ReturnType<typeof serveHttp> | undefined;
  const client = new Client({ name: "e2e-agent", version: "0.1.0" });
  try {
    await facilitatorLog.until("facilitator on", facilitator);

    let toolRuns = 0;
    const sell = await createSeller({
      payTo: seller!.address,
      facilitator: new HTTPFacilitatorClient({ url: `http://127.0.0.1:${facilitatorPort}` }),
      network: SOLANA_DEVNET,
      serviceName: "Pennyweight devnet seller",
      scheme: { server: new VaultSvmServerScheme({ mint, decimals: 6 }), extraFor: () => ({ tool }) },
      tools: [{
        name: "echo", description: "Echoes the text back (devnet demo).", price: "$0.001", inputSchema: { text: z.string() },
        handler: async (a) => { toolRuns++; return { content: [{ type: "text", text: String(a.text) }] }; },
      }],
    });
    const sellerPort = await freePort();
    httpServer = serveHttp({ newServer: sell.newServer, manifest: sell.manifest, port: sellerPort });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import", "tsx", "packages/buyer/src/cli.ts", "--upstream-url", `http://127.0.0.1:${sellerPort}/mcp`,
        "--budget", "0.003", "--per-call", "0.002", "--allow", `echo=${seller!.address}`, "--keypair", keyFile("agent"),
        "--vault", `${owner!.address}:${id}`, "--state-dir", stateDir,
      ],
      cwd: ROOT,
      env: process.env as Record<string, string>,
      stderr: "pipe",
    });
    const proxyLog = lines(transport.stderr as unknown as NodeJS.ReadableStream);
    await client.connect(transport);
    await proxyLog.until("proxy ready");

    const ledgerFile = join(stateDir, "ledger.jsonl");
    const ledger = () => (existsSync(ledgerFile) ? readFileSync(ledgerFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LedgerRow) : []);
    const call = async (n: number) => {
      const res = await client.callTool({ name: "echo", arguments: { text: `call ${n}` } }, undefined, { timeout: 180_000 });
      return { text: (res.content as Array<{ text?: string }>)[0]?.text ?? "", isError: res.isError === true };
    };

    const settled: string[] = [];
    for (let n = 1; n <= 3; n++) {
      const answer = await call(n);
      const row = ledger().at(-1);
      if (answer.isError || row?.status !== "settled" || !row.tx) throw new Error(`call ${n} did not settle: ${answer.text} ${row?.code ?? ""}`);
      settled.push(row.tx);
      out.say(`call ${n}: tool answered "${answer.text}", paid ${PRICE} through the vault`);
      out.say(`  ${row.tx}`);
      out.say(`  ${explorer(row.tx)}`);
    }

    const refusals: Array<{ what: string; layer: "proxy" | "program"; error: string }> = [];
    const askedBefore = facilitatorLog.seen.filter((l) => l.includes("op=")).length;
    const fourth = await call(4);
    const blocked = ledger().at(-1);
    if (!fourth.isError || blocked?.status !== "blocked" || blocked.code !== "over_total_cap") throw new Error(`call 4 was not refused by the proxy: ${fourth.text}`);
    if (facilitatorLog.seen.filter((l) => l.includes("op=")).length !== askedBefore) throw new Error("the facilitator was asked about call 4");
    refusals.push({ what: "4th call through the proxy", layer: "proxy", error: "over_total_cap" });
    out.say();
    out.say(`call 4: ${fourth.text}`);
    out.say("  refused by the PROXY before anything was signed; the facilitator received nothing for this call");
    out.say();

    // Past the proxy: the agent key builds and signs the payment itself, with the fee payer's signature as well,
    // so this is a complete transaction. Only the program can refuse it now.
    out.say("Proxy bypassed: payments built and signed directly with the agent key");
    const attempt = async (what: string, expected: string, amount: bigint, payeeToken: Address = sellerToken) => {
      const tx = await signedTransaction(rpc, facilitatorKey!, [await payIx({ agent: agent!, budget, mint, tool, payeeToken, amount })]);
      const result = await simulate(rpc, getBase64EncodedWireTransaction(tx), true);
      if (result.error !== expected) throw new Error(`${what}: expected ${expected}, the program answered ${result.error ?? "ok"}`);
      refusals.push({ what, layer: "program", error: result.error });
      out.say(`  ${what}: refused by the PROGRAM with ${result.error} (simulation error, nothing sent)`);
      const log = result.logs.find((l) => l.includes("PW_REFUSED"));
      if (log) out.say(`    ${log}`);
    };
    await attempt("4th payment", "OverTotalCap", PRICE);
    await attempt("wrong price (999)", "InvalidAmount", 999n);
    await attempt("wrong payee", "PayeeNotAllowed", PRICE, ownerToken);
    out.say();

    // ---- proof from the chain, not from our own logs ----
    out.say("Checked on chain (getTransaction and the Budget account on devnet)");
    const vaultToken = await ataOf(budget, mint);
    const moved: Array<{ signature: string; payeeReceived: string; vaultPaid: string }> = [];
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
      const received = change(sellerToken);
      const paid = -change(vaultToken);
      if (tx.meta.err !== null || !invoked || received !== PRICE || paid !== PRICE) throw new Error(`${sig} failed the chain check`);
      moved.push({ signature: sig, payeeReceived: received.toString(), vaultPaid: paid.toString() });
      out.say(`  ${sig.slice(0, 16)}...: succeeded, invoked the vault program, payee token account +${received}, vault -${paid}`);
    }

    const account = await accountData(rpc, budget);
    if (!account || account.owner !== VAULT_PROGRAM_ID) throw new Error("the Budget account is missing");
    const b = decodeBudget(account.data);
    const decoded = {
      totalCap: b.totalCap.toString(), perCallCap: b.perCallCap.toString(), spent: b.spent.toString(), callCount: b.callCount.toString(),
      killed: b.killed, expiresAt: b.expiresAt.toString(), vaultBalance: (await tokenBalance(rpc, vaultToken)).toString(),
    };
    out.say(`  Budget account: spent = ${decoded.spent}, call_count = ${decoded.callCount}, killed = ${decoded.killed}, total_cap = ${decoded.totalCap}, per_call_cap = ${decoded.perCallCap}, vault balance = ${decoded.vaultBalance}`);
    if (b.spent !== 3000n || b.callCount !== 3n || b.killed) throw new Error("the Budget account does not show three payments");

    out.say();
    out.say(`Tool counter: ${toolRuns}`);
    if (toolRuns !== 3) throw new Error(`the tool ran ${toolRuns} times`);
    out.say();
    out.say("Facilitator decisions:");
    for (const l of facilitatorLog.seen.filter((x) => x.includes("op="))) out.say(`  ${l}`);
    out.save("docs/devnet-proof.txt");

    const deploymentFile = join(OUT, "deployments", "devnet.json");
    const deployment = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : {};
    deployment.endToEnd = {
      date: new Date().toISOString(), testMint: mint, toolAccount: tool, budgetAccount: budget,
      setup: { registerTool: registered, createBudget: created, deposit: deposited },
      settlements: moved.map((m) => ({ ...m, explorer: explorer(m.signature) })),
      budget: decoded, refusals, toolRuns,
    };
    writeFileSync(deploymentFile, JSON.stringify(deployment, null, 2) + "\n");
  } finally {
    await client.close().catch(() => {});
    httpServer?.closeAllConnections();
    httpServer?.close();
    facilitator.kill();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
