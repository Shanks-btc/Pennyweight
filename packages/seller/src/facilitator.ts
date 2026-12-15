// A facilitator that runs inside the seller's own process. It verifies the buyer's signed payment and, after the tool
// has run, broadcasts it. The fee payer is its own wallet, so the buyer never needs SOL. Measured cost on mainnet:
// about 10 000 lamports per settled payment. The hosted facilitator at x402.org supports Solana devnet only.
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import { registerExactSvmScheme } from "@x402/svm/exact/facilitator";
import { toFacilitatorSvmSigner } from "@x402/svm";
import type { KeyPairSigner } from "@solana/kit";
import { SOLANA_MAINNET } from "@pennyweight/core";

export type LocalFacilitatorOptions = { feePayer: KeyPairSigner; rpcUrl: string; network?: string; onEvent?: (e: { op: "verify" | "settle"; ok: boolean; reason?: string; tx?: string }) => void };

export function createLocalFacilitator(o: LocalFacilitatorOptions): FacilitatorClient {
  const network = (o.network ?? SOLANA_MAINNET) as `${string}:${string}`;
  const fac = new x402Facilitator();
  registerExactSvmScheme(fac, { signer: toFacilitatorSvmSigner(o.feePayer, { defaultRpcUrl: o.rpcUrl }), networks: network });
  return {
    async verify(p, r) { const out = await fac.verify(p, r); o.onEvent?.({ op: "verify", ok: out.isValid, reason: out.invalidReason }); return out; },
    async settle(p, r) { const out = await fac.settle(p, r); o.onEvent?.({ op: "settle", ok: out.success, reason: out.errorReason, tx: out.transaction || undefined }); return out; },
    async getSupported() { return fac.getSupported(); },
  } as FacilitatorClient;
}
