import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { budgetJson, BudgetPolicy, Ledger, writeBudgetConfig } from "@pennyweight/core";
import { createWalletServer, walletBalance, walletBudget, walletHistory } from "../src/server";
import type { Fetch } from "../src/rpc";

const ADDRESS = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SECRET_URL = "https://rpc.example.test/?api-key=do-not-print";
const SIGNATURE = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

const stubRpc: Fetch = async (_url, init) => {
  const { method } = JSON.parse(String(init.body)) as { method: string };
  const result = method === "getBalance"
    ? { value: 1_500_000_000 }
    : { value: [1, 2].map((n) => ({ account: { data: { parsed: { info: { tokenAmount: { amount: String(n * 1_000_000) } } } } } })) };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pw-wallet-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const options = () => ({ address: ADDRESS, rpcUrl: SECRET_URL, stateDir: dir, fetch: stubRpc });

function writeState(): BudgetPolicy {
  const cap = { totalCap: 50_000n, perCallCap: 10_000n, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const policy = new BudgetPolicy({ ...cap, network: "n", asset: "a", tools: { brief: { payTo: ADDRESS } }, stateFile: join(dir, "budget.json") });
  writeBudgetConfig(dir, { ...cap, tools: ["brief"] });
  policy.reserve("one", "brief", 5_000n);
  policy.settle("one");
  policy.reserve("two", "brief", 2_000n);
  return policy;
}

describe("wallet_balance", () => {
  it("shows USDC and SOL for the address, shortened", async () => {
    expect(await walletBalance(options())).toEqual({ address: "7xKX...gAsU", usdc: "3.000000", sol: "1.500000000" });
  });

  it("never puts the RPC URL in an error", async () => {
    const thrown: Fetch = async (url) => { throw new Error(`connect failed for ${url}`); };
    const limited: Fetch = async () => new Response("slow down", { status: 429 });
    for (const fetch of [thrown, limited]) {
      const error = await walletBalance({ ...options(), fetch }).then(() => "", (e: Error) => e.message);
      expect(error).toMatch(/RPC endpoint/);
      expect(error).not.toContain("do-not-print");
    }
  });
});

describe("wallet_budget", () => {
  it("is the proxy's snapshot, read without touching the state file", () => {
    const policy = writeState();
    const before = readFileSync(join(dir, "budget.json"), "utf8");
    const seen = walletBudget(options());
    expect(seen).toEqual(budgetJson(policy.snapshot()));
    expect(seen).toMatchObject({ settled: "0.005000", reserved: "0.002000", unresolved: "0.000000", remaining: "0.043000", tools: ["brief"] });
    expect(readFileSync(join(dir, "budget.json"), "utf8")).toBe(before);
    expect(JSON.stringify(seen)).not.toContain(ADDRESS);
  });

  it("says so when there is no budget yet", () => {
    expect(() => walletBudget(options())).toThrow(/no budget found/);
    expect(existsSync(join(dir, "budget.json"))).toBe(false);
  });
});

describe("wallet_history", () => {
  const fill = (n: number) => {
    const ledger = new Ledger(join(dir, "ledger.jsonl"));
    ledger.add({ id: "b", tool: "brief", status: "blocked", amount: "0", code: "over_total_cap" });
    ledger.add({ id: "f", tool: "brief", status: "failed", amount: "0" });
    ledger.add({ id: "u", tool: "brief", status: "unresolved", amount: "7000" });
    for (let i = 0; i < n; i++) ledger.add({ id: `s${i}`, tool: "brief", status: "settled", amount: "5000", tx: SIGNATURE });
  };

  it("lists settled, released and unresolved entries, newest first, with short signatures", () => {
    fill(1);
    const rows = walletHistory(options());
    expect(rows.map((r) => r.status)).toEqual(["settled", "unresolved", "released"]);
    expect(rows[0]).toMatchObject({ tool: "brief", amount: "0.005000", signature: "5VER...kQUW" });
    expect(Number.isNaN(Date.parse(rows[0]!.time))).toBe(false);
  });

  it("gives 20 entries by default and never more than 100", () => {
    fill(150);
    expect(walletHistory(options())).toHaveLength(20);
    expect(walletHistory(options(), 3)).toHaveLength(3);
    expect(walletHistory(options(), 500)).toHaveLength(100);
  });
});

describe("the MCP server", () => {
  it("has exactly the three read-only tools and answers through MCP", async () => {
    writeState();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([createWalletServer(options()).connect(a), client.connect(b)]);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["wallet_balance", "wallet_budget", "wallet_history"]);
    const res = await client.callTool({ name: "wallet_balance", arguments: {} });
    expect(JSON.stringify(res.content)).toContain("1.500000000");
    expect(JSON.stringify(res.content)).not.toContain("do-not-print");
    await client.close();
  });
});

describe("it cannot sign", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

  /** Every repo file reachable from the package's sources, and every outside import with what it takes. */
  function importGraph() {
    const src = join(root, "packages/wallet-mcp/src");
    const queue = readdirSync(src).map((f) => join(src, f));
    const files = new Set<string>();
    const outside: Array<{ from: string; names: string }> = [];
    while (queue.length) {
      const file = queue.pop()!;
      if (files.has(file)) continue;
      files.add(file);
      const text = readFileSync(file, "utf8");
      // import/export ... from "x", a bare import "x", and import("x").
      for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?([^"';()=]*?)\s+from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
        const spec = m[2] ?? m[3] ?? m[4]!;
        if (spec.startsWith(".")) queue.push(resolve(dirname(file), `${spec}.ts`));
        else if (spec === "@pennyweight/core") queue.push(join(root, "packages/core/src/index.ts"));
        else outside.push({ from: spec, names: m[1] ?? "" });
      }
    }
    return { files: [...files], outside };
  }

  it("imports no key loader, signer or keypair code", () => {
    const { files, outside } = importGraph();
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      expect(file.replaceAll("\\", "/")).not.toMatch(/\/packages\/(buyer|seller|vault|facilitator)\/|keys\.ts$|signer|keypair/i);
      expect(readFileSync(file, "utf8")).not.toMatch(/loadSigner|createKeyPair|generateKeyPair|KeyPairSigner|signTransaction|partiallySign|sendTransaction/);
    }
    for (const i of outside) {
      expect(i.from).toMatch(/^(node:|@modelcontextprotocol\/sdk\/server\/|@solana\/kit$|zod$)/);
      if (i.from === "@solana/kit") expect(i.names.replace(/\s/g, "")).toBe("{isAddress}");
    }
  });
});

describe("the command line", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "packages/wallet-mcp/src/cli.ts", ...args], { cwd: root, encoding: "utf8" });

  it("prints usage for --help and -h", () => {
    for (const flag of ["--help", "-h"]) {
      const r = run(flag);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Usage: npm run wallet");
    }
  });

  it("reports a bad flag or address without a stack trace", () => {
    for (const args of [["--private-key", "x"], ["--address", "nope"], []]) {
      const r = run(...args);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/^error: /);
      expect(r.stderr).not.toMatch(/\n\s+at /);
      expect(r.stdout).toBe("");
    }
  });
});
