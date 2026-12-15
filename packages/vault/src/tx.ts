/** Building, simulating and sending transactions. No URL or key ever ends up in an error message. */
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import { describeChainError } from "./program";

export type Rpc = ReturnType<typeof createSolanaRpc>;

export const COMPUTE_BUDGET_PROGRAM_ID = address("ComputeBudget111111111111111111111111111111");

export function computeUnitLimitIx(units: number): Instruction {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data };
}

export function computeUnitPriceIx(microLamports: bigint): Instruction {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data };
}

export async function latestBlockhash(rpc: Rpc) {
  const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return value;
}

/** A transaction signed by every signer attached to `feePayer` and the instructions. */
export async function signedTransaction(rpc: Rpc, feePayer: TransactionSigner, instructions: Instruction[]) {
  const blockhash = await latestBlockhash(rpc);
  return signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    ),
  );
}

/** An unsigned wire transaction, for simulating what the program would say. */
export async function unsignedWire(rpc: Rpc, feePayer: Address, instructions: Instruction[]): Promise<Base64EncodedWireTransaction> {
  const blockhash = await latestBlockhash(rpc);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

export interface Simulation {
  /** Program error name, or undefined when it would succeed. */
  error?: string;
  logs: string[];
}

/** `sigVerify` checks the signatures too: what the cluster would say about this exact transaction. */
export async function simulate(rpc: Rpc, wire: Base64EncodedWireTransaction, sigVerify = false): Promise<Simulation> {
  const { value } = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify, commitment: "confirmed" }).send();
  return { error: describeChainError(value.err), logs: [...(value.logs ?? [])] };
}

export class ChainError extends Error {
  constructor(
    readonly reason: string,
    readonly signature?: Signature,
  ) {
    super(reason);
    this.name = "ChainError";
  }
}

/** Sends an already signed wire transaction and waits for "confirmed". */
export async function sendAndConfirm(
  rpc: Rpc,
  wire: Base64EncodedWireTransaction,
  signature: Signature,
  timeoutMs = 60_000,
): Promise<Signature> {
  try {
    await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  } catch (e) {
    // Preflight refused it, so it never landed. Keep only the program's own error name.
    const context = (e as { context?: { err?: unknown } }).context;
    const simulated = context?.err ? describeChainError(context.err) : (await simulate(rpc, wire)).error;
    throw new ChainError(simulated ?? "send_failed", signature);
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (status?.err) throw new ChainError(describeChainError(status.err) ?? "transaction_failed", signature);
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return signature;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new ChainError("confirmation_timeout", signature);
}

/** Builds, signs, sends and confirms. */
export async function send(rpc: Rpc, feePayer: TransactionSigner, instructions: Instruction[]): Promise<Signature> {
  const tx = await signedTransaction(rpc, feePayer, instructions);
  return sendAndConfirm(rpc, getBase64EncodedWireTransaction(tx), getSignatureFromTransaction(tx));
}

export async function accountData(rpc: Rpc, account: Address): Promise<{ data: Uint8Array; owner: Address } | null> {
  const { value } = await rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return null;
  return { data: new Uint8Array(getBase64Encoder().encode(value.data[0])), owner: value.owner };
}

/** Refuses to go on unless the RPC serves the chain the CAIP-2 id names. */
export async function assertNetwork(rpc: Rpc, network: string): Promise<void> {
  const reference = network.split(":")[1] ?? "";
  const genesis = await rpc.getGenesisHash().send();
  if (reference.length < 32 || !genesis.startsWith(reference)) {
    throw new Error("the RPC endpoint does not serve the expected Solana cluster");
  }
}
