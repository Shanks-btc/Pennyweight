import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Every case here fails in flag validation, before a key file, an RPC or the network is touched.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ADDR = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const run = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "packages/seller/src/cli.ts", ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, COINGECKO_PRO_API_KEY: "test-key-not-real" },
  });
const failsWith = (r: ReturnType<typeof run>, text: string) => {
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/^error: /);
  expect(r.stderr).toContain(text);
  expect(r.stderr).not.toMatch(/\n\s+at /);
  expect(r.stdout).toBe("");
};

describe("the seller command line, devnet vault mode", () => {
  it("documents the two vault flags", () => {
    const r = run("--help");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--devnet-vault <mint>");
    expect(r.stdout).toContain("--tool-account <tool>=<account>");
  }, 30_000);

  it("keeps the mainnet path: no --pay-to is still refused first", () => {
    failsWith(run(), "need --pay-to");
  }, 30_000);

  it("needs a standalone facilitator, because the built-in one only does the exact scheme", () => {
    failsWith(run("--pay-to", ADDR, "--fee-payer", "unused.json", "--devnet-vault", ADDR), "--facilitator-url");
  }, 30_000);

  it("takes --tool-account only with --devnet-vault", () => {
    failsWith(run("--pay-to", ADDR, "--facilitator-url", "http://127.0.0.1:1", "--tool-account", `token_risk_brief=${ADDR}`), "only for --devnet-vault");
  }, 30_000);

  it("wants a registry account for every tool it serves, and none for a tool it does not", () => {
    const base = ["--pay-to", ADDR, "--facilitator-url", "http://127.0.0.1:1", "--devnet-vault", ADDR];
    failsWith(run(...base, "--tool-account", `token_risk_brief=${ADDR}`), "pool_momentum");
    failsWith(run(...base, "--tool-account", "token_risk_brief=nope"), "tool=<registry account address>");
    const all = ["token_risk_brief", "pool_momentum", "trending_screen", "not_a_tool"].flatMap((t) => ["--tool-account", `${t}=${ADDR}`]);
    failsWith(run(...base, ...all), "not_a_tool");
  }, 60_000);
});
