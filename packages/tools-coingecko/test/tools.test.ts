import { describe, it, expect } from "vitest";
import { CoinGecko, coingeckoTools, riskBrief, momentum, parsePools, parseOhlcv, type Fetch } from "@pennyweight/tools-coingecko";

const MINT = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NOW = Date.parse("2026-12-14T12:00:00Z");
const pool = (o: Record<string, unknown> = {}) => ({ attributes: { address: "PoolAddr1", name: "AAA / SOL", base_token_price_usd: "0.5", reserve_in_usd: "250000", fdv_usd: "5000000", volume_usd: { h24: "400000" }, price_change_percentage: { h1: "1.5", h24: "-3" }, pool_created_at: "2026-10-01T00:00:00Z", ...o }, relationships: { dex: { data: { id: "raydium" } }, base_token: { data: { id: `solana_${(o as { _base?: string })._base ?? MINT}` } }, quote_token: { data: { id: `solana_${(o as { _quote?: string })._quote ?? USDC}` } } } });
const mkFetch = (bodies: Record<string, unknown>, calls: string[] = []): Fetch => async (url, init) => {
  calls.push(`${url}|${init?.headers?.["x-cg-pro-api-key"]}`);
  const hit = Object.entries(bodies).find(([k]) => url.includes(k));
  return hit ? { ok: true, status: 200, json: async () => hit[1] } : { ok: false, status: 404, json: async () => ({}) };
};
const call = async (t: ReturnType<typeof coingeckoTools>, name: string, args: Record<string, unknown>) => t.find((x) => x.name === name)!.handler(args);
describe("parsers", () => {
  it("reads pools and skips malformed rows", () => {
    const p = parsePools({ data: [pool(), { attributes: {} }, null] });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ address: "PoolAddr1", liquidityUsd: 250000, volume24hUsd: 400000, change24hPct: -3, dex: "raydium", baseMint: MINT, quoteMint: USDC });
  });
  it("reads OHLCV sorted by time and drops bad rows", () => {
    const c = parseOhlcv({ data: { attributes: { ohlcv_list: [[2, 1, 2, 1, 2, 10], [1, 1, 1, 1, 1, 5], ["x"], [3, "a", 1, 1, 1, 1]] } } });
    expect(c.map((x) => x.t)).toEqual([1, 2]);
  });
});

describe("risk brief", () => {
  it("scores a healthy token high and explains nothing it cannot support", () => {
    const b = riskBrief(MINT, parsePools({ data: [pool(), pool({ address: "P2", reserve_in_usd: "150000" })] }), NOW)!;
    expect(b.totalLiquidityUsd).toBe(400000);
    expect(b.topPoolSharePct).toBe(62.5);
    expect(b.screeningScore).toBe(100);
    expect(b.flags).toEqual([]);
  });
  it("flags thin, young, over-traded pools", () => {
    const b = riskBrief(MINT, parsePools({ data: [pool({ reserve_in_usd: "5000", volume_usd: { h24: "500000" }, pool_created_at: "2026-12-14T06:00:00Z", fdv_usd: "9000000" })] }), NOW)!;
    expect(b.flags).toEqual(expect.arrayContaining(["liquidity under $10k", "a single usable pool", "top pool is under 24 hours old", "24h volume is over 20x liquidity"]));
    expect(b.flags.some((f) => f.startsWith("reported FDV is over 1000x"))).toBe(true);
    expect(b.screeningScore).toBe(10);
  });
  it("reports unknown age instead of guessing", () => {
    const b = riskBrief(MINT, parsePools({ data: [pool({ pool_created_at: null })] }), NOW)!;
    expect(b.ageHours).toBeNull(); expect(b.flags).toContain("pool age unknown");
  });
  it("ignores a fake-looking pool where the token is only the quote side, and prices from token_price_usd (live-API shapes)", () => {
    const fake = pool({ address: "MoneroPool", name: "MONERO / SOL", _base: "MoneroMint1111111111111111111111111111111111", _quote: MINT, reserve_in_usd: "1680000000", volume_usd: { h24: "3000000" }, base_token_price_usd: "258.1", token_price_usd: "57.2" });
    const real = pool({ address: "SolUsdc", name: "SOL / USDC", base_token_price_usd: "57.3", token_price_usd: "57.3", reserve_in_usd: "9000000", volume_usd: { h24: "80000000" }, fdv_usd: "805000000" });
    const dust = pool({ address: "Dust", reserve_in_usd: "0.4", volume_usd: { h24: "5" } });
    const b = riskBrief(MINT, parsePools({ data: [fake, real, dust] }), NOW)!;
    expect(b.side).toBe("base");
    expect(b.topPool.address).toBe("SolUsdc");
    expect(b.poolsUsed).toBe(1);
    expect(b.totalLiquidityUsd).toBe(9000000);
    expect(b.tokenPriceUsd).toBe(57.2);
  });
  it("says so when the token appears only as the quote token", () => {
    const only = pool({ _base: "OtherMint11111111111111111111111111111111111", _quote: MINT });
    const b = riskBrief(MINT, parsePools({ data: [only] }), NOW)!;
    expect(b.side).toBe("quote-only"); expect(b.change24hPct).toBeNull(); expect(b.fdvToLiquidity).toBeNull();
    expect(b.flags.some((f) => f.includes("quote side"))).toBe(true);
  });
  it("returns null with no liquidity data", () => { expect(riskBrief(MINT, parsePools({ data: [pool({ reserve_in_usd: null })] }), NOW)).toBeNull(); });
});

describe("momentum", () => {
  const candles = (closes: number[], vol = 1) => closes.map((c, i) => ({ t: i, o: c, h: c * 1.01, l: c * 0.99, c, v: vol * (i + 1) }));
  it("computes return, drawdown and volume trend from known numbers", () => {
    const m = momentum(candles([100, 110, 99, 120]))!;
    expect(m.returnPct).toBe(20);
    expect(m.maxDrawdownPct).toBe(-10);
    expect(m.volumeTrendPct).toBe(Math.round(((3 + 4) / (1 + 2) - 1) * 100 * 100) / 100);
  });
  it("handles newest-first rows with gaps and reports them instead of assuming 48 hourly rows", () => {
    const H = 3600; const base = 1_700_000_000;
    // newest first, hours 0,1,2,6,7,8 present (3,4,5 missing)
    const rows = [8, 7, 6, 2, 1, 0].map((h, i) => ({ t: base + h * H, o: 1, h: 1.1, l: 0.9, c: 1 + (8 - h) * 0.01, v: 10 }));
    const m = momentum(rows, (base + 8 * H) * 1000 + 100 * 60_000)!;
    expect(m.candles).toBe(6); expect(m.missingHours).toBe(3); expect(m.spanHours).toBe(8);
    expect(m.newestAgeMinutes).toBe(100);
    expect(m.flags.some((f) => f.startsWith("sparse data"))).toBe(true);
    expect(m.returnPct).toBe(Math.round((1 / 1.08 - 1) * 100 * 100) / 100);
  });
  it("flags a stale newest candle", () => {
    const rows = [0, 1, 2, 3].map((h) => ({ t: 1_700_000_000 + h * 3600, o: 1, h: 1, l: 1, c: 1 + h * 0.01, v: 1 }));
    expect(momentum(rows, (1_700_000_000 + 3 * 3600) * 1000 + 300 * 60_000)!.flags.some((f) => f.startsWith("stale"))).toBe(true);
  });
  it("needs at least three candles", () => { expect(momentum(candles([1, 2]))).toBeNull(); });
});

describe("tools through a stub CoinGecko", () => {
  it("sends the key as a header only, carries attribution, and never puts the key in the output", async () => {
    const calls: string[] = [];
    const cg = new CoinGecko({ apiKey: "SECRET-KEY", fetch: mkFetch({ "/tokens/": { data: [pool()] } }, calls) });
    const r = await call(coingeckoTools(cg, () => NOW), "token_risk_brief", { mint: MINT });
    expect(r.isError).toBeFalsy();
    const text = r.content[0]!.text;
    expect(JSON.parse(text).attribution).toEqual(["Powered by CoinGecko API", "On-chain data provided by GeckoTerminal"]);
    expect(text).toContain("GeckoTerminal");
    expect(text).not.toContain("SECRET-KEY");
    expect(calls[0]).toContain(`/onchain/networks/solana/tokens/${MINT}/pools`);
    expect(calls[0]!.endsWith("|SECRET-KEY")).toBe(true);
    expect(calls[0]!.split("|")[0]).not.toContain("SECRET");
  });
  it("asks CoinGecko for the requested token's candles when a token is given", async () => {
    const calls: string[] = [];
    const rows = Array.from({ length: 6 }, (_, i) => [1_700_000_000 + i * 3600, 1, 1, 1, 1 + i * 0.01, 5]);
    const cg = new CoinGecko({ apiKey: "k", fetch: mkFetch({ "/ohlcv/hour": { data: { attributes: { ohlcv_list: rows } } } }, calls) });
    const r = await call(coingeckoTools(cg, () => NOW), "pool_momentum", { pool: MINT, token: MINT, hours: 48 });
    expect(r.isError).toBeFalsy();
    expect(calls[0]).toContain(`token=${MINT}`);
    expect(JSON.parse(r.content[0]!.text).token).toBe(MINT);
  });
  it("returns an error, which the seller does not charge for, when the upstream fails", async () => {
    const cg = new CoinGecko({ apiKey: "k", fetch: mkFetch({}) });
    const r = await call(coingeckoTools(cg, () => NOW), "token_risk_brief", { mint: MINT });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Not charged");
    expect(r.content[0]!.text).not.toContain("404 ");
  });
  it("caches identical calls briefly in memory", async () => {
    const calls: string[] = []; let t = 0;
    const cg = new CoinGecko({ apiKey: "k", fetch: mkFetch({ "/trending_pools": { data: [pool()] } }, calls), now: () => t, cacheMs: 30_000 });
    const tools = coingeckoTools(cg, () => NOW);
    await call(tools, "trending_screen", {}); await call(tools, "trending_screen", {});
    expect(calls).toHaveLength(1);
    t = 31_000; await call(tools, "trending_screen", {});
    expect(calls).toHaveLength(2);
  });
  it("filters trending pools by liquidity", async () => {
    const cg = new CoinGecko({ apiKey: "k", fetch: mkFetch({ "/trending_pools": { data: [pool(), pool({ address: "Thin", reserve_in_usd: "1000" }), pool({ address: "NoVol", volume_usd: { h24: "0" } })] } }) });
    const r = await call(coingeckoTools(cg, () => NOW), "trending_screen", { minLiquidityUsd: 50000, limit: 10 });
    const j = JSON.parse(r.content[0]!.text);
    expect(j.considered).toBe(3); expect(j.returned).toBe(1); expect(j.pools[0].pool).toBe("PoolAddr1");
  });
  it("notes an extreme 24h price move in the trending screen", async () => {
    const cg = new CoinGecko({ apiKey: "k", fetch: mkFetch({ "/trending_pools": { data: [pool({ price_change_percentage: { h1: "1", h24: "4273" } })] } }) });
    const r = await call(coingeckoTools(cg, () => NOW), "trending_screen", {});
    expect(JSON.parse(r.content[0]!.text).pools[0].notes).toContain("24h price move over 300%");
  });
  it("refuses to start without a key", () => { expect(() => new CoinGecko({ apiKey: "" })).toThrow(); });
});
