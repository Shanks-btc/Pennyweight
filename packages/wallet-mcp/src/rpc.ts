// Two read-only Solana RPC calls over plain fetch. Errors never carry the URL, which may hold an API key.
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

async function call<T>(rpcUrl: string, method: string, params: unknown[], fetchFn: Fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error("the RPC endpoint could not be reached");
  }
  if (!res.ok) throw new Error(`the RPC endpoint answered HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { result?: T; error?: { code?: number } } | null;
  if (!body || body.result === undefined) throw new Error(`the RPC request failed${body?.error?.code !== undefined ? ` (code ${body.error.code})` : ""}`);
  return body.result;
}

export async function solLamports(rpcUrl: string, owner: string, fetchFn: Fetch): Promise<bigint> {
  const r = await call<{ value: number }>(rpcUrl, "getBalance", [owner, { commitment: "confirmed" }], fetchFn);
  return BigInt(r.value);
}

/** All of the owner's token accounts for one mint, added up, in base units. */
export async function tokenBaseUnits(rpcUrl: string, owner: string, mint: string, fetchFn: Fetch): Promise<bigint> {
  const r = await call<{ value: Array<{ account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }> }>(
    rpcUrl, "getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }], fetchFn);
  return r.value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
}
