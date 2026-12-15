// Calls the three tools directly against the real CoinGecko API (free reads, no payments, no wallet). Run: npx tsx scripts/live-coingecko.ts
import { readFileSync } from "node:fs";
import { CoinGecko, coingeckoTools } from "@pennyweight/tools-coingecko";
const env = (() => { try { return Object.fromEntries(readFileSync(".env", "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()])); } catch { return {} as Record<string, string>; } })();
const key = process.env.COINGECKO_PRO_API_KEY || env.COINGECKO_PRO_API_KEY;
if (!key) { console.error("COINGECKO_PRO_API_KEY missing: copy .env.example to .env and fill it in (or set it in the environment)"); process.exit(1); }
const SOL = "So11111111111111111111111111111111111111112";
const tools = coingeckoTools(new CoinGecko({ apiKey: key }));
const run = async (name: string, args: Record<string, unknown>) => {
  const r = await tools.find((t) => t.name === name)!.handler(args);
  const text = r.content[0]!.text;
  console.log(`\n=== ${name} ${r.isError ? "(ERROR)" : ""}\n${text.length > 2500 ? text.slice(0, 2500) + "\n...(truncated)" : text}`);
  return { r, text };
};
const brief = await run("token_risk_brief", { mint: SOL });
let pool = "";
try { pool = JSON.parse(brief.text).topPool.address; } catch { /* brief failed */ }
if (pool) await run("pool_momentum", { pool, token: SOL, hours: 48 });
await run("trending_screen", { minLiquidityUsd: 50000, minVolumeUsd: 10000, limit: 5 });
console.log("\nDone. Each tool made 1 CoinGecko call (about 1 credit each).");
