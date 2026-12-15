// The facilitator behind the service: the seller's own createLocalFacilitator for "exact", and, when a vault program
// is configured (devnet only), the vault scheme next to it.
import { createSolanaRpc, type Address, type KeyPairSigner } from "@solana/kit";
import type { FacilitatorClient } from "@x402/core/server";
import type { Network } from "@x402/core/types";
import { SOLANA_DEVNET } from "@pennyweight/core";
import { VAULT_SCHEME, VaultSvmFacilitatorScheme } from "@pennyweight/vault";
import { createLocalFacilitator } from "../../seller/src/facilitator";

export type BuildOptions = { feePayer: KeyPairSigner; rpcUrl: string; network: string; vaultProgram?: Address };

export function buildFacilitator(o: BuildOptions): FacilitatorClient {
  const exact = createLocalFacilitator({ feePayer: o.feePayer, rpcUrl: o.rpcUrl, network: o.network });
  if (!o.vaultProgram) return exact;
  if (o.network !== SOLANA_DEVNET) throw new Error("the vault scheme is served on devnet only");
  const vault = new VaultSvmFacilitatorScheme({ feePayer: o.feePayer, rpc: createSolanaRpc(o.rpcUrl), network: o.network, programId: o.vaultProgram });
  const pick = (scheme: string) => (scheme === VAULT_SCHEME ? vault : exact);
  return {
    verify: (payload, requirements) => pick(requirements.scheme).verify(payload, requirements),
    settle: (payload, requirements) => pick(requirements.scheme).settle(payload, requirements),
    async getSupported() {
      const base = await exact.getSupported();
      const network = o.network as Network;
      return { ...base, kinds: [...base.kinds, { x402Version: 2, scheme: VAULT_SCHEME, network, extra: vault.getExtra(network) }] };
    },
  };
}
