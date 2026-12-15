// The two programs on devnet: register a tool, fill a budget, pay three times, then show what the program refuses.
//   npx tsx scripts/devnet-vault-demo.ts
// Real devnet transactions with a test token. Output (public values only) goes to docs/devnet-demo-output.txt.
import type { Address } from "@solana/kit";
import { shortAddress } from "@pennyweight/core";
import {
  accountData, ataOf, budgetPda, computeUnitLimitIx, createBudgetIx, depositIx, killIx, payIx, REGISTRY_PROGRAM_ID,
  registerToolIx, send, simulate, toolIdFor, toolPda, unsignedWire, VAULT_PROGRAM_ID, withdrawAndCloseIx,
} from "@pennyweight/vault";
import { devnet, ensureMint, ensureTokens, key, tokenBalance, topUp, transcript } from "./devnet-common";

const PRICE = 1000n;

async function main() {
  const out = transcript();
  const { rpc } = await devnet();
  const [deployer, owner, agent, seller, mintKey] = await Promise.all(["deployer", "owner", "agent", "seller", "mint"].map(key));
  const mint = mintKey!.address;

  out.say(`Pennyweight vault demo on Solana devnet, ${new Date().toISOString()}`);
  out.say(`vault program    ${VAULT_PROGRAM_ID}`);
  out.say(`registry program ${REGISTRY_PROGRAM_ID}`);
  out.say(`owner ${shortAddress(owner!.address)}  agent ${shortAddress(agent!.address)}  seller ${shortAddress(seller!.address)}`);

  // Setup: rent money for the owner and seller, the test mint and the two token accounts. The deployer pays all fees.
  await topUp(rpc, deployer!, owner!.address, 10_000_000n);
  await topUp(rpc, deployer!, seller!.address, 5_000_000n);
  await ensureMint(rpc, deployer!, mintKey!);
  const ownerToken = await ensureTokens(rpc, deployer!, owner!.address, mint, 5000n);
  const sellerToken = await ensureTokens(rpc, deployer!, seller!.address, mint, 0n);
  out.say(`test mint        ${mint} (6 decimals, throwaway)`);
  out.say();

  const toolId = toolIdFor(`vault-demo-${Date.now()}`);
  const tool = await toolPda(seller!.address, toolId);
  const registered = await send(rpc, deployer!, [await registerToolIx({ seller: seller!, toolId, payee: seller!.address, mint, price: PRICE })]);
  out.say(`register tool (price ${PRICE} = 0.001): ${registered}`);
  out.say(`  tool account ${tool}`);

  const id = BigInt(Date.now());
  const budget = await budgetPda(owner!.address, id);
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const created = await send(rpc, deployer!, [await createBudgetIx({
    owner: owner!, id, agent: agent!.address, mint, totalCap: 3000n, perCallCap: 2000n, expiresAt, sellers: [seller!.address],
  })]);
  out.say(`create budget (total 3000, per call 2000, one seller): ${created}`);
  out.say(`  budget account ${budget}`);
  out.say(`deposit 5000: ${await send(rpc, deployer!, [await depositIx({ owner: owner!, budget, mint, amount: 5000n })])}`);
  out.say();

  const pay = (amount: bigint, payeeToken: Address = sellerToken) => payIx({ agent: agent!, budget, mint, tool, payeeToken, amount });
  for (let n = 1; n <= 3; n++) {
    // A different compute limit each time, so three equal payments are three different transactions.
    out.say(`pay ${n} (agent signs, ${PRICE}): ${await send(rpc, deployer!, [computeUnitLimitIx(60_000 + n), await pay(PRICE)])}`);
  }

  async function refused(label: string, expected: string, amount: bigint, payeeToken?: Address) {
    const result = await simulate(rpc, await unsignedWire(rpc, deployer!.address, [await pay(amount, payeeToken)]));
    if (result.error !== expected) throw new Error(`${label}: expected ${expected}, the program answered ${result.error ?? "ok"}`);
    out.say(`${label}: refused by the program with ${result.error} (simulation, nothing sent)`);
    const log = result.logs.find((l) => l.includes("PW_REFUSED"));
    if (log) out.say(`  ${log}`);
  }

  await refused("4th payment", "OverTotalCap", PRICE);
  await refused("wrong price (999)", "InvalidAmount", 999n);
  await refused("wrong payee", "PayeeNotAllowed", PRICE, await ataOf(owner!.address, mint));
  out.say(`kill (owner): ${await send(rpc, deployer!, [killIx({ signer: owner!, budget })])}`);
  await refused("payment after kill", "Killed", PRICE);
  out.say();

  const vault = await ataOf(budget, mint);
  const held = await tokenBalance(rpc, vault);
  const before = await tokenBalance(rpc, ownerToken);
  out.say(`withdraw and close: ${await send(rpc, deployer!, [await withdrawAndCloseIx({ owner: owner!, budget, mint })])}`);
  out.say(`  the vault held ${held}; the owner got back ${(await tokenBalance(rpc, ownerToken)) - before}`);
  out.say(`  vault account closed: ${(await accountData(rpc, vault)) === null}; budget account closed: ${(await accountData(rpc, budget)) === null}`);
  out.say(`  the seller's test-token balance: ${await tokenBalance(rpc, sellerToken)}`);
  out.save("docs/devnet-demo-output.txt");
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
