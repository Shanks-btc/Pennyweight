#!/usr/bin/env -S npx tsx
// pennyweight-facilitator: the facilitator as its own HTTP service, with hard caps.
import { parseArgs } from "node:util";
import { address, createSolanaRpc, isAddress } from "@solana/kit";
import { SOLANA_DEVNET, SOLANA_MAINNET, shortAddress, USDC_MAINNET_MINT } from "@pennyweight/core";
import { assertNetwork } from "@pennyweight/vault";
import { loadSigner } from "../../buyer/src/keys";
import { buildFacilitator } from "./build";
import { createFacilitatorService, createHttpServer } from "./service";

const USAGE = `Usage: npm run facilitator -- [options]

An x402 facilitator as a local HTTP service: GET /supported, POST /verify, POST /settle.
It pays the network fee from the fee payer's wallet, within hard caps.

  --fee-payer <file>               keypair file holding a little SOL for network fees (required)
  --pay-to <address>               a seller wallet that may be paid (repeatable)
  --allow-payto <a,b>              use this payee list instead of the --pay-to addresses
  --max-amount <units>             largest single settlement in base units (default 10000 = 0.01 USDC)
  --max-settles-per-minute <n>     default 30
  --asset <mint>                   asset that may be moved, repeatable (mainnet default: USDC; devnet default: any)
  --network <mainnet|devnet>       default mainnet
  --vault-program <id>             also serve the "vault" scheme with this program (devnet only)
  --rpc <url>                      Solana RPC (default: SOLANA_RPC_URL, or for devnet SOLANA_DEVNET_RPC_URL
                                   or the public devnet endpoint)
  --host <ip>                      default 127.0.0.1
  --port <number>                  default 8789
  -h, --help                       show this text

The caps can also be set with PENNYWEIGHT_FACILITATOR_MAX_AMOUNT, PENNYWEIGHT_FACILITATOR_ALLOW_PAYTO
and PENNYWEIGHT_FACILITATOR_MAX_SETTLES_PER_MINUTE. Flags win.`;

// Flags are read first, so --help and a mistyped flag never touch .env, keys or the network.
function readFlags() {
  try {
    return parseArgs({ options: {
      "fee-payer": { type: "string" }, "pay-to": { type: "string", multiple: true }, "allow-payto": { type: "string" },
      "max-amount": { type: "string" }, "max-settles-per-minute": { type: "string" }, asset: { type: "string", multiple: true },
      network: { type: "string", default: "mainnet" }, "vault-program": { type: "string" }, rpc: { type: "string" },
      host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8789" }, help: { type: "boolean", short: "h" },
    } }).values;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    console.error("Run with --help for usage.");
    process.exitCode = 1;
    return undefined;
  }
}

function positive(text: string, name: string): bigint {
  if (!/^[1-9]\d{0,19}$/.test(text)) throw new Error(`${name} must be a positive whole number`);
  return BigInt(text);
}

function addresses(list: string[], name: string): string[] {
  for (const a of list) if (!isAddress(a)) throw new Error(`${name} has a value that is not a Solana address`);
  return list;
}

async function main(v: NonNullable<ReturnType<typeof readFlags>>) {
  if (v.network !== "mainnet" && v.network !== "devnet") throw new Error("--network is mainnet or devnet");
  const devnet = v.network === "devnet";
  if (v["vault-program"] && !devnet) throw new Error("--vault-program is for --network devnet only");
  if (!v["fee-payer"]) throw new Error("need --fee-payer");

  const allow = v["allow-payto"] ?? process.env.PENNYWEIGHT_FACILITATOR_ALLOW_PAYTO;
  const allowPayTo = addresses(allow ? allow.split(",").map((s) => s.trim()).filter(Boolean) : (v["pay-to"] ?? []), allow ? "--allow-payto" : "--pay-to");
  if (!allowPayTo.length) throw new Error("no payee is allowed: give --pay-to <seller address> or --allow-payto");
  const maxAmount = positive(v["max-amount"] ?? process.env.PENNYWEIGHT_FACILITATOR_MAX_AMOUNT ?? "10000", "--max-amount");
  const perMinute = Number(positive(v["max-settles-per-minute"] ?? process.env.PENNYWEIGHT_FACILITATOR_MAX_SETTLES_PER_MINUTE ?? "30", "--max-settles-per-minute"));
  const allowAssets = addresses(v.asset ?? (devnet ? [] : [USDC_MAINNET_MINT]), "--asset");

  // Devnet never falls back to SOLANA_RPC_URL, which points at mainnet.
  const rpcUrl = v.rpc ?? (devnet ? process.env.SOLANA_DEVNET_RPC_URL ?? "https://api.devnet.solana.com" : process.env.SOLANA_RPC_URL);
  if (!rpcUrl) throw new Error("need --rpc (or SOLANA_RPC_URL)");
  const network = devnet ? SOLANA_DEVNET : SOLANA_MAINNET;
  await assertNetwork(createSolanaRpc(rpcUrl), network).catch(() => { throw new Error(`the RPC endpoint is not reachable or does not serve ${v.network}`); });

  const feePayer = await loadSigner(v["fee-payer"]);
  const vaultProgram = v["vault-program"] ? address(v["vault-program"]) : undefined;
  const service = createFacilitatorService({
    inner: buildFacilitator({ feePayer, rpcUrl, network, vaultProgram }),
    caps: { network, maxAmount, allowPayTo, allowAssets, maxSettlesPerMinute: perMinute },
  });
  if (v.host !== "127.0.0.1" && v.host !== "::1" && v.host !== "localhost") console.error("warning: there is no authentication; anyone who can reach this address can use the fee payer within the caps");
  const server = createHttpServer(service);
  server.on("error", (e: NodeJS.ErrnoException) => { console.error(`error: could not listen (${e.code ?? "unknown"})`); process.exit(1); });
  server.listen(Number(v.port), v.host, () => {
    console.error(`facilitator on http://${v.host}:${v.port}  ${v.network}, fee payer ${shortAddress(feePayer.address)}, max ${maxAmount} base units, ${perMinute}/min, ${allowPayTo.length} payee(s)${vaultProgram ? ", vault scheme on" : ""}`);
  });
}

const flags = readFlags();
if (flags?.help) console.log(USAGE);
else if (flags) {
  // Reads .env from the current folder if there is one (Node 20.12+). Real environment variables win.
  try { process.loadEnvFile(".env"); } catch { /* no .env file */ }
  main(flags).catch((e) => { console.error(`error: ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; });
}
