// Audit helper: counts, and optionally caps, the requests a process makes to coingecko.com.
//   node --import ./scripts/cg-counter.mjs ...      with PW_CG_COUNT_FILE=<file>  [PW_CG_MAX=<n>]
// One line is appended per request: the time and the request path with any address masked. Never the key, the query string or the response.
// With PW_CG_MAX set, a request past that many lines in the file is refused before it leaves the process.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const file = process.env.PW_CG_COUNT_FILE;
const max = process.env.PW_CG_MAX ? Number(process.env.PW_CG_MAX) : Infinity;
if (file && !globalThis.__pwCgCounter) {
  globalThis.__pwCgCounter = true;
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let u;
    try { u = new URL(url); } catch { u = null; }
    if (u && /(^|\.)coingecko\.com$/.test(u.hostname)) {
      const used = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
      if (used >= max) throw new Error(`CoinGecko request cap of ${max} reached`);
      appendFileSync(file, `${new Date().toISOString()} ${u.pathname.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "<address>")}\n`);
    }
    return real(input, init);
  };
}
