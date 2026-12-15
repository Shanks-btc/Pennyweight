#!/usr/bin/env -S npx tsx
// pennyweight-buy: start the budget proxy in front of one paid MCP server.
//   --upstream-url http://host:port/mcp      or   --upstream-cmd "npx tsx server.ts"
//   --budget 0.05 --per-call 0.01 --expires 60m
//   --allow tool=PayToAddress  (repeat per tool)
//   --keypair path/to/payer.json   --rpc https://...   --dashboard 8787   --state-dir ./.pennyweight
//   --vault <owner>:<budgetId>   pay through the vault program on devnet (the keypair is then the agent session key)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { x402Client } from "@x402/core/client";
import { address, createSolanaRpc, isAddress, type KeyPairSigner } from "@solana/kit";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import { BudgetPolicy, Ledger, parseUsd, SOLANA_DEVNET, SOLANA_MAINNET, USDC_MAINNET_MINT, writeBudgetConfig } from "@pennyweight/core";
import { accountData, assertNetwork, budgetPda, decodeBudget, VAULT_PROGRAM_ID, VaultSvmClientScheme } from "@pennyweight/vault";
import { PaymentGuard } from "./guard";
import { createProxy } from "./proxy";
import { startDashboard } from "./dashboard";
import { loadSigner } from "./keys";

const USAGE = `Usage: npm run buy -- [options]

Starts the budget proxy in front of one paid MCP server.

  --upstream-url <url>        paid MCP server over HTTP (give this or --upstream-cmd)
  --upstream-cmd "<command>"  paid MCP server to start over stdio
  --budget <usd>              total spend cap, e.g. 0.05 (required)
  --per-call <usd>            largest single payment (required)
  --expires <30m|2h>          how long the budget lasts (default 60m)
  --allow tool=PayToAddress   pay for this tool at this address only (required, repeatable)
  --keypair <file>            payer wallet keypair file (required)
  --rpc <url>                 Solana RPC (default: SOLANA_RPC_URL)
  --dashboard <port>          local dashboard with a stop button
  --state-dir <dir>           budget and ledger files (default .pennyweight, with --vault .pennyweight/devnet)
  --vault <owner>:<budgetId>  DEVNET: pay through the vault program from this budget. --keypair is then the
                              agent session key, and the RPC is --rpc, SOLANA_DEVNET_RPC_URL or public devnet
  --vault-program <id>        vault program id (default: the devnet deployment)
  -h, --help                  show this text`;

// Flags are read first, so --help and a mistyped flag never touch .env, keys or the network.
function readFlags() {
  try {
    return parseArgs({ options: {
      "upstream-url": { type: "string" }, "upstream-cmd": { type: "string" }, budget: { type: "string" }, "per-call": { type: "string" },
      expires: { type: "string", default: "60m" }, allow: { type: "string", multiple: true }, keypair: { type: "string" },
      rpc: { type: "string" }, dashboard: { type: "string" }, "state-dir": { type: "string" },
      vault: { type: "string" }, "vault-program": { type: "string" },
      help: { type: "boolean", short: "h" },
    } }).values;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    console.error("Run with --help for usage.");
    process.exitCode = 1;
    return undefined;
  }
}

/** What a --vault run needs from the chain before anything starts: the right cluster, the budget and its mint. */
async function openVault(spec: string, program: string | undefined, rpcUrl: string, agent: KeyPairSigner) {
  const [owner, id] = spec.split(":");
  if (!owner || !isAddress(owner) || !id || !/^\d{1,19}$/.test(id)) throw new Error("--vault wants <owner address>:<budget id>");
  if (program !== undefined && !isAddress(program)) throw new Error("--vault-program must be a program address");
  const programId = program ? address(program) : VAULT_PROGRAM_ID;
  const rpc = createSolanaRpc(rpcUrl);
  await assertNetwork(rpc, SOLANA_DEVNET).catch(() => { throw new Error("the RPC endpoint is not reachable or is not devnet"); });
  const budget = await budgetPda(address(owner), BigInt(id), programId);
  const account = await accountData(rpc, budget);
  if (!account || account.owner !== programId) throw new Error("no such budget on devnet");
  const state = decodeBudget(account.data);
  if (state.agent !== agent.address) throw new Error("--keypair is not this budget's agent key");
  const mint = await accountData(rpc, state.mint);
  if (!mint) throw new Error("the budget's mint does not exist");
  const scheme = new VaultSvmClientScheme({ agent, budget, mint: state.mint, decimals: mint.data[44]!, rpc, programId });
  return { mint: state.mint, scheme };
}

function minutes(s: string): number { const m = /^(\d+)(m|h)$/.exec(s); if (!m) throw new Error("--expires looks like 30m or 2h"); return Number(m[1]) * (m[2] === "h" ? 3600 : 60); }

async function main(v: NonNullable<ReturnType<typeof readFlags>>) {
  if (!v.budget || !v["per-call"] || !v.keypair || !v.allow?.length) throw new Error("need --budget, --per-call, --keypair and at least one --allow tool=PayTo");
  if (!v["upstream-url"] === !v["upstream-cmd"]) throw new Error("give exactly one of --upstream-url or --upstream-cmd");
  const tools: Record<string, { payTo: string }> = {};
  for (const a of v.allow) { const [name, payTo] = a.split("="); if (!name || !payTo) throw new Error(`--allow wants tool=PayToAddress, got ${a}`); tools[name] = { payTo }; }
  const signer = await loadSigner(v.keypair);
  const vault = v.vault ? await openVault(v.vault, v["vault-program"], v.rpc ?? "https://api.devnet.solana.com", signer) : undefined;
  const stateDir = v["state-dir"] ?? (vault ? ".pennyweight/devnet" : ".pennyweight");
  mkdirSync(stateDir, { recursive: true });
  const rail = vault ? { network: SOLANA_DEVNET, asset: vault.mint, scheme: "vault" } : { network: SOLANA_MAINNET, asset: USDC_MAINNET_MINT };
  const policy = new BudgetPolicy({ ...rail, totalCap: parseUsd(v.budget), perCallCap: parseUsd(v["per-call"]), expiresAt: Math.floor(Date.now() / 1000) + minutes(v.expires!), tools, stateFile: join(stateDir, "budget.json") });
  writeBudgetConfig(stateDir, { ...policy.snapshot(), tools: Object.keys(tools) }); // read by the read-only wallet MCP
  const ledger = new Ledger(join(stateDir, "ledger.jsonl"));

  const payer = vault
    ? new x402Client().register(SOLANA_DEVNET, vault.scheme)
    : new x402Client().register("solana:*", new ExactSvmScheme(signer, v.rpc ? { rpcUrl: v.rpc } : undefined));
  const upstream = new Client({ name: "pennyweight-upstream", version: "0.1.0" }, { capabilities: {} });
  if (v["upstream-url"]) await upstream.connect(new StreamableHTTPClientTransport(new URL(v["upstream-url"])));
  else { const [cmd, ...args] = v["upstream-cmd"]!.split(/\s+/); await upstream.connect(new StdioClientTransport({ command: cmd!, args })); }

  let guard!: PaymentGuard;
  const x = wrapMCPClientWithPayment(upstream, payer, { autoPayment: true, onPaymentRequested: (c) => guard.approve(c as never) });
  guard = new PaymentGuard(x, payer, policy, ledger);
  if (v.dashboard) { startDashboard(guard, Number(v.dashboard)); console.error(`dashboard: http://127.0.0.1:${v.dashboard}`); }
  console.error(`pennyweight proxy ready${vault ? " (DEVNET, vault scheme)" : ""}. budget ${v.budget} ${vault ? "test tokens" : "USDC"}, per call ${v["per-call"]}, tools: ${Object.keys(tools).join(", ")}`);
  await createProxy(upstream, guard).connect(new StdioServerTransport());
}
const flags = readFlags();
if (flags?.help) console.log(USAGE); // the only stdout write: under an MCP client stdout carries the protocol
else if (flags) {
  // Reads .env from the current folder if there is one (Node 20.12+). Real environment variables win.
  try { process.loadEnvFile(".env"); } catch { /* no .env file */ }
  // A vault run is devnet: it never takes SOLANA_RPC_URL, which points at mainnet.
  flags.rpc ??= flags.vault ? process.env.SOLANA_DEVNET_RPC_URL : process.env.SOLANA_RPC_URL;
  main(flags).catch((e) => { console.error(`error: ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; });
}
