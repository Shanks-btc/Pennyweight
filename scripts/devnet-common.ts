// Shared by the devnet scripts. Devnet only: the cluster is checked before anything is sent, and SOLANA_RPC_URL
// (mainnet) is never read. Keys are the throwaway ones in programs/keys/, which is git-ignored.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSolanaRpc, type Address, type KeyPairSigner } from "@solana/kit";
import { getCreateAccountInstruction, getTransferSolInstruction } from "@solana-program/system";
import {
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { SOLANA_DEVNET } from "@pennyweight/core";
import { accountData, assertNetwork, ataOf, send, type Rpc } from "@pennyweight/vault";
import { loadSigner } from "../packages/buyer/src/keys";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Where results are written: the repo, unless a rehearsal points somewhere else. */
export const OUT = process.env.PENNYWEIGHT_OUT_DIR ?? ROOT;
export const keyFile = (name: string) => join(ROOT, "programs", "keys", `${name}.json`);
export const key = (name: string) => loadSigner(keyFile(name));
export const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;

/** Prints each line and keeps it, so the run can be saved. */
export function transcript() {
  const lines: string[] = [];
  return {
    say(line = "") {
      lines.push(line);
      console.log(line);
    },
    save(file: string) {
      mkdirSync(dirname(join(OUT, file)), { recursive: true });
      writeFileSync(join(OUT, file), lines.join("\n") + "\n");
    },
  };
}

export async function devnet(): Promise<{ rpc: Rpc; rpcUrl: string }> {
  const rpcUrl = process.env.SOLANA_DEVNET_RPC_URL ?? "https://api.devnet.solana.com";
  const rpc = createSolanaRpc(rpcUrl);
  await assertNetwork(rpc, SOLANA_DEVNET);
  return { rpc, rpcUrl };
}

export async function tokenBalance(rpc: Rpc, tokenAccount: Address): Promise<bigint> {
  const account = await accountData(rpc, tokenAccount);
  return account ? new DataView(account.data.buffer, account.data.byteOffset).getBigUint64(64, true) : 0n;
}

/** Sends devnet SOL from `payer` when `to` holds less than `atLeast`. */
export async function topUp(rpc: Rpc, payer: KeyPairSigner, to: Address, atLeast: bigint): Promise<void> {
  const { value } = await rpc.getBalance(to, { commitment: "confirmed" }).send();
  if (value < atLeast) await send(rpc, payer, [getTransferSolInstruction({ source: payer, destination: to, amount: atLeast * 2n - value })]);
}

/** The throwaway 6-decimal test mint (real USDC is not on devnet); `payer` is its mint authority. */
export async function ensureMint(rpc: Rpc, payer: KeyPairSigner, mint: KeyPairSigner): Promise<void> {
  if (await accountData(rpc, mint.address)) return;
  const space = BigInt(getMintSize());
  const lamports = await rpc.getMinimumBalanceForRentExemption(space).send();
  await send(rpc, payer, [
    getCreateAccountInstruction({ payer, newAccount: mint, lamports, space, programAddress: TOKEN_PROGRAM_ADDRESS }),
    getInitializeMint2Instruction({ mint: mint.address, decimals: 6, mintAuthority: payer.address }),
  ]);
}

/** Opens the owner's token account if needed and mints until it holds at least `atLeast`. */
export async function ensureTokens(rpc: Rpc, authority: KeyPairSigner, owner: Address, mint: Address, atLeast: bigint): Promise<Address> {
  const token = await ataOf(owner, mint);
  if (!(await accountData(rpc, token))) {
    await send(rpc, authority, [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: authority, owner, mint })]);
  }
  const held = await tokenBalance(rpc, token);
  if (held < atLeast) await send(rpc, authority, [getMintToInstruction({ mint, token, mintAuthority: authority, amount: atLeast - held })]);
  return token;
}
