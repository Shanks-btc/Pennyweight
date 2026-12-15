// Re-checks the devnet run from the chain itself, with plain JSON-RPC and none of the run's own helpers:
//   npx tsx scripts/devnet-verify.ts      (after devnet-deploy.sh, devnet-vault-demo.ts and devnet-e2e.ts)
// It fails, and saves nothing, unless every settlement succeeded, invoked the vault program and moved exactly 1000 base units
// from the budget's vault to the payee. Public values only; appends to docs/devnet-proof.txt and extends deployments/devnet.json.
//   npx tsx scripts/devnet-verify.ts coingecko   (after devnet-coingecko-e2e.ts) does the same for the CoinGecko tool run, each call at its own price,
//                                                and appends to docs/devnet-coingecko-proof.txt instead.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SOLANA_DEVNET, shortAddress } from "@pennyweight/core";
import { decodeBudget, decodeTool, REGISTRY_PROGRAM_ID, VAULT_PROGRAM_ID } from "@pennyweight/vault";
import { explorer, OUT } from "./devnet-common";

const URL = process.env.SOLANA_DEVNET_RPC_URL ?? "https://api.devnet.solana.com";
const PRICE = 1000n;
const COMMITMENT = "finalized";
const MARKER = "=== Re-checked straight from devnet RPC (scripts/devnet-verify.ts) ===";
const addressLink = (a: string) => `https://explorer.solana.com/address/${a}?cluster=devnet`;

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const body = (await res.json()) as { result?: T; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.result as T;
    } catch (e) {
      if (attempt >= 5) throw new Error(`${method}: ${e instanceof Error ? e.message : String(e)}`);
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

interface TokenBalance { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } }
interface Tx {
  slot: number;
  blockTime: number | null;
  transaction: { message: { accountKeys: string[]; instructions: Array<{ programIdIndex: number }> } };
  meta: {
    err: unknown; fee: number; logMessages?: string[]; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  } | null;
}

async function transaction(signature: string): Promise<Tx> {
  for (let i = 0; i < 40; i++) {
    const tx = await rpc<Tx | null>("getTransaction", [signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: COMMITMENT }]);
    if (tx?.meta) return tx;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`${signature} was not found on devnet at ${COMMITMENT}`);
}

const keysOf = (tx: Tx) => [...tx.transaction.message.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];

/** How much `owner`'s token accounts for `mint` changed in this transaction, from the chain's own pre and post balances. */
function tokenChange(tx: Tx, owner: string, mint: string): bigint {
  const total = (list: TokenBalance[] | undefined) => (list ?? []).filter((b) => b.owner === owner && b.mint === mint).reduce((sum, b) => sum + BigInt(b.uiTokenAmount.amount), 0n);
  return total(tx.meta?.postTokenBalances) - total(tx.meta?.preTokenBalances);
}

const COINGECKO_MARKER = "=== Re-checked straight from devnet RPC (scripts/devnet-verify.ts coingecko) ===";

/** The CoinGecko tool run: each paid call at its own registered price, the registry accounts, and the Budget account. */
async function verifyCoingecko() {
  const lines: string[] = [];
  const say = (line = "") => { lines.push(line); console.log(line); };
  const fail = (message: string): never => { throw new Error(message); };
  const genesis = await rpc<string>("getGenesisHash", []);
  if (!genesis.startsWith(SOLANA_DEVNET.split(":")[1]!)) fail("the RPC endpoint is not devnet");
  const file = join(OUT, "deployments", "devnet.json");
  const deployment = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, any>) : fail("deployments/devnet.json is missing");
  const run = deployment.coingeckoEndToEnd ?? fail("deployments/devnet.json has no coingeckoEndToEnd section; run scripts/devnet-coingecko-e2e.ts first");
  let sellerWallet = ""; // the payee, read from the registry accounts below: no key file is needed
  const mint: string = run.testMint;
  const budgetAccount: string = run.budgetAccount;

  say(COINGECKO_MARKER);
  say(`checked ${new Date().toISOString()} against the public devnet RPC (genesis ${genesis.slice(0, 8)}...), commitment ${COMMITMENT}`);
  say();
  for (const [name, id] of [["pennyweight_registry", REGISTRY_PROGRAM_ID], ["pennyweight_vault", VAULT_PROGRAM_ID]] as const) {
    const info = (await rpc<{ value: any }>("getAccountInfo", [id, { encoding: "jsonParsed", commitment: COMMITMENT }])).value;
    if (!info?.executable || info.owner !== "BPFLoaderUpgradeab1e11111111111111111111111") fail(`${name} is not an executable upgradeable program`);
    say(`  ${name} ${id}: executable on devnet`);
  }
  say();

  say("Registry accounts (read from chain)");
  const prices = new Map<string, bigint>();
  for (const t of run.tools as Array<{ name: string; priceBaseUnits: string; registryAccount: string }>) {
    const acc = (await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [t.registryAccount, { encoding: "base64", commitment: COMMITMENT }])).value;
    if (!acc || acc.owner !== REGISTRY_PROGRAM_ID) fail(`${t.name}: the registry account is missing or not owned by the registry program`);
    const d = decodeTool(new Uint8Array(Buffer.from(acc!.data[0], "base64")));
    sellerWallet ||= d.payee;
    if (d.pricePerCall.toString() !== t.priceBaseUnits || d.payee !== sellerWallet || d.mint !== mint || !d.active) fail(`${t.name}: the registry account does not hold the expected terms`);
    prices.set(t.name, d.pricePerCall);
    say(`  ${t.name}  ${shortAddress(t.registryAccount)}  price ${d.pricePerCall} base units, payee ${shortAddress(d.payee)}, active`);
  }
  say();

  say(`CoinGecko tool run: agent -> buyer proxy -> seller -> facilitator -> vault program (budget ${shortAddress(budgetAccount)})`);
  const settlements = [];
  let sum = 0n;
  for (const c of run.calls as Array<{ tool: string; signature: string }>) {
    const price = prices.get(c.tool) ?? fail(`${c.tool}: no registry price`);
    const tx = await transaction(c.signature);
    const keys = keysOf(tx);
    if (tx.meta!.err !== null) fail(`${c.signature}: the transaction failed on chain`);
    const invokedVault = tx.transaction.message.instructions.some((ix) => keys[ix.programIdIndex] === VAULT_PROGRAM_ID);
    if (!invokedVault || !(tx.meta!.logMessages ?? []).includes(`Program ${VAULT_PROGRAM_ID} success`)) fail(`${c.signature}: it did not run the vault program`);
    const payeeReceived = tokenChange(tx, sellerWallet, mint);
    const vaultPaid = -tokenChange(tx, budgetAccount, mint);
    if (payeeReceived !== price || vaultPaid !== price) fail(`${c.signature}: the payee got ${payeeReceived} and the vault paid ${vaultPaid}, not ${price}`);
    sum += price;
    say(`  ${c.tool}: ${c.signature.slice(0, 16)}...${c.signature.slice(-6)}  slot ${tx.slot}  ${tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : "no block time"}  fee ${tx.meta!.fee} lamports`);
    say(`    err = null; vault program ${shortAddress(VAULT_PROGRAM_ID)} ran and succeeded; payee ${shortAddress(sellerWallet)} +${payeeReceived}, vault -${vaultPaid} base units of the test mint`);
    say(`    ${explorer(c.signature)}`);
    settlements.push({ tool: c.tool, signature: c.signature, slot: tx.slot, blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null, feeLamports: tx.meta!.fee,
      succeeded: true, invokedVaultProgram: true, payeeReceived: payeeReceived.toString(), vaultPaid: vaultPaid.toString(), explorer: explorer(c.signature) });
  }
  say();

  const account = (await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [budgetAccount, { encoding: "base64", commitment: COMMITMENT }])).value;
  if (!account || account.owner !== VAULT_PROGRAM_ID) fail("the Budget account is missing or not owned by the vault program");
  const budget = decodeBudget(new Uint8Array(Buffer.from(account!.data[0], "base64")));
  const held = (await rpc<{ value: Array<{ account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }> }>(
    "getTokenAccountsByOwner", [budgetAccount, { mint }, { encoding: "jsonParsed", commitment: COMMITMENT }])).value[0];
  const vaultBalance = held?.account.data.parsed.info.tokenAmount.amount ?? "0";
  const decoded = {
    owner: shortAddress(budget.owner), agent: shortAddress(budget.agent), mint: shortAddress(budget.mint), budgetId: budget.id.toString(),
    totalCap: budget.totalCap.toString(), perCallCap: budget.perCallCap.toString(), spent: budget.spent.toString(), callCount: budget.callCount.toString(),
    expiresAt: new Date(Number(budget.expiresAt) * 1000).toISOString(), killed: budget.killed, allowedSellers: budget.allowedSellers.map(shortAddress), vaultBalance,
  };
  say(`Budget account ${shortAddress(budgetAccount)}, owned by the vault program, decoded from its on-chain bytes`);
  for (const [name, value] of Object.entries(decoded)) say(`  ${name.padEnd(14)} ${Array.isArray(value) ? value.join(", ") : String(value)}`);
  if (budget.mint !== mint || budget.spent !== sum || budget.callCount !== BigInt(settlements.length) || budget.killed || budget.totalCap !== sum || vaultBalance !== "0") {
    fail("the Budget account does not show the three payments against its cap");
  }
  say(`  spent ${sum} of ${sum}, ${settlements.length} calls, nothing left in the vault: consistent with the settlements above`);
  say();
  say("Refusals (none became a transaction: the proxy stopped its call before anything was signed)");
  for (const r of run.refusals as Array<{ what: string; layer: string; error: string }>) say(`  ${r.what}: refused by the ${r.layer.toUpperCase()} with ${r.error}`);

  const proofFile = join(OUT, "docs", "devnet-coingecko-proof.txt");
  const before = existsSync(proofFile) ? readFileSync(proofFile, "utf8").split(COINGECKO_MARKER)[0]!.trimEnd() : "";
  writeFileSync(proofFile, `${before}\n\n${lines.join("\n")}\n`);
  deployment.coingeckoEndToEnd = { ...run, chainChecked: settlements, verifiedFromChain: { date: new Date().toISOString(), commitment: COMMITMENT, script: "scripts/devnet-verify.ts coingecko" } };
  writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
  console.log("\nsaved: docs/devnet-coingecko-proof.txt, deployments/devnet.json");
}

async function main() {
  if (process.argv[2] === "coingecko") return verifyCoingecko();
  const lines: string[] = [];
  const say = (line = "") => { lines.push(line); console.log(line); };
  const fail = (message: string): never => { throw new Error(message); };

  const genesis = await rpc<string>("getGenesisHash", []);
  if (!genesis.startsWith(SOLANA_DEVNET.split(":")[1]!)) fail("the RPC endpoint is not devnet");

  const file = join(OUT, "deployments", "devnet.json");
  if (!existsSync(file)) fail("deployments/devnet.json is missing; run the deploy and e2e scripts first");
  const deployment = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  const e2e = deployment.endToEnd;
  if (!e2e) fail("deployments/devnet.json has no endToEnd section; run scripts/devnet-e2e.ts first");
  const demoText = readFileSync(join(OUT, "docs", "devnet-demo-output.txt"), "utf8");
  // The payee is read from the tool's registry account on chain, so no key file is needed.
  const toolAccount = (await rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [e2e.toolAccount, { encoding: "base64", commitment: COMMITMENT }])).value;
  if (!toolAccount) fail("the end-to-end run's registry account is missing on devnet");
  const sellerWallet: string = decodeTool(new Uint8Array(Buffer.from(toolAccount!.data[0], "base64"))).payee;
  const mint: string = e2e.testMint;

  say(MARKER);
  say(`checked ${new Date().toISOString()} against the public devnet RPC (genesis ${genesis.slice(0, 8)}...), commitment ${COMMITMENT}`);
  say();

  // ---- the two programs ----
  say("Programs");
  const programs: Record<string, { programId: string; deploySignature: string; soBytes: number }> = deployment.programs;
  const programFacts: Record<string, unknown> = {};
  for (const [name, expected] of [["pennyweight_registry", REGISTRY_PROGRAM_ID], ["pennyweight_vault", VAULT_PROGRAM_ID]] as const) {
    const p = programs[name] ?? fail(`${name} is missing from devnet.json`);
    if (p.programId !== expected) fail(`${name}: devnet.json and the code disagree on the program id`);
    const info = (await rpc<{ value: any }>("getAccountInfo", [p.programId, { encoding: "jsonParsed", commitment: COMMITMENT }])).value;
    if (!info?.executable || info.owner !== "BPFLoaderUpgradeab1e11111111111111111111111") fail(`${name} is not an executable upgradeable program`);
    const data = (await rpc<{ value: any }>("getAccountInfo", [info.data.parsed.info.programData, { encoding: "jsonParsed", commitment: COMMITMENT }])).value;
    const authority: string | null = data?.data?.parsed?.info?.authority ?? null;
    const deployedSlot: number = data?.data?.parsed?.info?.slot;
    const space: number = data?.space;
    const deploy = await transaction(p.deploySignature);
    if (deploy.meta!.err !== null) fail(`${name}: the deploy transaction failed`);
    say(`  ${name}  ${p.programId}`);
    say(`    executable: yes (BPF upgradeable loader), deployed at slot ${deployedSlot}, program data ${space} bytes (45 loader bytes + the ${p.soBytes}-byte build: ${space === 45 + p.soBytes ? "matches" : "DIFFERS"})`);
    say(`    upgrade authority: ${authority ? shortAddress(authority) : "none (immutable)"}`);
    say(`    deploy transaction ${p.deploySignature.slice(0, 16)}...: succeeded at slot ${deploy.slot}`);
    say(`    ${addressLink(p.programId)}`);
    say(`    ${explorer(p.deploySignature)}`);
    programFacts[name] = {
      ...p, executable: true, loader: info.owner, deployedSlot, programDataBytes: space, upgradeAuthority: authority ? shortAddress(authority) : null,
      explorer: { program: addressLink(p.programId), deployTransaction: explorer(p.deploySignature) },
    };
  }
  say();

  // ---- settlements ----
  async function checkSettlement(signature: string, vaultOwner: string) {
    const tx = await transaction(signature);
    const keys = keysOf(tx);
    if (tx.meta!.err !== null) fail(`${signature}: the transaction failed on chain`);
    const invokedVault = tx.transaction.message.instructions.some((ix) => keys[ix.programIdIndex] === VAULT_PROGRAM_ID);
    const logs = tx.meta!.logMessages ?? [];
    if (!invokedVault || !logs.includes(`Program ${VAULT_PROGRAM_ID} success`)) fail(`${signature}: it did not run the vault program`);
    const payeeReceived = tokenChange(tx, sellerWallet, mint);
    const vaultPaid = -tokenChange(tx, vaultOwner, mint);
    if (payeeReceived !== PRICE || vaultPaid !== PRICE) fail(`${signature}: the payee got ${payeeReceived} and the vault paid ${vaultPaid}, not ${PRICE}`);
    say(`  ${signature.slice(0, 16)}...${signature.slice(-6)}  slot ${tx.slot}  ${tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : "no block time"}  fee ${tx.meta!.fee} lamports`);
    say(`    err = null; vault program ${shortAddress(VAULT_PROGRAM_ID)} ran and succeeded; payee ${shortAddress(sellerWallet)} +${payeeReceived}, vault -${vaultPaid} base units of the test mint`);
    say(`    ${explorer(signature)}`);
    return { signature, slot: tx.slot, blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null, feeLamports: tx.meta!.fee,
      succeeded: true, invokedVaultProgram: true, payeeReceived: payeeReceived.toString(), vaultPaid: vaultPaid.toString(), explorer: explorer(signature) };
  }

  say(`End-to-end run: agent -> buyer proxy -> seller -> facilitator -> vault program (budget ${e2e.budgetAccount})`);
  const settlements = [];
  for (const s of e2e.settlements as Array<{ signature: string }>) settlements.push(await checkSettlement(s.signature, e2e.budgetAccount));
  say();

  // ---- the Budget account, decoded ----
  const account = (await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [e2e.budgetAccount, { encoding: "base64", commitment: COMMITMENT }])).value;
  if (!account || account.owner !== VAULT_PROGRAM_ID) throw new Error("the Budget account is missing or not owned by the vault program");
  const budget = decodeBudget(new Uint8Array(Buffer.from(account.data[0], "base64")));
  const held = (await rpc<{ value: Array<{ pubkey: string; account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }> }>(
    "getTokenAccountsByOwner", [e2e.budgetAccount, { mint }, { encoding: "jsonParsed", commitment: COMMITMENT }])).value[0];
  const vaultBalance = held?.account.data.parsed.info.tokenAmount.amount ?? "0";
  const decoded = {
    owner: shortAddress(budget.owner), agent: shortAddress(budget.agent), mint: budget.mint, budgetId: budget.id.toString(),
    totalCap: budget.totalCap.toString(), perCallCap: budget.perCallCap.toString(), spent: budget.spent.toString(), callCount: budget.callCount.toString(),
    expiresAt: new Date(Number(budget.expiresAt) * 1000).toISOString(), killed: budget.killed, allowedSellers: budget.allowedSellers.map(shortAddress), vaultBalance,
  };
  say(`Budget account ${e2e.budgetAccount}, owned by the vault program, decoded from its on-chain bytes`);
  say(`  ${addressLink(e2e.budgetAccount)}`);
  for (const [name, value] of Object.entries(decoded)) say(`  ${name.padEnd(14)} ${Array.isArray(value) ? value.join(", ") : String(value)}`);
  if (budget.mint !== mint || budget.spent !== 3n * PRICE || budget.callCount !== 3n || budget.killed || budget.totalCap !== 3000n || budget.perCallCap !== 2000n || vaultBalance !== "2000") {
    fail("the Budget account does not show three payments of 1000 against a 3000 cap with 2000 left in the vault");
  }
  say("  spent 3000 of 3000, three calls, 2000 still in the vault (5000 deposited): consistent with the three settlements above");
  say();

  // ---- the demo run ----
  const find = (re: RegExp, what: string) => demoText.match(re)?.[1] ?? fail(`docs/devnet-demo-output.txt has no ${what}`);
  const sig = "([1-9A-HJ-NP-Za-km-z]{80,90})";
  const account58 = "([1-9A-HJ-NP-Za-km-z]{32,44})";
  const demoBudget = find(new RegExp(`budget account ${account58}`), "budget account");
  const demo = {
    testMint: find(new RegExp(`test mint\\s+${account58}`), "test mint"), toolAccount: find(new RegExp(`tool account ${account58}`), "tool account"), budgetAccount: demoBudget,
    setup: { registerTool: find(new RegExp(`register tool [^:]*: ${sig}`), "register signature"), createBudget: find(new RegExp(`create budget [^:]*: ${sig}`), "create signature"), deposit: find(new RegExp(`deposit 5000: ${sig}`), "deposit signature") },
    payments: [1, 2, 3].map((n) => find(new RegExp(`pay ${n} [^:]*: ${sig}`), `pay ${n} signature`)),
    kill: find(new RegExp(`kill \\(owner\\): ${sig}`), "kill signature"), withdrawAndClose: find(new RegExp(`withdraw and close: ${sig}`), "withdraw signature"),
  };
  if (demo.testMint !== mint) fail("the demo and the end-to-end run used different test mints");
  say(`Demo run (registry + vault, budget ${demoBudget}, since closed)`);
  const demoPayments = [];
  for (const s of demo.payments) demoPayments.push(await checkSettlement(s, demoBudget));
  for (const [what, s] of [["kill (owner)", demo.kill], ["withdraw and close", demo.withdrawAndClose]] as const) {
    const tx = await transaction(s);
    if (tx.meta!.err !== null || !keysOf(tx).includes(VAULT_PROGRAM_ID)) fail(`${what}: not a successful vault transaction`);
    say(`  ${what}: ${s.slice(0, 16)}...${s.slice(-6)} succeeded, vault program ran, ${explorer(s)}`);
  }
  const closed = (await rpc<{ value: unknown }>("getAccountInfo", [demoBudget, { encoding: "base64", commitment: COMMITMENT }])).value === null;
  const noVault = (await rpc<{ value: unknown[] }>("getTokenAccountsByOwner", [demoBudget, { mint }, { encoding: "jsonParsed", commitment: COMMITMENT }])).value.length === 0;
  if (!closed || !noVault) fail("the demo budget or its vault account still exists after withdraw and close");
  say("  after withdraw and close: the Budget account and its vault token account no longer exist on chain");
  say();

  // ---- refusals ----
  const refusals = [
    ...(e2e.refusals as Array<{ what: string; layer: string; error: string }>).map((r) => ({ run: "end-to-end", ...r })),
    ...[...demoText.matchAll(/^(.+?): refused by the program with (\w+)/gm)].map((m) => ({ run: "demo", what: m[1]!, layer: "program", error: m[2]! })),
  ];
  say("Refusals (none became a transaction: the proxy stopped its call before anything was signed; the program's were simulated against the live devnet accounts)");
  for (const r of refusals) say(`  [${r.run}] ${r.what}: refused by the ${r.layer.toUpperCase()} with ${r.error}`);

  // ---- save ----
  const proofFile = join(OUT, "docs", "devnet-proof.txt");
  const before = existsSync(proofFile) ? readFileSync(proofFile, "utf8").split(MARKER)[0]!.trimEnd() : "";
  writeFileSync(proofFile, `${before}\n\n${lines.join("\n")}\n`);
  deployment.programs = programFacts;
  deployment.endToEnd = { ...e2e, settlements, budget: { ...decoded, vaultBalance },
    explorer: { budgetAccount: addressLink(e2e.budgetAccount), toolAccount: addressLink(e2e.toolAccount), testMint: addressLink(mint),
      setup: Object.fromEntries(Object.entries(e2e.setup as Record<string, string>).map(([k, v]) => [k, explorer(v)])) } };
  deployment.demo = { ...demo, payments: demoPayments, budgetClosedAfterWithdraw: true,
    explorer: { budgetAccount: addressLink(demoBudget), toolAccount: addressLink(demo.toolAccount),
      setup: Object.fromEntries(Object.entries(demo.setup).map(([k, v]) => [k, explorer(v)])), kill: explorer(demo.kill), withdrawAndClose: explorer(demo.withdrawAndClose) } };
  deployment.refusals = refusals;
  deployment.verifiedFromChain = { date: new Date().toISOString(), commitment: COMMITMENT, script: "scripts/devnet-verify.ts" };
  writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
  console.log("\nsaved: docs/devnet-proof.txt, deployments/devnet.json");
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
