// Read-only check of the wallet MCP against a real mainnet RPC. Nothing is signed or sent.
//   npx tsx scripts/wallet-mcp-check.ts --from-tx <a settled mainnet payment's signature>[,<more>]      (the payer is read from the transaction)
//   npx tsx scripts/wallet-mcp-check.ts --address <PUBLIC_ADDRESS>
// A real MCP client starts `npm run wallet` the way the README says, with no environment passed in, so the RPC URL comes from .env as it
// would for a desktop client. wallet_balance reads the chain; wallet_budget and wallet_history read a TEST state folder written here.
// The RPC URL is never printed, and addresses are shown as first four and last four.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BudgetPolicy, Ledger, shortAddress, USDC_MAINNET_MINT, writeBudgetConfig } from "@pennyweight/core";
import { ROOT } from "./devnet-common";

try { process.loadEnvFile(join(ROOT, ".env")); } catch { /* no .env file */ }
const rpcUrl = process.env.SOLANA_RPC_URL;
if (!rpcUrl) throw new Error("set SOLANA_RPC_URL in .env");
const host = new URL(rpcUrl).host;
const { values } = parseArgs({ options: { "from-tx": { type: "string" }, address: { type: "string" } } });

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcUrl!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).catch(() => { throw new Error(`${method}: the RPC endpoint is not reachable`); });
  if (!res.ok) throw new Error(`${method}: the RPC endpoint answered HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

interface TokenBalance { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }
interface ParsedTx {
  slot: number;
  transaction: { message: { accountKeys: Array<{ pubkey: string }> } };
  meta: { err: unknown; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[]; postBalances: number[] };
}

async function main() {
  const lines: string[] = [];
  const say = (line = "") => { lines.push(line); console.log(line); };
  let payer = values.address;
  let seen: { usdc: bigint; lamports: bigint; slot: number } | undefined;
  if (!payer) {
    const sigs = (values["from-tx"] ?? "").split(",").filter(Boolean);
    if (!sigs.length) throw new Error("give --from-tx <signature> or --address <PUBLIC_ADDRESS>");
    for (const sig of sigs) {
      const tx = await rpc<ParsedTx | null>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }]);
      if (!tx?.meta || tx.meta.err !== null) throw new Error("the transaction was not found or failed");
      const usdc = (list?: TokenBalance[]) => (list ?? []).filter((b) => b.mint === USDC_MAINNET_MINT);
      const lost = usdc(tx.meta.preTokenBalances).find((b) => {
        const after = usdc(tx.meta.postTokenBalances).find((p) => p.accountIndex === b.accountIndex);
        return after && BigInt(after.uiTokenAmount.amount) < BigInt(b.uiTokenAmount.amount);
      });
      if (!lost?.owner) throw new Error("no USDC account lost balance in that transaction");
      if (payer && payer !== lost.owner) throw new Error("the transactions have different payers");
      payer = lost.owner;
      if (!seen || tx.slot > seen.slot) {
        const index = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === payer);
        const after = usdc(tx.meta.postTokenBalances).find((b) => b.owner === payer);
        seen = { usdc: BigInt(after?.uiTokenAmount.amount ?? "0"), lamports: BigInt(tx.meta.postBalances[index] ?? 0), slot: tx.slot };
      }
    }
    say(`payer read from ${sigs.length} settled mainnet payment(s): ${shortAddress(payer!)} (the key file was not needed; no signing code is involved)`);
  } else {
    say(`address given: ${shortAddress(payer)}`);
  }

  // A test state folder: the same files the buyer proxy writes. These rows are written here, they are not a real run.
  const stateDir = mkdtempSync(join(tmpdir(), "pw-wallet-check-"));
  const cap = { totalCap: 50_000n, perCallCap: 10_000n, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const policy = new BudgetPolicy({ ...cap, network: "test", asset: "test", tools: { echo: { payTo: payer! } }, stateFile: join(stateDir, "budget.json") });
  writeBudgetConfig(stateDir, { ...cap, tools: ["echo"] });
  const ledger = new Ledger(join(stateDir, "ledger.jsonl"));
  for (const n of [1, 2]) { policy.reserve(`t${n}`, "echo", 1000n); policy.settle(`t${n}`); ledger.add({ id: `t${n}`, tool: "echo", status: "settled", amount: "1000", tx: `test-signature-${n}-written-by-the-check` }); }
  ledger.add({ id: "t3", tool: "echo", status: "blocked", amount: "0", code: "over_total_cap" });
  ledger.add({ id: "t4", tool: "echo", status: "failed", amount: "0" });
  say("test state folder: 2 settled payments of 1000, 1 refusal, 1 failed (released); caps 50000 total, 10000 per call");

  const npmArgs = ["--silent", "--prefix", ROOT, "run", "wallet", "--", "--address", payer!, "--state-dir", stateDir];
  const spec = process.platform === "win32" ? { command: "cmd", args: ["/c", "npm", ...npmArgs] } : { command: "npm", args: npmArgs };
  const transport = new StdioClientTransport({ ...spec, stderr: "pipe" });
  const stderr: string[] = [];
  (transport.stderr as unknown as NodeJS.ReadableStream).on("data", (c) => stderr.push(String(c)));
  const client = new Client({ name: "wallet-mcp-check", version: "0.1.0" });
  const texts: string[] = [];
  try {
    await client.connect(transport, { timeout: 120_000 });
    const names = (await client.listTools()).tools.map((t) => t.name);
    say(`tools/list: ${names.join(", ")}`);
    if (names.join() !== ["wallet_balance", "wallet_budget", "wallet_history"].join()) throw new Error(`unexpected tools: ${names.join(", ")}`);
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
      texts.push(text);
      if (res.isError) throw new Error(`${name} returned an error: ${text}`);
      return JSON.parse(text) as any;
    };
    const balance = await run("wallet_balance");
    say(`wallet_balance: ${JSON.stringify(balance)}`);
    if (balance.address !== shortAddress(payer!) || !/^\d+\.\d{6}$/.test(balance.usdc) || !/^\d+\.\d{9}$/.test(balance.sol)) throw new Error("wallet_balance is not shaped as documented");
    if (seen) {
      const usdcBack = Number(seen.usdc) / 1e6;
      const solBack = Number(seen.lamports) / 1e9;
      say(`for comparison, the payer's own balances right after its latest listed payment (slot ${seen.slot}): USDC ${usdcBack.toFixed(6)}, SOL ${solBack.toFixed(9)}`);
      if (Number(balance.usdc) > usdcBack + 1e-9) say("  note: the wallet now holds more USDC than after that payment (it was topped up since, or paid into)");
    }
    const budget = await run("wallet_budget");
    say(`wallet_budget: ${JSON.stringify(budget)}`);
    if (budget.settled !== "0.002000" || budget.remaining !== "0.048000" || budget.payments !== 2 || budget.killed !== null) throw new Error("wallet_budget does not match the test state folder");
    const history = await run("wallet_history");
    say(`wallet_history: ${JSON.stringify(history.map((r: any) => ({ tool: r.tool, amount: r.amount, status: r.status, signature: r.signature })))}`);
    if (history.map((r: any) => r.status).join() !== ["released", "settled", "settled"].join()) throw new Error("wallet_history does not match the test state folder");
  } finally {
    await client.close().catch(() => {});
    rmSync(stateDir, { recursive: true, force: true });
  }

  // The RPC URL and the full address never appear in anything the tools or the process wrote.
  const everything = [...texts, ...stderr, ...lines].join("\n");
  if (everything.includes(rpcUrl!) || everything.includes(host) || everything.includes(payer!)) throw new Error("the RPC URL or the full address leaked into the output");
  say("checked: the RPC URL, its host and the full address appear nowhere in the tool answers, the process's stderr or this output");

  // No signing code in the wallet MCP's source.
  const dir = join(ROOT, "packages", "wallet-mcp", "src");
  const imports = new Set<string>();
  const risky: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && statSync(join(dir, x)).isFile())) {
    const source = readFileSync(join(dir, f), "utf8");
    for (const m of source.matchAll(/import\s+(?:([^"';]+?)\s+from\s+)?"([^"]+)"/g)) {
      const [, names, from] = m;
      imports.add(from === "@solana/kit" ? `@solana/kit${names ? ` ${names.replace(/\s+/g, " ")}` : ""}` : from!);
      if (/sign|keypair|keys|@x402|web3|buyer|seller|vault|facilitator/i.test(from!)) risky.push(from!);
      if (from === "@solana/kit" && names?.replace(/\s/g, "") !== "{isAddress}") risky.push(`@solana/kit ${names}`);
    }
    if (/loadSigner|createKeyPair|generateKeyPair|KeyPairSigner|signTransaction|partiallySign|sendTransaction|secretKey|privateKey/.test(source)) risky.push(`${f} mentions signing or key code`);
  }
  say(`wallet-mcp source imports: ${[...imports].join(", ")}`);
  if (risky.length) throw new Error(`wallet-mcp could sign: ${risky.join(", ")}`);
  say("checked: the only Solana import is isAddress (an address-format check); no key loader, signer or send code in the source");
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message.split(rpcUrl ?? "\u0000").join("<rpc url>") : String(e)}`);
  process.exitCode = 1;
});
