// The "vault" x402 scheme, offline: real keys generated for the test, real transactions, a stub RPC.
import {
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { x402Client } from "@x402/core/client";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { PaymentGuard } from "@pennyweight/buyer";
import { BudgetPolicy, Ledger, SOLANA_DEVNET } from "@pennyweight/core";
import { createSeller } from "@pennyweight/seller";
import {
  ataOf, budgetPda, computeUnitLimitIx, computeUnitPriceIx, payIx, TOKEN_PROGRAM_ID, VAULT_PROGRAM_ID,
  VaultSvmClientScheme, VaultSvmFacilitatorScheme, VaultSvmServerScheme, type Rpc,
} from "@pennyweight/vault";

let agent: KeyPairSigner, feePayer: KeyPairSigner, seller: KeyPairSigner, mint: Address, tool: Address, budget: Address, other: Address;
let payeeToken: Address;

beforeAll(async () => {
  [agent, feePayer, seller] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  [mint, tool, other] = (await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()])).map((k) => k.address) as [Address, Address, Address];
  budget = await budgetPda(other, 1n);
  payeeToken = await ataOf(seller.address, mint);
});

function tokenAccount(mintOf: Address, ownerOf: Address): { owner: Address; data: Uint8Array } {
  const data = new Uint8Array(165);
  data.set(getAddressEncoder().encode(mintOf), 0);
  data.set(getAddressEncoder().encode(ownerOf), 32);
  data[108] = 1;
  return { owner: TOKEN_PROGRAM_ID, data };
}

/** Answers the five RPC calls the scheme makes and remembers what was sent. */
function stubRpc(o: { accounts?: Map<string, { owner: Address; data: Uint8Array }>; simulationError?: unknown } = {}) {
  const accounts = o.accounts ?? new Map([[payeeToken as string, tokenAccount(mint, seller.address)]]);
  const sent: string[] = [];
  const state = { simulationError: o.simulationError ?? null };
  const answer = <T>(value: T) => ({ send: async () => value });
  const rpc = {
    getLatestBlockhash: () => answer({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }),
    getAccountInfo: (a: string) => {
      const account = accounts.get(a);
      return answer({ value: account ? { owner: account.owner, data: [Buffer.from(account.data).toString("base64"), "base64"] } : null });
    },
    simulateTransaction: () => answer({ value: { err: state.simulationError, logs: [] } }),
    getSignatureStatuses: (signatures: string[]) => answer({ value: signatures.map((s) => (sent.includes(s) ? { err: null, confirmationStatus: "confirmed" } : null)) }),
    sendTransaction: (wire: string) => ({
      send: async () => {
        const signature = getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(wire)));
        sent.push(signature);
        return signature;
      },
    }),
  };
  return { rpc: rpc as unknown as Rpc, sent, state };
}

const requirements = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: "vault", network: SOLANA_DEVNET, asset: mint, amount: "1000", payTo: seller.address, maxTimeoutSeconds: 60,
  extra: { tool, feePayer: feePayer.address }, ...over,
});

const facilitator = (rpc: Rpc) => new VaultSvmFacilitatorScheme({ feePayer, rpc, network: SOLANA_DEVNET });
const asPayload = (r: PaymentRequirements, transaction: string): PaymentPayload => ({ x402Version: 2, accepted: r, payload: { transaction } });

async function clientPayload(rpc: Rpc, r = requirements(), programId?: Address): Promise<PaymentPayload> {
  const client = new VaultSvmClientScheme({ agent, budget, mint, decimals: 6, rpc, programId });
  const made = await client.createPaymentPayload(2, r);
  return asPayload(r, (made.payload as { transaction: string }).transaction);
}

/** A hand-built transaction, for the tampered cases. */
async function wire(instructions: Instruction[], payer: Address = feePayer.address): Promise<string> {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(message));
}

const pay = (over: { amount?: bigint; tool?: Address; payeeToken?: Address; programAddress?: Address } = {}) =>
  payIx({ agent, budget, mint, tool: over.tool ?? tool, payeeToken: over.payeeToken ?? payeeToken, amount: over.amount ?? 1000n, programAddress: over.programAddress });

async function reason(transaction: string, r = requirements(), rpc = stubRpc().rpc) {
  const out = await facilitator(rpc).verify(asPayload(r, transaction), r);
  return out.isValid ? "valid" : out.invalidReason;
}

describe("vault facilitator: verify", () => {
  it("accepts the transaction the client scheme builds, with the agent as payer", async () => {
    const { rpc } = stubRpc();
    const payload = await clientPayload(rpc);
    expect(await facilitator(rpc).verify(payload, requirements())).toEqual({ isValid: true, payer: agent.address });
  });

  it("never builds the same transaction twice in one blockhash window", async () => {
    const { rpc } = stubRpc();
    const made = await Promise.all([clientPayload(rpc), clientPayload(rpc), clientPayload(rpc)]);
    expect(new Set(made.map((p) => (p.payload as { transaction: string }).transaction)).size).toBe(3);
  });

  it("rejects a wrong program", async () => {
    expect(await reason(await wire([await pay({ programAddress: other })]))).toBe("wrong_program");
  });

  it("rejects a wrong amount", async () => {
    expect(await reason(await wire([await pay({ amount: 999n })]))).toBe("wrong_amount");
    expect(await reason(await wire([await pay({ amount: 1001n })]))).toBe("wrong_amount");
  });

  it("rejects a wrong tool account", async () => {
    expect(await reason(await wire([await pay({ tool: other })]))).toBe("wrong_tool");
  });

  it("rejects a wrong payee", async () => {
    const elsewhere = await ataOf(other, mint);
    const accounts = new Map([[elsewhere as string, tokenAccount(mint, other)]]);
    expect(await reason(await wire([await pay({ payeeToken: elsewhere })]), requirements(), stubRpc({ accounts }).rpc)).toBe("wrong_payee");
    // The right address, but the account now belongs to someone else.
    const moved = new Map([[payeeToken as string, tokenAccount(mint, other)]]);
    expect(await reason(await wire([await pay()]), requirements(), stubRpc({ accounts: moved }).rpc)).toBe("wrong_payee");
  });

  it("rejects any extra instruction", async () => {
    const memo: Instruction = { programAddress: address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), accounts: [], data: new Uint8Array([1]) };
    expect(await reason(await wire([await pay(), memo]))).toBe("unexpected_instruction");
    expect(await reason(await wire([await pay(), await pay({ amount: 1n })]))).toBe("unexpected_instruction");
    expect(await reason(await wire([computeUnitLimitIx(100_000), computeUnitLimitIx(100_001), await pay()]))).toBe("unexpected_instruction");
  });

  it("caps what the fee payer pays for", async () => {
    expect(await reason(await wire([computeUnitLimitIx(200_001), await pay()]))).toBe("unexpected_instruction");
    expect(await reason(await wire([computeUnitPriceIx(10_001n), await pay()]))).toBe("unexpected_instruction");
    expect(await reason(await wire([computeUnitLimitIx(200_000), computeUnitPriceIx(10_000n), await pay()]))).toBe("valid");
  });

  it("rejects another fee payer, another asset and another network", async () => {
    expect(await reason(await wire([await pay()], other))).toBe("fee_payer_mismatch");
    expect(await reason(await wire([await pay()]), requirements({ asset: other }))).toBe("wrong_asset");
    const r = requirements({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
    expect(await reason(await wire([await pay()]), r)).toBe("network_mismatch");
  });

  it("rejects a transaction the agent did not sign", async () => {
    const signed = Buffer.from(await wire([await pay()]), "base64");
    signed.fill(0, 1 + 64, 1 + 128); // the second signature slot is the agent's
    expect(await reason(signed.toString("base64"))).toBe("invalid_agent_signature");
    signed.fill(7, 1 + 64, 1 + 128);
    expect(await reason(signed.toString("base64"))).toBe("invalid_agent_signature");
  });

  it("passes the program's refusal on by name", async () => {
    const { rpc } = stubRpc({ simulationError: { InstructionError: [2, { Custom: 6014 }] } });
    expect(await reason(await wire([await pay()]), requirements(), rpc)).toBe("vault_program_refused:OverTotalCap");
  });
});

describe("vault facilitator: settle", () => {
  it("adds the fee signature, sends once and refuses a replay", async () => {
    const { rpc, sent } = stubRpc();
    const scheme = facilitator(rpc);
    const payload = await clientPayload(rpc);
    const first = await scheme.settle(payload, requirements());
    expect(first).toMatchObject({ success: true, transaction: sent[0], payer: agent.address });
    expect(await scheme.settle(payload, requirements())).toMatchObject({ success: false, errorReason: "duplicate_settlement" });
    // A restarted facilitator has no memory, but the chain does.
    expect(await facilitator(rpc).settle(payload, requirements())).toMatchObject({ success: false, errorReason: "duplicate_settlement" });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when verification fails", async () => {
    const { rpc, sent } = stubRpc();
    const out = await facilitator(rpc).settle(asPayload(requirements(), await wire([await pay({ amount: 2n })])), requirements());
    expect(out).toMatchObject({ success: false, errorReason: "wrong_amount", transaction: "" });
    expect(sent).toEqual([]);
  });
});

describe("vault scheme through the seller and the buyer guard", () => {
  async function world(rpc: Rpc, totalCap: bigint) {
    const scheme = facilitator(rpc);
    const fac = {
      verify: scheme.verify.bind(scheme),
      settle: scheme.settle.bind(scheme),
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "vault", network: SOLANA_DEVNET, extra: scheme.getExtra(SOLANA_DEVNET as never) }], extensions: [], signers: {} }),
    };
    let ran = 0;
    const sell = await createSeller({
      payTo: seller.address, facilitator: fac as never, network: SOLANA_DEVNET,
      scheme: { server: new VaultSvmServerScheme({ mint, decimals: 6 }), extraFor: () => ({ tool }) },
      tools: [{ name: "echo", description: "echo", price: "$0.001", inputSchema: { text: z.string() }, handler: async (a) => { ran++; return { content: [{ type: "text", text: String(a.text) }] }; } }],
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await sell.newServer().connect(a);
    const mcp = new Client({ name: "t", version: "0" }, { capabilities: {} });
    await mcp.connect(b);
    const payer = new x402Client().register(SOLANA_DEVNET as never, new VaultSvmClientScheme({ agent, budget, mint, decimals: 6, rpc }));
    const policy = new BudgetPolicy({ network: SOLANA_DEVNET, asset: mint, scheme: "vault", totalCap, perCallCap: totalCap < 2000n ? totalCap : 2000n, expiresAt: Math.floor(Date.now() / 1000) + 600, tools: { echo: { payTo: seller.address } } });
    const ledger = new Ledger();
    let guard: PaymentGuard | undefined;
    guard = new PaymentGuard(wrapMCPClientWithPayment(mcp, payer, { autoPayment: true, onPaymentRequested: (c) => guard!.approve(c as never) }), payer, policy, ledger);
    return { guard, policy, ledger, ran: () => ran };
  }

  it("pays through the vault, then the proxy refuses at its cap and says it was the proxy", async () => {
    const { rpc, sent } = stubRpc();
    const w = await world(rpc, 1000n);
    const paid = await w.guard.call("echo", { text: "hi" });
    expect(paid.kind === "ok" && paid.paid).toEqual({ amount: 1000n, tx: sent[0], settled: true });
    const refused = await w.guard.call("echo", { text: "hi" });
    const message = refused.kind === "refused" ? w.guard.describeRefusal(refused) : "";
    expect(message).toContain("Payment refused by the proxy (over_total_cap)");
    expect(message).toContain("test tokens");
    expect([w.ran(), sent.length]).toEqual([1, 1]);
  });

  it("says so when the program refuses, and the tool does not run", async () => {
    const { rpc, sent } = stubRpc({ simulationError: { InstructionError: [2, { Custom: 6007 }] } });
    const w = await world(rpc, 5000n);
    const r = await w.guard.call("echo", { text: "hi" });
    expect(r.kind === "ok" && r.isError).toBe(true);
    expect(JSON.stringify(r.kind === "ok" && r.content)).toContain("Payment refused by the vault program (Killed)");
    expect([w.ran(), sent.length]).toEqual([0, 0]);
    expect(w.ledger.rows().at(-1)).toMatchObject({ status: "failed", amount: "0", code: "vault_program_refused:Killed" });
  });

  it("uses the program id it was given by default", () => {
    expect(VAULT_PROGRAM_ID).toBe("9HEp9CJQXLKxKa78QsJMSLz59bAWxKYAe8sdvK4XBS5Z");
  });
});
