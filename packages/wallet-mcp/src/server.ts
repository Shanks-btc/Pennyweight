// A read-only wallet for an agent: what a public address holds, what is left of the budget and what was paid.
// It cannot sign or send anything. It takes no private key and imports nothing that could use one.
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { budgetJson, formatUsd, Ledger, readBudgetSnapshot, shortAddress, USDC_MAINNET_MINT } from "@pennyweight/core";
import { solLamports, tokenBaseUnits, type Fetch } from "./rpc";

export type WalletOptions = {
  /** The public address whose balances are shown. */
  address: string;
  rpcUrl?: string;
  /** The buyer proxy's state folder (budget.json, budget-config.json, ledger.jsonl). */
  stateDir: string;
  fetch?: Fetch;
};

export const DEFAULT_HISTORY = 20;
export const MAX_HISTORY = 100;

const sol = (lamports: bigint) => `${lamports / 1_000_000_000n}.${(lamports % 1_000_000_000n).toString().padStart(9, "0")}`;

export async function walletBalance(o: WalletOptions) {
  if (!o.rpcUrl) throw new Error("set SOLANA_RPC_URL to read balances");
  const fetchFn = o.fetch ?? fetch;
  const [lamports, usdc] = await Promise.all([solLamports(o.rpcUrl, o.address, fetchFn), tokenBaseUnits(o.rpcUrl, o.address, USDC_MAINNET_MINT, fetchFn)]);
  return { address: shortAddress(o.address), usdc: formatUsd(usdc), sol: sol(lamports) };
}

export function walletBudget(o: WalletOptions) {
  const snapshot = readBudgetSnapshot(o.stateDir);
  if (!snapshot) throw new Error("no budget found: start the buyer proxy once with the same --state-dir");
  return budgetJson(snapshot);
}

/** Settled, released and unresolved payments, newest first. Refusals before signing are not payments. */
export function walletHistory(o: WalletOptions, limit = DEFAULT_HISTORY) {
  const rows = new Ledger(join(o.stateDir, "ledger.jsonl")).rows().filter((r) => r.status !== "blocked");
  return rows.reverse().slice(0, Math.min(Math.max(1, Math.floor(limit)), MAX_HISTORY)).map((r) => ({
    tool: r.tool,
    amount: /^\d+$/.test(r.amount) ? formatUsd(BigInt(r.amount)) : "unknown",
    status: r.status === "failed" ? "released" : r.status,
    signature: r.tx ? shortAddress(r.tx) : null,
    time: new Date(r.ts * 1000).toISOString(),
  }));
}

export function createWalletServer(o: WalletOptions): McpServer {
  const server = new McpServer({ name: "pennyweight-wallet", version: "0.1.0" });
  const answer = async (make: () => unknown) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await make(), null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
    }
  };
  server.tool("wallet_balance", "USDC and SOL balance of the configured public address. Read only.", {}, () => answer(() => walletBalance(o)));
  server.tool("wallet_budget", "The remaining budget, what was spent and whether the kill switch is on. Read only.", {}, () => answer(() => walletBudget(o)));
  server.tool(
    "wallet_history",
    "Settled, released and unresolved payments, newest first. Read only.",
    { limit: z.number().int().positive().optional().describe(`how many entries (default ${DEFAULT_HISTORY}, at most ${MAX_HISTORY})`) },
    ({ limit }) => answer(() => walletHistory(o, limit)),
  );
  return server;
}
