#!/usr/bin/env -S npx tsx
// pennyweight-wallet: a read-only wallet MCP server over stdio.
import { parseArgs } from "node:util";
import { isAddress } from "@solana/kit";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWalletServer } from "./server";

const USAGE = `Usage: npm run wallet -- [options]

A read-only wallet MCP server over stdio: wallet_balance, wallet_budget, wallet_history.
It takes no private key and cannot sign or send anything.

  --address <address>  public address whose USDC and SOL balance is shown (required)
  --state-dir <dir>    the buyer proxy's budget and ledger files (default .pennyweight)
  -h, --help           show this text

Balances are read from SOLANA_RPC_URL (environment or .env).`;

// Flags are read first, so --help and a mistyped flag never touch .env or the network.
function readFlags() {
  try {
    return parseArgs({ options: {
      address: { type: "string" }, "state-dir": { type: "string", default: ".pennyweight" }, help: { type: "boolean", short: "h" },
    } }).values;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    console.error("Run with --help for usage.");
    process.exitCode = 1;
    return undefined;
  }
}

async function main(v: NonNullable<ReturnType<typeof readFlags>>) {
  if (!v.address || !isAddress(v.address)) throw new Error("--address must be a public Solana address");
  try { process.loadEnvFile(".env"); } catch { /* no .env file */ }
  const server = createWalletServer({ address: v.address, rpcUrl: process.env.SOLANA_RPC_URL, stateDir: v["state-dir"]! });
  console.error("pennyweight wallet ready (read only)");
  await server.connect(new StdioServerTransport());
}

const flags = readFlags();
if (flags?.help) console.log(USAGE); // the only stdout write: under an MCP client stdout carries the protocol
else if (flags) main(flags).catch((e) => { console.error(`error: ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; });
