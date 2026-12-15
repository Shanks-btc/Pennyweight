// The facilitator refuses a payment to a wallet that has no USDC token account (invalid_exact_svm_recipient_ata_missing).
// The seller must create it once. On mainnet it costs about 0.00075 SOL of rent, paid by whoever creates it.
import { address, createSolanaRpc, type KeyPairSigner } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { USDC_MAINNET_MINT } from "@pennyweight/core";

export async function receivingAccountExists(rpcUrl: string, owner: string, mint = USDC_MAINNET_MINT): Promise<boolean> {
  const rpc = createSolanaRpc(rpcUrl);
  const [ata] = await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const info = await rpc.getAccountInfo(ata, { encoding: "base64" }).send();
  return info.value !== null;
}

export async function receivingAccountAddress(owner: string, mint = USDC_MAINNET_MINT): Promise<string> {
  const [ata] = await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}
export type { KeyPairSigner };
