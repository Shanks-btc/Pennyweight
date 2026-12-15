// Three tools that return a computed result, not CoinGecko's raw response. Each answer carries the attribution CoinGecko
// asks for and says which data it was derived from. Nothing is stored. All numbers come from the response or from
// arithmetic on it; a field the response lacks is reported as unknown and never guessed.
import { z } from "zod";
import type { SellerTool } from "@pennyweight/seller";
import { BRAND } from "@pennyweight/core";
import { CoinGecko, parseOhlcv, parsePools, type Candle, type Pool } from "./client";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ATTRIB = [...BRAND.attribution];
const out = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify({ ...(o as object), attribution: ATTRIB }, null, 2) }] });
const fail = (m: string) => ({ content: [{ type: "text" as const, text: m }], isError: true });
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export type RiskBrief = {
  mint: string; tokenPriceUsd: number | null; pools: number; poolsUsed: number; side: "base" | "quote-only";
  topPool: { address: string; name: string; dex: string | null; liquidityUsd: number | null; volume24hUsd: number | null };
  totalLiquidityUsd: number; topPoolSharePct: number | null; volume24hUsd: number; turnover24h: number | null;
  ageHours: number | null; change24hPct: number | null; fdvToLiquidity: number | null; flags: string[]; screeningScore: number;
};

/** Pools below these floors are ignored: the live API returns pools with under $1 of liquidity or no volume, and pools whose reported liquidity is wildly out of line with their trading. */
export const MIN_POOL_LIQUIDITY_USD = 1_000;

/**
 * A screening heuristic, not advice. Only pools where the requested mint is the BASE token are used, because the base-token
 * fields (price change, FDV) describe that token; if the mint only ever appears as the quote token, the brief says so and
 * leaves out the base-side fields. The headline pool is the one with the most 24h volume among pools with real liquidity.
 */
export function riskBrief(mint: string, pools: Pool[], nowMs: number): RiskBrief | null {
  const base = pools.filter((p) => p.baseMint === mint);
  const side: "base" | "quote-only" = base.length > 0 ? "base" : "quote-only";
  const candidates = side === "base" ? base : pools.filter((p) => p.quoteMint === mint);
  const used = candidates.filter((p) => (p.liquidityUsd ?? 0) >= MIN_POOL_LIQUIDITY_USD && (p.volume24hUsd ?? 0) > 0);
  if (used.length === 0) return null;
  const top = [...used].sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0))[0]!;
  const total = used.reduce((s, p) => s + (p.liquidityUsd ?? 0), 0);
  const vol = used.reduce((s, p) => s + (p.volume24hUsd ?? 0), 0);
  const oldest = used.map((p) => (p.createdAt ? Date.parse(p.createdAt) : NaN)).filter(Number.isFinite);
  const topCreated = top.createdAt ? Date.parse(top.createdAt) : NaN;
  const ageHours = Number.isFinite(topCreated) ? (nowMs - topCreated) / 3_600_000 : null;
  const turnover = total > 0 ? vol / total : null;
  const share = total > 0 ? ((top.liquidityUsd ?? 0) / total) * 100 : null;
  const fdvRatio = side === "base" && top.fdvUsd !== null && total > 0 ? top.fdvUsd / total : null;
  const price = pools.map((p) => p.tokenPriceUsd).find((x): x is number => x !== null) ?? (side === "base" ? top.priceUsd : null);
  const flags: string[] = []; let score = 100;
  if (total < 10_000) { flags.push("liquidity under $10k"); score -= 40; } else if (total < 100_000) { flags.push("liquidity under $100k"); score -= 20; }
  if (used.length === 1) { flags.push("a single usable pool"); score -= 10; }
  if (share !== null && share > 90 && used.length > 1) { flags.push("over 90% of liquidity in one pool"); score -= 10; }
  if (ageHours !== null && ageHours < 24) { flags.push("top pool is under 24 hours old"); score -= 25; } else if (ageHours !== null && ageHours < 24 * 7) { flags.push("top pool is under 7 days old"); score -= 10; }
  if (turnover !== null && turnover > 20) { flags.push("24h volume is over 20x liquidity"); score -= 15; }
  if (side === "quote-only") { flags.push("token appears only as the quote side of its pools; price-change and FDV are not reported"); score -= 10; }
  if (fdvRatio !== null && fdvRatio > 1000) flags.push("reported FDV is over 1000x liquidity (FDV can cover only part of the supply, so this carries no score penalty)");
  if (ageHours === null) flags.push("pool age unknown");
  void oldest;
  return {
    mint, tokenPriceUsd: price, pools: pools.length, poolsUsed: used.length, side,
    topPool: { address: top.address, name: top.name, dex: top.dex, liquidityUsd: top.liquidityUsd, volume24hUsd: top.volume24hUsd },
    totalLiquidityUsd: round(total), topPoolSharePct: share === null ? null : round(share, 1), volume24hUsd: round(vol),
    turnover24h: turnover === null ? null : round(turnover), ageHours: ageHours === null ? null : round(ageHours, 1),
    change24hPct: side === "base" ? top.change24hPct : null, fdvToLiquidity: fdvRatio === null ? null : round(fdvRatio),
    flags, screeningScore: Math.max(0, Math.min(100, score)),
  };
}

export type Momentum = {
  candles: number; spanHours: number; missingHours: number; newestAgeMinutes: number | null;
  returnPct: number; realisedVolPctPerCandle: number; maxDrawdownPct: number; volumeTrendPct: number | null; high: number; low: number; flags: string[];
};

/** Candles come back newest first, can be fewer than asked for and can have gaps; they are sorted here and the gaps are reported, not hidden. */
export function momentum(c0: Candle[], nowMs: number | null = null): Momentum | null {
  const c = [...c0].sort((a, b) => a.t - b.t);
  if (c.length < 3) return null;
  const closes = c.map((x) => x.c);
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i - 1]! > 0 && closes[i]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rets.length < 2) return null;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1));
  let peak = closes[0]!, dd = 0;
  for (const x of closes) { peak = Math.max(peak, x); dd = Math.min(dd, x / peak - 1); }
  const half = Math.floor(c.length / 2);
  const v1 = c.slice(0, half).reduce((s, x) => s + x.v, 0), v2 = c.slice(half).reduce((s, x) => s + x.v, 0);
  const spanHours = (c.at(-1)!.t - c[0]!.t) / 3600;
  const missing = Math.max(0, Math.round(spanHours) + 1 - c.length);
  const newestAge = nowMs === null ? null : Math.max(0, Math.round((nowMs / 1000 - c.at(-1)!.t) / 60));
  const flags: string[] = [];
  if (missing > 0 && missing / (Math.round(spanHours) + 1) > 0.25) flags.push(`sparse data: ${missing} hourly candles missing in the window; volatility and drawdown are rougher estimates`);
  if (newestAge !== null && newestAge > 180) flags.push(`stale: newest candle is ${newestAge} minutes old`);
  return {
    candles: c.length, spanHours: round(spanHours, 1), missingHours: missing, newestAgeMinutes: newestAge,
    returnPct: round((closes.at(-1)! / closes[0]! - 1) * 100), realisedVolPctPerCandle: round(sd * 100),
    maxDrawdownPct: round(dd * 100), volumeTrendPct: v1 > 0 ? round((v2 / v1 - 1) * 100) : null,
    high: Math.max(...c.map((x) => x.h)), low: Math.min(...c.map((x) => x.l)), flags,
  };
}

export function coingeckoTools(cg: CoinGecko, now: () => number = Date.now): SellerTool[] {
  return [
    {
      name: "token_risk_brief", price: "$0.005", tags: ["solana", "risk", "coingecko"],
      description: "Screening brief for a Solana token mint: liquidity across pools, how concentrated it is, pool age, turnover, valuation ratio, plain-language flags and a 0-100 screening score. Derived from CoinGecko on-chain data.",
      inputSchema: { mint: z.string().regex(B58, "a Solana token mint address") },
      handler: async (a) => {
        const mint = String(a.mint);
        try {
          const pools = parsePools(await cg.get(`/onchain/networks/solana/tokens/${mint}/pools`, { page: 1 }));
          const brief = riskBrief(mint, pools, now());
          return brief ? out(brief) : fail("No pools with liquidity data were found for this mint. Not charged.");
        } catch (e) { return fail(`${(e as Error).message}. Not charged.`); }
      },
    },
    {
      name: "pool_momentum", price: "$0.005", tags: ["solana", "momentum", "coingecko"],
      description: "Price behaviour of a Solana pool over its last hourly candles: return, realised volatility, max drawdown, volume trend. Derived from CoinGecko on-chain OHLCV.",
      inputSchema: { pool: z.string().regex(B58, "a Solana pool address"), token: z.string().regex(B58, "mint of the token to price (otherwise the pool's base token)").optional(), hours: z.number().int().min(6).max(168).default(48) },
      handler: async (a) => {
        const hours = Number(a.hours ?? 48);
        try {
          const q: Record<string, string | number> = { aggregate: 1, limit: hours };
          if (a.token) q.token = String(a.token);
          const candles = parseOhlcv(await cg.get(`/onchain/networks/solana/pools/${String(a.pool)}/ohlcv/hour`, q));
          const m = momentum(candles, now());
          return m ? out({ pool: a.pool, token: a.token ?? "pool base token", requestedHours: hours, ...m }) : fail("Not enough candles to compute this. Not charged.");
        } catch (e) { return fail(`${(e as Error).message}. Not charged.`); }
      },
    },
    {
      name: "trending_screen", price: "$0.01", tags: ["solana", "trending", "coingecko"],
      description: "Trending Solana pools filtered by a minimum liquidity and 24h volume, each with a one-line risk read. Derived from CoinGecko on-chain data.",
      inputSchema: { minLiquidityUsd: z.number().min(0).default(50_000), minVolumeUsd: z.number().min(0).default(10_000), limit: z.number().int().min(1).max(20).default(10) },
      handler: async (a) => {
        const min = Number(a.minLiquidityUsd ?? 50_000), minVol = Number(a.minVolumeUsd ?? 10_000), limit = Number(a.limit ?? 10);
        try {
          const pools = parsePools(await cg.get(`/onchain/networks/solana/trending_pools`, { page: 1 }));
          const kept = pools.filter((p) => (p.liquidityUsd ?? 0) >= min && (p.volume24hUsd ?? 0) >= minVol).slice(0, limit).map((p) => {
            const ageH = p.createdAt ? (now() - Date.parse(p.createdAt)) / 3_600_000 : null;
            const notes: string[] = [];
            if (ageH !== null && ageH < 24) notes.push("under 24h old");
            if (p.volume24hUsd !== null && p.liquidityUsd && p.volume24hUsd / p.liquidityUsd > 20) notes.push("volume over 20x liquidity");
            if (p.change24hPct !== null && Math.abs(p.change24hPct) > 300) notes.push("24h price move over 300%");
            return { pool: p.address, name: p.name, dex: p.dex, liquidityUsd: p.liquidityUsd === null ? null : round(p.liquidityUsd), change24hPct: p.change24hPct, notes };
          });
          return out({ minLiquidityUsd: min, minVolumeUsd: minVol, considered: pools.length, returned: kept.length, pools: kept });
        } catch (e) { return fail(`${(e as Error).message}. Not charged.`); }
      },
    },
  ];
}
