#!/usr/bin/env -S npx tsx
// pennyweight-sell: serve the CoinGecko-derived demo tools (or your own module) behind USDC prices on Solana mainnet.
//   --pay-to <your wallet>  --fee-payer <keypair file that holds a little SOL>  --rpc <url>  --port 8788
import { parseArgs } from "node:util";
import { mkdirSync } from "node:fs";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { createSeller } from "./seller";
import { createLocalFacilitator } from "./facilitator";
import { receivingAccountExists } from "./receiving-account";
import { serveHttp, serveStdio } from "./serve";
import { address, createSolanaRpc, isAddress } from "@solana/kit";
import { Ledger, SOLANA_DEVNET, SOLANA_MAINNET } from "@pennyweight/core";
import { CoinGecko, coingeckoTools } from "@pennyweight/tools-coingecko";
import { accountData, assertNetwork, VaultSvmServerScheme } from "@pennyweight/vault";
import { loadSigner } from "../../buyer/src/keys";

const USAGE = `Usage: npm run sell -- [options]

Serves the CoinGecko demo tools behind USDC prices on Solana mainnet.

  --pay-to <address>  wallet that receives the USDC (required)
  --fee-payer <file>  keypair file holding a little SOL for network fees (required without --facilitator-url)
  --facilitator-url <url>
                      use a standalone facilitator instead of the built-in one (then leave out --fee-payer)
  --rpc <url>         Solana RPC (default: SOLANA_RPC_URL; with --devnet-vault: SOLANA_DEVNET_RPC_URL or public devnet)
  --devnet-vault <mint>
                      DEVNET: sell through the vault program for this test token instead of mainnet USDC.
                      Needs --facilitator-url (a facilitator started with --vault-program) and one --tool-account per tool
  --tool-account <tool>=<account>
                      the tool's registry account on devnet (repeat per tool; only with --devnet-vault)
  --port <number>     HTTP port (default 8788)
  --stdio             serve over stdio instead of HTTP
  --state-dir <dir>   earnings ledger folder (default .pennyweight)
  -h, --help          show this text

Needs COINGECKO_PRO_API_KEY in the environment or in .env.`;

// Flags are read first, so --help and a mistyped flag never touch .env, keys or the network.
function readFlags() {
  try {
    return parseArgs({ options: {
      "pay-to": { type: "string" }, "fee-payer": { type: "string" }, "facilitator-url": { type: "string" }, rpc: { type: "string" },
      "devnet-vault": { type: "string" }, "tool-account": { type: "string", multiple: true },
      port: { type: "string" }, stdio: { type: "boolean", default: false }, "state-dir": { type: "string", default: ".pennyweight" },
      help: { type: "boolean", short: "h" },
    } }).values;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    console.error("Run with --help for usage.");
    process.exitCode = 1;
    return undefined;
  }
}

/** DEVNET vault mode: each served tool needs its registry account, and the mint must exist on devnet. Nothing here touches mainnet. */
async function openVaultSeller(mint: string, accountFlags: string[], toolNames: string[], rpcUrl: string) {
  const accounts: Record<string, string> = {};
  for (const a of accountFlags) {
    const [name, account] = a.split("=");
    if (!name || !account || !isAddress(account)) throw new Error(`--tool-account wants tool=<registry account address>, got ${a}`);
    accounts[name] = account;
  }
  for (const name of toolNames) if (!accounts[name]) throw new Error(`--tool-account ${name}=<registry account> is missing`);
  for (const name of Object.keys(accounts)) if (!toolNames.includes(name)) throw new Error(`--tool-account names a tool this seller does not serve: ${name}`);
  const rpc = createSolanaRpc(rpcUrl);
  await assertNetwork(rpc, SOLANA_DEVNET).catch(() => { throw new Error("the RPC endpoint is not reachable or is not devnet"); });
  const info = await accountData(rpc, address(mint));
  if (!info) throw new Error("that mint does not exist on devnet");
  return { server: new VaultSvmServerScheme({ mint, decimals: info.data[44]! }), extraFor: (tool: string) => ({ tool: accounts[tool]! }) };
}

async function main(v: NonNullable<ReturnType<typeof readFlags>>) {
  const apiKey = process.env.COINGECKO_PRO_API_KEY;
  const url = v["facilitator-url"];
  const vaultMint = v["devnet-vault"];
  if (!v["pay-to"] || !(v["fee-payer"] || url) || !v.rpc) throw new Error("need --pay-to, --fee-payer (or --facilitator-url) and --rpc (or SOLANA_RPC_URL)");
  if (v["fee-payer"] && url) throw new Error("--fee-payer belongs to the built-in facilitator; leave it out with --facilitator-url");
  if (!vaultMint && v["tool-account"]?.length) throw new Error("--tool-account is only for --devnet-vault");
  if (vaultMint && (!url || !isAddress(vaultMint))) throw new Error("--devnet-vault wants a token mint address and --facilitator-url (the built-in facilitator only does the exact scheme)");
  if (!apiKey) throw new Error("set COINGECKO_PRO_API_KEY in the environment");
  const tools = coingeckoTools(new CoinGecko({ apiKey }));
  const vault = vaultMint ? await openVaultSeller(vaultMint, v["tool-account"] ?? [], tools.map((t) => t.name), v.rpc) : undefined;
  if (!vault && !(await receivingAccountExists(v.rpc, v["pay-to"]))) throw new Error("the --pay-to wallet has no USDC token account yet; create it once (about 0.00075 SOL of rent) before selling");
  mkdirSync(v["state-dir"]!, { recursive: true });
  const facilitator = url
    ? new HTTPFacilitatorClient({ url })
    : createLocalFacilitator({ feePayer: await loadSigner(v["fee-payer"]!), rpcUrl: v.rpc, onEvent: (e) => console.error(`facilitator ${e.op} ${e.ok ? "ok" : `failed: ${e.reason}`}${e.tx ? ` tx ${e.tx}` : ""}`) });
  const seller = await createSeller({
    payTo: v["pay-to"], facilitator, network: vault ? SOLANA_DEVNET : SOLANA_MAINNET, serviceName: "Pennyweight demo seller", tools,
    earnings: new Ledger(`${v["state-dir"]}/earnings.jsonl`), ...(vault ? { scheme: vault } : {}),
  });
  if (v.stdio) { await serveStdio(seller.newServer()); return; }
  const port = Number(v.port ?? 8788);
  serveHttp({ newServer: seller.newServer, manifest: seller.manifest, port });
  console.error(`seller on http://127.0.0.1:${port}/mcp  (manifest: /.well-known/pennyweight.json)`);
  if (vault) console.error("DEVNET vault scheme: a test token, no real money");
}
const flags = readFlags();
if (flags?.help) console.log(USAGE); // the only stdout write: with --stdio, stdout carries the protocol
else if (flags) {
  // Reads .env from the current folder if there is one (Node 20.12+). Real environment variables win.
  try { process.loadEnvFile(".env"); } catch { /* no .env file */ }
  // A vault run is devnet: it never takes SOLANA_RPC_URL, which points at mainnet.
  flags.rpc ??= flags["devnet-vault"] ? (process.env.SOLANA_DEVNET_RPC_URL ?? "https://api.devnet.solana.com") : process.env.SOLANA_RPC_URL;
  main(flags).catch((e) => { console.error(`error: ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; });
}
