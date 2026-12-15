/**
 * The x402 payment scheme "vault" (devnet): the payment is a `pay` instruction of the vault program, signed by the
 * agent's session key, with the fee payer left for the facilitator. The chain itself enforces the budget.
 *
 *   resource server   puts the registry Tool account in `extra.tool`, next to payTo, amount and the mint as asset
 *   client            builds and partly signs compute-budget + vault `pay`
 *   facilitator       accepts that and nothing else, simulates, then signs the fee, sends and confirms
 */
import {
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Address,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  Price,
  SchemeNetworkClient,
  SchemeNetworkFacilitator,
  SchemeNetworkServer,
  SettleResponse,
  SupportedKind,
  VerifyResponse,
} from "@x402/core/types";
import { parseUsd } from "@pennyweight/core";
import { ataOf, payIx, TOKEN_PROGRAM_ID, VAULT_ERRORS, VAULT_PROGRAM_ID } from "./program";
import {
  accountData,
  ChainError,
  COMPUTE_BUDGET_PROGRAM_ID,
  computeUnitLimitIx,
  computeUnitPriceIx,
  latestBlockhash,
  sendAndConfirm,
  simulate,
  type Rpc,
} from "./tx";

export const VAULT_SCHEME = "vault";

/** Ceilings on what the fee payer will pay for: 200 000 units at 10 000 micro-lamports is 2 000 lamports. */
export const MAX_COMPUTE_UNITS = 200_000;
export const MAX_COMPUTE_UNIT_PRICE = 10_000n;

// ---- client ----

export type VaultClientOptions = {
  agent: KeyPairSigner;
  budget: Address;
  mint: Address;
  decimals: number;
  rpc: Rpc;
  programId?: Address;
};

export class VaultSvmClientScheme implements SchemeNetworkClient {
  readonly scheme = VAULT_SCHEME;
  constructor(private readonly o: VaultClientOptions) {}

  /** Lets the x402 client apply its dollar spend limit to the test mint. */
  readonly findDefaultAsset = (asset: string) => (asset === this.o.mint ? { asset, decimals: this.o.decimals, symbol: "TEST" } : undefined);

  async createPaymentPayload(x402Version: number, r: PaymentRequirements) {
    const { feePayer, tool } = (r.extra ?? {}) as { feePayer?: string; tool?: string };
    if (!feePayer || !tool) throw new Error("the vault scheme needs extra.feePayer and extra.tool");
    if (r.asset !== this.o.mint) throw new Error("the requirement's asset is not the budget's mint");
    const pay = await payIx({
      agent: this.o.agent,
      budget: this.o.budget,
      mint: this.o.mint,
      tool: address(tool),
      payeeToken: await ataOf(address(r.payTo), this.o.mint),
      amount: BigInt(r.amount),
      programAddress: this.o.programId,
    });
    // A random compute limit and price, so two calls within one blockhash window are never the same transaction.
    const [a, b] = crypto.getRandomValues(new Uint32Array(2));
    const blockhash = await latestBlockhash(this.o.rpc);
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(feePayer), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([computeUnitLimitIx(100_000 + (a! % 60_000)), computeUnitPriceIx(BigInt(1 + (b! % 1000))), pay], m),
    );
    const signed = await partiallySignTransactionMessageWithSigners(message);
    return { x402Version, payload: { transaction: getBase64EncodedWireTransaction(signed) } };
  }
}

// ---- resource server ----

export class VaultSvmServerScheme implements SchemeNetworkServer {
  readonly scheme = VAULT_SCHEME;
  readonly defaultAssetTransferMethod = "default";
  readonly paymentFlows = { default: { supported: ["authorization"] as const, default: "authorization" as const } };

  constructor(private readonly asset: { mint: string; decimals: number }) {
    if (asset.decimals !== 6) throw new Error("the vault scheme prices a 6-decimal mint");
  }

  getAssetDecimals(asset: string): number | undefined {
    return asset === this.asset.mint ? this.asset.decimals : undefined;
  }

  async parsePrice(price: Price) {
    if (typeof price === "object") return { amount: price.amount, asset: price.asset, extra: price.extra ?? {} };
    return { amount: parseUsd(String(price)).toString(), asset: this.asset.mint, extra: {} };
  }

  async enhancePaymentRequirements(r: PaymentRequirements, kind: SupportedKind): Promise<PaymentRequirements> {
    return { ...r, extra: { ...r.extra, feePayer: kind.extra?.feePayer } };
  }
}

// ---- facilitator ----

export type VaultFacilitatorOptions = {
  feePayer: KeyPairSigner;
  rpc: Rpc;
  network: string;
  programId?: Address;
};

type Checked =
  | { ok: true; transaction: Transaction; key: string; agent: Address }
  | { ok: false; reason: string; agent?: Address };

const refusedByProgram = (error: string) => (VAULT_ERRORS as readonly string[]).includes(error);

export class VaultSvmFacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme = VAULT_SCHEME;
  readonly caipFamily = "solana:*";
  /** Messages already sent, with the time they may be forgotten (a blockhash lives about a minute). */
  private readonly sent = new Map<string, number>();

  constructor(private readonly o: VaultFacilitatorOptions) {}

  getExtra(_network: Network) {
    return { feePayer: this.o.feePayer.address };
  }

  getSigners(_network: string) {
    return [this.o.feePayer.address];
  }

  /** Everything that must be true before the fee payer's signature goes anywhere near the transaction. */
  private async check(payload: PaymentPayload, r: PaymentRequirements): Promise<Checked> {
    const no = (reason: string, agent?: Address): Checked => ({ ok: false, reason, agent });
    if (r.scheme !== VAULT_SCHEME || payload.accepted?.scheme !== VAULT_SCHEME) return no("unsupported_scheme");
    if (r.network !== this.o.network || payload.accepted.network !== this.o.network) return no("network_mismatch");

    let transaction: Transaction;
    let message;
    try {
      const wire = (payload.payload as { transaction?: unknown }).transaction;
      if (typeof wire !== "string" || wire.length > 2000) return no("invalid_transaction");
      transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
      message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    } catch {
      return no("invalid_transaction");
    }
    if (message.version !== 0 && message.version !== "legacy") return no("invalid_transaction");
    if ("addressTableLookups" in message && message.addressTableLookups?.length) return no("address_lookup_table_not_allowed");

    const keys = message.staticAccounts;
    if (keys[0] !== this.o.feePayer.address) return no("fee_payer_mismatch");
    if (message.header.numSignerAccounts !== 2) return no("unexpected_signers");
    const agent = keys[1]!;

    const instructions = message.instructions.map((ix) => ({
      program: keys[ix.programAddressIndex]!,
      accounts: (ix.accountIndices ?? []).map((i) => keys[i]!),
      data: new Uint8Array(ix.data ?? new Uint8Array()),
    }));
    const seen = new Set<number>();
    for (const ix of instructions.filter((i) => i.program === COMPUTE_BUDGET_PROGRAM_ID)) {
      const view = new DataView(ix.data.buffer);
      const limit = ix.data[0] === 2 && ix.data.length === 5 && view.getUint32(1, true) <= MAX_COMPUTE_UNITS;
      const price = ix.data[0] === 3 && ix.data.length === 9 && view.getBigUint64(1, true) <= MAX_COMPUTE_UNIT_PRICE;
      if (ix.accounts.length || !(limit || price) || seen.has(ix.data[0]!)) return no("unexpected_instruction", agent);
      seen.add(ix.data[0]!);
    }
    const others = instructions.filter((i) => i.program !== COMPUTE_BUDGET_PROGRAM_ID);
    if (others.length !== 1) return no("unexpected_instruction", agent);
    const pay = others[0]!;
    if (pay.program !== (this.o.programId ?? VAULT_PROGRAM_ID)) return no("wrong_program", agent);
    if (pay.data[0] !== 2 || pay.data.length !== 9 || pay.accounts.length !== 7) return no("unexpected_instruction", agent);

    const [signer, , mint, , tool, payeeToken, tokenProgram] = pay.accounts;
    if (signer !== agent) return no("agent_mismatch", agent);
    if (pay.accounts.includes(this.o.feePayer.address)) return no("fee_payer_used_by_program", agent);
    if (tokenProgram !== TOKEN_PROGRAM_ID) return no("wrong_token_program", agent);
    if (mint !== r.asset) return no("wrong_asset", agent);
    if (tool !== (r.extra as { tool?: string } | undefined)?.tool) return no("wrong_tool", agent);
    if (!/^\d{1,20}$/.test(r.amount) || new DataView(pay.data.buffer).getBigUint64(1, true) !== BigInt(r.amount)) return no("wrong_amount", agent);

    const signature = transaction.signatures[agent];
    if (!signature || !(await verifySignature(await getPublicKeyFromAddress(agent), signature, transaction.messageBytes))) {
      return no("invalid_agent_signature", agent);
    }

    const account = await accountData(this.o.rpc, payeeToken!);
    if (!account || account.owner !== TOKEN_PROGRAM_ID || account.data.length !== 165) return no("wrong_payee", agent);
    // A token account holds its mint in bytes 0-32 and its owner in bytes 32-64.
    const field = (at: number) => getAddressDecoder().decode(account.data.subarray(at, at + 32));
    if (field(0) !== r.asset || field(32) !== r.payTo) return no("wrong_payee", agent);

    const key = Buffer.from(transaction.messageBytes).toString("base64");
    if (this.sent.has(key)) return no("duplicate_settlement", agent);

    const result = await simulate(this.o.rpc, getBase64EncodedWireTransaction(transaction));
    if (result.error) {
      return no(refusedByProgram(result.error) ? `vault_program_refused:${result.error}` : `simulation_failed:${result.error}`, agent);
    }
    return { ok: true, transaction, key, agent };
  }

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    const checked = await this.check(payload, requirements);
    return checked.ok ? { isValid: true, payer: checked.agent } : { isValid: false, invalidReason: checked.reason, payer: checked.agent };
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    const network = requirements.network;
    const fail = (errorReason: string, transaction = ""): SettleResponse => ({ success: false, errorReason, transaction, network });
    const checked = await this.check(payload, requirements);
    if (!checked.ok) return fail(checked.reason);

    // Claim the message before the next await: two identical requests must not both be answered "paid".
    const now = Date.now();
    for (const [key, until] of this.sent) if (until < now) this.sent.delete(key);
    if (this.sent.has(checked.key)) return fail("duplicate_settlement");
    this.sent.set(checked.key, now + 5 * 60_000);

    const signed = await partiallySignTransaction([this.o.feePayer.keyPair], checked.transaction);
    const signature = getSignatureFromTransaction(signed);
    const known = await this.o.rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send();
    if (known.value[0]) return fail("duplicate_settlement", signature);
    try {
      await sendAndConfirm(this.o.rpc, getBase64EncodedWireTransaction(signed), signature);
    } catch (e) {
      const reason = e instanceof ChainError ? e.reason : "send_failed";
      if (reason === "confirmation_timeout") return fail("vault_unconfirmed", signature);
      return fail(refusedByProgram(reason) ? `vault_program_refused:${reason}` : reason, signature);
    }
    return { success: true, transaction: signature, network, payer: checked.agent };
  }
}
