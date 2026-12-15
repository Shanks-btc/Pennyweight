// A small CoinGecko Pro on-chain (GeckoTerminal) client. The key comes from the environment and is sent only as a
// header. Responses are cached in memory for a few seconds, never written to disk (CoinGecko's terms restrict storage).
export const CG_BASE = "https://pro-api.coingecko.com/api/v3";

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class CoinGeckoError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class CoinGecko {
  private cache = new Map<string, { at: number; value: unknown }>();
  constructor(private readonly opts: { apiKey: string; fetch?: Fetch; base?: string; cacheMs?: number; timeoutMs?: number; now?: () => number }) {
    if (!opts.apiKey) throw new Error("COINGECKO_PRO_API_KEY is not set");
  }

  async get<T = unknown>(path: string, query: Record<string, string | number> = {}): Promise<T> {
    const q = new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)]));
    const url = `${this.opts.base ?? CG_BASE}${path}${q.size ? `?${q}` : ""}`;
    const now = (this.opts.now ?? Date.now)();
    const hit = this.cache.get(url);
    if (hit && now - hit.at < (this.opts.cacheMs ?? 30_000)) return hit.value as T;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 8_000);
    try {
      const res = await (this.opts.fetch ?? (fetch as unknown as Fetch))(url, { headers: { "x-cg-pro-api-key": this.opts.apiKey, accept: "application/json" }, signal: ctl.signal });
      if (!res.ok) throw new CoinGeckoError(res.status, res.status === 429 ? "CoinGecko rate limit reached" : `CoinGecko returned HTTP ${res.status}`);
      const value = await res.json();
      this.cache.set(url, { at: now, value });
      return value as T;
    } catch (e) {
      if (e instanceof CoinGeckoError) throw e;
      throw new CoinGeckoError(0, ctl.signal.aborted ? "CoinGecko request timed out" : "CoinGecko request failed");
    } finally { clearTimeout(timer); }
  }
}

export type Pool = {
  address: string; name: string; priceUsd: number | null; liquidityUsd: number | null; fdvUsd: number | null;
  volume24hUsd: number | null; change24hPct: number | null; change1hPct: number | null; createdAt: string | null; dex: string | null;
  /** Mint of the base and quote token, read from relationships (ids look like "solana_<mint>"). */
  baseMint: string | null; quoteMint: string | null;
  /** attributes.token_price_usd: the price of the token the pools were requested for (present on token-pool calls, absent on trending). */
  tokenPriceUsd: number | null;
};

const mintOf = (id: unknown): string | null => (typeof id === "string" && id.includes("_") ? id.slice(id.indexOf("_") + 1) : null);

const num = (v: unknown): number | null => { const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN; return Number.isFinite(n) ? n : null; };

/** Reads one entry of the on-chain pools response shape (data[].attributes, relationships.dex). */
export function parsePool(raw: unknown): Pool | null {
  const r = raw as { attributes?: Record<string, unknown>; relationships?: { dex?: { data?: { id?: string } }; base_token?: { data?: { id?: string } }; quote_token?: { data?: { id?: string } } } } | null;
  const a = r?.attributes; if (!a || typeof a.address !== "string") return null;
  const vol = a.volume_usd as Record<string, unknown> | undefined;
  const chg = a.price_change_percentage as Record<string, unknown> | undefined;
  return {
    address: a.address, name: String(a.name ?? ""), priceUsd: num(a.base_token_price_usd), liquidityUsd: num(a.reserve_in_usd), fdvUsd: num(a.fdv_usd),
    volume24hUsd: num(vol?.h24), change24hPct: num(chg?.h24), change1hPct: num(chg?.h1),
    createdAt: typeof a.pool_created_at === "string" ? a.pool_created_at : null, dex: r?.relationships?.dex?.data?.id ?? null,
    baseMint: mintOf(r?.relationships?.base_token?.data?.id), quoteMint: mintOf(r?.relationships?.quote_token?.data?.id),
    tokenPriceUsd: num(a.token_price_usd),
  };
}

export function parsePools(body: unknown): Pool[] {
  const d = (body as { data?: unknown[] } | null)?.data;
  return Array.isArray(d) ? d.map(parsePool).filter((p): p is Pool => p !== null) : [];
}

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
export function parseOhlcv(body: unknown): Candle[] {
  const list = (body as { data?: { attributes?: { ohlcv_list?: unknown[] } } } | null)?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  const out: Candle[] = [];
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [t, o, h, l, c, v] = row.map(Number);
    if ([t, o, h, l, c, v].every(Number.isFinite)) out.push({ t: t!, o: o!, h: h!, l: l!, c: c!, v: v! });
  }
  return out.sort((x, y) => x.t - y.t);
}
