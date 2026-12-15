import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetPolicy, Ledger, parseUsd, formatUsd, shortAddress, redactValue, SOLANA_MAINNET, USDC_MAINNET_MINT } from "@pennyweight/core";

const PAYEE = "U7vgSELLERSELLERSELLERSELLERSELLERSELLER36T6";
const accept = (o: Partial<{ scheme: string; network: string; asset: string; payTo: string; amount: string }> = {}) =>
  ({ scheme: "exact", network: SOLANA_MAINNET, asset: USDC_MAINNET_MINT, payTo: PAYEE, amount: "1000", ...o });
const cfg = (o = {}) => ({ network: SOLANA_MAINNET, asset: USDC_MAINNET_MINT, totalCap: 5000n, perCallCap: 2000n, expiresAt: 2000, tools: { price: { payTo: PAYEE } }, ...o });
const mk = (o = {}, now = 1000) => new BudgetPolicy(cfg(o), () => now);

describe("money", () => {
  it("parses and formats dollar amounts without floats", () => {
    expect(parseUsd("$0.005")).toBe(5000n);
    expect(parseUsd("1")).toBe(1_000_000n);
    expect(formatUsd(5000n)).toBe("0.005000");
    expect(() => parseUsd("0.0000001")).toThrow();
    expect(() => parseUsd("-1")).toThrow();
    expect(() => parseUsd("1e3")).toThrow();
  });
  it("shortens addresses to first and last four", () => { expect(shortAddress("U7vgSELLERSELLERSELLERSELLERSELLERSELLER36T6")).toBe("U7vg...36T6"); });
});

describe("budget policy", () => {
  it("approves a payment inside every limit", () => {
    const d = mk().evaluate("price", [accept()]);
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.amount).toBe(1000n);
  });
  it.each([
    ["a tool that is not on the allowlist", () => mk().evaluate("other", [accept()]), "unknown_tool"],
    ["another payee", () => mk().evaluate("price", [accept({ payTo: "Eviltwin" })]), "payee_not_allowed"],
    ["another network", () => mk().evaluate("price", [accept({ network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" })]), "unsupported_requirements"],
    ["another asset", () => mk().evaluate("price", [accept({ asset: "OtherMint" })]), "unsupported_requirements"],
    ["another scheme", () => mk().evaluate("price", [accept({ scheme: "upto" })]), "unsupported_requirements"],
    ["a price above the per-call cap", () => mk().evaluate("price", [accept({ amount: "2001" })]), "over_per_call_cap"],
    ["a zero price", () => mk().evaluate("price", [accept({ amount: "0" })]), "invalid_amount"],
    ["a price that is not a number", () => mk().evaluate("price", [accept({ amount: "abc" })]), "invalid_amount"],
    ["an expired budget", () => mk({}, 2000).evaluate("price", [accept()]), "budget_expired"],
  ])("refuses %s", (_n, run, code) => {
    const d = run();
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe(code);
  });

  it("refuses once reservations would pass the total cap, and counts reserved, settled and unresolved", () => {
    const p = mk();
    for (let i = 0; i < 5; i++) { const d = p.evaluate("price", [accept()]); expect(d.ok).toBe(true); p.reserve(`r${i}`, "price", 1000n); }
    const d = p.evaluate("price", [accept()]);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe("over_total_cap");
    p.release("r0");
    expect(p.evaluate("price", [accept()]).ok).toBe(true);
    p.settle("r1"); p.markUnresolved("r2");
    const s = p.snapshot();
    expect(s.settled).toBe(1000n); expect(s.unresolved).toBe(1000n); expect(s.reserved).toBe(2000n); expect(s.remaining).toBe(1000n); expect(s.payments).toBe(1);
  });

  it("picks the first acceptable requirement when the server offers several", () => {
    const d = mk().evaluate("price", [accept({ amount: "9999" }), accept({ amount: "500" })]);
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.amount).toBe(500n);
  });

  it("the kill switch refuses everything until resumed", () => {
    const p = mk(); p.kill("test");
    const d = p.evaluate("price", [accept()]);
    expect(!d.ok && d.code).toBe("killed");
    p.resume();
    expect(p.evaluate("price", [accept()]).ok).toBe(true);
  });

  it("rejects a per-call cap above the total cap", () => { expect(() => mk({ perCallCap: 9000n })).toThrow(); });

  it("keeps the committed amount across a restart and never resets to zero", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-")); const stateFile = join(dir, "state.json");
    const a = new BudgetPolicy(cfg({ stateFile }), () => 1000);
    a.reserve("x", "price", 1000n); a.reserve("y", "price", 1000n); a.settle("y");
    const b = new BudgetPolicy(cfg({ stateFile }), () => 1000);
    const s = b.snapshot();
    expect(s.settled).toBe(1000n);
    expect(s.unresolved).toBe(1000n); // the reservation that was open at the restart is not known to have landed
    expect(s.remaining).toBe(3000n);
  });

  it("holds a failed payment for a short time and then stops counting it", () => {
    let now = 1000;
    const p = new BudgetPolicy(cfg(), () => now);
    p.reserve("a", "price", 2000n);
    p.holdThenRelease("a", 150);
    expect(p.snapshot().remaining).toBe(3000n);
    now = 1149; expect(p.snapshot().remaining).toBe(3000n);
    now = 1150; expect(p.snapshot().remaining).toBe(5000n);
  });

  it("treats an unreadable state file as fully spent", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-")); const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, "{ not json");
    expect(new BudgetPolicy(cfg({ stateFile }), () => 1000).remaining).toBe(0n);
  });
});

describe("ledger and redaction", () => {
  it("never writes key material and only counts rows with a signature as receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-")); const file = join(dir, "ledger.jsonl");
    const l = new Ledger(file);
    const secret = Array.from({ length: 64 }, (_, i) => i);
    l.add({ id: "1", tool: "price", status: "settled", amount: "1000", tx: "SIG1", detail: JSON.stringify(secret) });
    l.add({ id: "2", tool: "price", status: "blocked", amount: "0", code: "over_total_cap" });
    l.add({ id: "3", tool: "price", status: "settled", amount: "1000" });
    expect(l.receipts().map((r) => r.id)).toEqual(["1"]);
    expect(JSON.stringify(l.rows())).not.toContain("[0,1,2,3");
    expect(new Ledger(file).rows()).toHaveLength(3);
  });
  it("redacts secret-named fields and 64-number arrays", () => {
    const out = redactValue({ apiKey: "abc", nested: { secretKey: [1, 2], ok: "fine" }, bytes: Array.from({ length: 64 }, (_, i) => i), n: 5n }) as Record<string, unknown>;
    expect(out.apiKey).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).secretKey).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).ok).toBe("fine");
    expect(out.bytes).toBe("[redacted-bytes]");
    expect(out.n).toBe("5");
  });
});
