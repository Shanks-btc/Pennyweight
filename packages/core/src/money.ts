// USDC on Solana has 6 decimals. Amounts are carried as bigint base units everywhere; strings only at the edges.
export const USDC_DECIMALS = 6;
export const USDC_MAINNET_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

/** "0.05", "$0.05" or "5" (dollars) to base units. Rejects anything that is not a plain non-negative decimal with up to 6 places. */
export function parseUsd(input: string | number): bigint {
  const s = String(input).trim().replace(/^\$/, "");
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) throw new Error(`not a dollar amount: ${JSON.stringify(input)}`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

/** Base units to a "0.005000" style string (always 6 places so columns line up). */
export function formatUsd(base: bigint): string {
  const neg = base < 0n;
  const v = neg ? -base : base;
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** First 4 and last 4 characters, the only form of an address that logs and ledgers may carry. */
export function shortAddress(a: string): string {
  return a.length <= 10 ? a : `${a.slice(0, 4)}...${a.slice(-4)}`;
}
