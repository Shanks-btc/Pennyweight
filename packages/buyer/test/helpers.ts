// A complete offline x402 world: a stub facilitator (no chain), a stub client scheme (no keys), and a real MCP server
// and client talking over an in-memory pipe. The payment wrapper, the 402 flow and the guard are the real code.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { x402Client } from "@x402/core/client";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import { BudgetPolicy, Ledger, SOLANA_MAINNET, USDC_MAINNET_MINT } from "@pennyweight/core";
import { createSeller } from "@pennyweight/seller";
import { PaymentGuard } from "@pennyweight/buyer";

export const SELLER = "SeLLeR1111111111111111111111111111111111111";

export function stubFacilitator(opts: { failSettle?: boolean } = {}) {
  const calls = { verify: 0, settle: 0 };
  const fac = {
    async verify() { calls.verify++; return { isValid: true, payer: "payer" }; },
    async settle() { calls.settle++; return opts.failSettle ? { success: false, errorReason: "stub_settle_failed", transaction: "", network: SOLANA_MAINNET } : { success: true, transaction: `STUBTX${calls.settle}`, network: SOLANA_MAINNET, payer: "payer" }; },
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: SOLANA_MAINNET, extra: { feePayer: "FeePayer1111111111111111111111111111111111" } }], extensions: [], signers: { "solana:*": ["FeePayer1111111111111111111111111111111111"] } }; },
  };
  return { fac: fac as never, calls };
}

export async function world(o: { price?: string; totalCap?: bigint; perCallCap?: bigint; failSettle?: boolean; payToAllowed?: string; slowMs?: number; expiresAt?: number } = {}) {
  const { fac, calls } = stubFacilitator({ failSettle: o.failSettle });
  let ran = 0;
  const seller = await createSeller({
    payTo: SELLER, facilitator: fac, toolTimeoutMs: 200,
    tools: [
      { name: "echo", description: "echo", price: o.price ?? "$0.001", inputSchema: { text: z.string() }, handler: async (a) => { ran++; if (o.slowMs) await new Promise((r) => setTimeout(r, o.slowMs)); return { content: [{ type: "text", text: String(a.text) }] }; } },
      { name: "boom", description: "always throws", price: "$0.001", inputSchema: {}, handler: async () => { ran++; throw new Error("boom"); } },
    ],
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await seller.newServer().connect(a);
  const mcp = new Client({ name: "t", version: "0" }, { capabilities: {} });
  await mcp.connect(b);

  const scheme = { scheme: "exact", findDefaultAsset: (asset: string) => (asset === USDC_MAINNET_MINT ? { asset, decimals: 6, symbol: "USDC" } : undefined), async createPaymentPayload(v: number, req: unknown) { return { x402Version: v, payload: { stub: true }, accepted: req } as never; } };
  const payer = new x402Client().register("solana:*", scheme as never);
  const policy = new BudgetPolicy({
    network: SOLANA_MAINNET, asset: USDC_MAINNET_MINT, totalCap: o.totalCap ?? 5000n, perCallCap: o.perCallCap ?? 2000n,
    expiresAt: o.expiresAt ?? Math.floor(Date.now() / 1000) + 600,
    tools: { echo: { payTo: o.payToAllowed ?? SELLER }, boom: { payTo: o.payToAllowed ?? SELLER } },
  });
  const ledger = new Ledger();
  let guardRef: PaymentGuard | undefined;
  const x = wrapMCPClientWithPayment(mcp, payer, { autoPayment: true, onPaymentRequested: (c) => guardRef!.approve(c as never) });
  guardRef = new PaymentGuard(x, payer, policy, ledger);
  return { guard: guardRef, policy, ledger, calls, ran: () => ran, seller, mcp };
}
