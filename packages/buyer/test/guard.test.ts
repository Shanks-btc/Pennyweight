import { describe, it, expect } from "vitest";
import { world } from "./helpers";

describe("buyer guard against a real MCP server with a stub facilitator", () => {
  it("pays within budget, verifies, runs the tool, settles and records a receipt", async () => {
    const w = await world();
    const r = await w.guard.call("echo", { text: "hi" });
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") { expect(JSON.stringify(r.content)).toContain("hi"); expect(r.paid?.settled).toBe(true); expect(r.paid?.tx).toBe("STUBTX1"); }
    expect(w.calls).toEqual({ verify: 1, settle: 1 });
    expect(w.policy.snapshot().settled).toBe(1000n);
    expect(w.ledger.receipts()).toHaveLength(1);
  });

  it("stops at the total cap: the sixth 1000-unit call never reaches the tool", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) expect((await w.guard.call("echo", { text: "x" })).kind).toBe("ok");
    const r = await w.guard.call("echo", { text: "x" });
    expect(r.kind).toBe("refused");
    if (r.kind === "refused") expect(r.code).toBe("over_total_cap");
    expect(w.ran()).toBe(5);
    expect(w.policy.snapshot().remaining).toBe(0n);
    expect(w.ledger.rows().some((x) => x.status === "blocked" && x.code === "over_total_cap")).toBe(true);
  });

  it("refuses a price above the per-call cap before anything is signed", async () => {
    const w = await world({ price: "$0.003" });
    const r = await w.guard.call("echo", { text: "x" });
    expect(r.kind === "refused" && r.code).toBe("over_per_call_cap");
    expect(w.calls.verify).toBe(0); expect(w.ran()).toBe(0);
  });

  it("refuses a payee the owner did not name", async () => {
    const w = await world({ payToAllowed: "SomeoneElse" });
    const r = await w.guard.call("echo", { text: "x" });
    expect(r.kind === "refused" && r.code).toBe("payee_not_allowed");
    expect(w.ran()).toBe(0);
  });

  it("refuses everything after the kill switch and after expiry", async () => {
    const w = await world();
    w.policy.kill("test");
    const r = await w.guard.call("echo", { text: "x" });
    expect(r.kind === "refused" && r.code).toBe("killed");
    const e = await world({ expiresAt: Math.floor(Date.now() / 1000) - 1 });
    const r2 = await e.guard.call("echo", { text: "x" });
    expect(r2.kind === "refused" && r2.code).toBe("budget_expired");
  });

  it("does not charge when the tool throws", async () => {
    const w = await world();
    const r = await w.guard.call("boom", {});
    expect(w.calls.settle).toBe(0);
    expect(w.policy.snapshot().settled).toBe(0n);
    // held for a short time because the signed payment is still valid for about a minute
    expect(w.policy.snapshot().unresolved).toBe(1000n);
    expect(w.ledger.rows().at(-1)?.code).toBe("tool_error_not_charged");
    expect(r.kind === "ok" ? r.isError : true).toBe(true);
  });

  it("does not charge when a tool runs past its time limit", async () => {
    const w = await world({ slowMs: 600 });
    const r = await w.guard.call("echo", { text: "x" });
    expect(w.calls.settle).toBe(0);
    expect(w.policy.snapshot().settled).toBe(0n);
    expect(r.kind === "ok" ? r.isError : true).toBe(true);
  });

  it("records a failed settlement as no receipt and holds the amount briefly", async () => {
    const w = await world({ failSettle: true });
    await w.guard.call("echo", { text: "x" });
    const s = w.policy.snapshot();
    expect(s.settled).toBe(0n); expect(s.reserved).toBe(0n); expect(s.unresolved).toBe(1000n);
    expect(w.ledger.receipts()).toHaveLength(0);
  });

  it("serialises concurrent calls so they cannot overspend the cap", async () => {
    const w = await world({ totalCap: 3000n });
    const rs = await Promise.all(Array.from({ length: 6 }, () => w.guard.call("echo", { text: "x" })));
    expect(rs.filter((r) => r.kind === "ok" && r.paid?.settled)).toHaveLength(3);
    expect(rs.filter((r) => r.kind === "refused")).toHaveLength(3);
    expect(w.policy.snapshot().settled).toBe(3000n);
  });
});
