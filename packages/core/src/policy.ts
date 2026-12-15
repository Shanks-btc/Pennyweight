// The owner's budget, applied to every payment the buyer proxy is asked to make. A payment is approved only if ALL hold:
//   - the tool is on the owner's allowlist and the payee is the one the owner named for it;
//   - the requirement is for the configured network, asset and scheme (exact, or vault on devnet);
//   - the price is at most the per-call cap;
//   - what is already committed (settled + reserved + unresolved) plus this price is at most the total cap;
//   - the budget has not expired and the kill switch is not on.
// The amount is RESERVED and written to disk BEFORE the signed payment leaves the proxy, so a crash can only make the
// proxy think it spent more than it did, never less. (A signed payment that the seller reported as failed is held for
// a short time and then stops counting; see holdThenRelease.) A reservation becomes settled when the chain confirms it, is
// released when the payment is known not to have landed, and stays counted as "unresolved" when that is not known.
// With the exact scheme the chain only enforces the balance of the wallet the proxy pays from: the per-call cap, the
// expiry and the allowlist are rules of this process, not of the chain. With the vault scheme (devnet) the vault
// program checks its own copy of the caps, expiry and allowed sellers as a second, independent layer.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type PolicyConfig = {
  network: string;
  asset: string;
  totalCap: bigint;
  perCallCap: bigint;
  /** Unix seconds. */
  expiresAt: number;
  /** tool name -> the only address that may be paid for it */
  tools: Record<string, { payTo: string }>;
  stateFile?: string;
  /** The x402 scheme that may be paid. Default "exact". */
  scheme?: string;
  /** Only look at the state file: nothing is written and reservations stay as they are (another process owns them). */
  readOnly?: boolean;
};

export type Accept = { scheme: string; network: string; asset: string; payTo: string; amount: string | bigint };

export type RefusalCode =
  | "killed" | "budget_expired" | "unknown_tool" | "unsupported_requirements"
  | "payee_not_allowed" | "invalid_amount" | "over_per_call_cap" | "over_total_cap";

export type Decision = { ok: true; amount: bigint; accept: Accept } | { ok: false; code: RefusalCode; detail: string };

type Reservation = { tool: string; amount: bigint; status: "reserved" | "unresolved"; /** Unix seconds after which an unresolved hold stops counting (a signed payment is only valid for about a minute). */ until?: number };
type State = { settled: bigint; count: number; killed: string | null; open: Record<string, Reservation> };

const no = (code: RefusalCode, detail: string): Decision => ({ ok: false, code, detail });

export class BudgetPolicy {
  private st: State = { settled: 0n, count: 0, killed: null, open: {} };

  constructor(private readonly cfg: PolicyConfig, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {
    if (cfg.perCallCap > cfg.totalCap) throw new Error("per-call cap is above the total cap");
    if (cfg.stateFile && existsSync(cfg.stateFile)) {
      try {
        const s = JSON.parse(readFileSync(cfg.stateFile, "utf8")) as { settled: string; count: number; killed: string | null; open: Record<string, { tool: string; amount: string; status: "reserved" | "unresolved"; until?: number }> };
        this.st.settled = BigInt(s.settled);
        this.st.count = Number(s.count);
        this.st.killed = s.killed ?? null;
        // A reservation that survived a restart is not known to have landed: it stays counted.
        for (const [id, r] of Object.entries(s.open ?? {})) this.st.open[id] = { tool: r.tool, amount: BigInt(r.amount), status: cfg.readOnly ? r.status : "unresolved", until: r.until };
      } catch {
        // An unreadable state file must not reset the budget to zero: treat the whole cap as spent.
        this.st.settled = cfg.totalCap;
      }
    }
  }

  get scheme(): string { return this.cfg.scheme ?? "exact"; }
  get committed(): bigint {
    let t = this.st.settled;
    for (const r of Object.values(this.st.open)) if (this.live(r)) t += r.amount;
    return t;
  }
  private live(r: Reservation): boolean { return r.until === undefined || this.now() < r.until; }
  get remaining(): bigint { return this.cfg.totalCap > this.committed ? this.cfg.totalCap - this.committed : 0n; }

  evaluate(tool: string, accepts: Accept[]): Decision {
    if (this.st.killed) return no("killed", `kill switch is on: ${this.st.killed}`);
    if (this.now() >= this.cfg.expiresAt) return no("budget_expired", "the budget has expired");
    const t = this.cfg.tools[tool];
    if (!t) return no("unknown_tool", `tool "${tool}" is not on the allowlist`);
    const right = accepts.filter((a) => a.scheme === this.scheme && a.network === this.cfg.network && a.asset === this.cfg.asset);
    if (right.length === 0) return no("unsupported_requirements", "no requirement for the configured scheme, network and asset");
    const paid = right.filter((a) => a.payTo === t.payTo);
    if (paid.length === 0) return no("payee_not_allowed", "the server asks to pay an address the owner did not name for this tool");
    let lastRefusal: Decision | null = null;
    for (const a of paid) {
      let amount: bigint;
      try { amount = BigInt(a.amount); } catch { lastRefusal = no("invalid_amount", "the price is not a whole number"); continue; }
      if (amount <= 0n) { lastRefusal = no("invalid_amount", "the price is not positive"); continue; }
      if (amount > this.cfg.perCallCap) { lastRefusal = no("over_per_call_cap", `price ${amount} is above the per-call cap ${this.cfg.perCallCap}`); continue; }
      if (this.committed + amount > this.cfg.totalCap) { lastRefusal = no("over_total_cap", `price ${amount} would pass the total cap (remaining ${this.remaining})`); continue; }
      return { ok: true, amount, accept: a };
    }
    return lastRefusal ?? no("unsupported_requirements", "no acceptable requirement");
  }

  /** Commit the amount to disk before the payment is sent. */
  reserve(id: string, tool: string, amount: bigint): void {
    if (this.st.open[id]) throw new Error(`reservation ${id} already exists`);
    if (this.committed + amount > this.cfg.totalCap) throw new Error("reservation would pass the total cap");
    this.st.open[id] = { tool, amount, status: "reserved" };
    this.save();
  }
  /** The chain confirmed the payment. */
  settle(id: string): void {
    const r = this.st.open[id]; if (!r) return;
    this.st.settled += r.amount; this.st.count += 1; delete this.st.open[id]; this.save();
  }
  /** The payment is known not to have landed (refused before sending, or the facilitator reported failure with no transaction). */
  release(id: string): void { if (this.st.open[id]) { delete this.st.open[id]; this.save(); } }
  /** The outcome is not known. The amount keeps counting against the budget until the owner resolves it. */
  markUnresolved(id: string): void { const r = this.st.open[id]; if (r) { r.status = "unresolved"; this.save(); } }
  /**
   * The payment was signed but the seller answered with an error or a failed settlement, so it was probably not sent.
   * The signed payment stays valid for a short time and a dishonest seller could still send it, so the amount keeps
   * counting for `holdSeconds` and then stops counting.
   */
  holdThenRelease(id: string, holdSeconds: number): void {
    const r = this.st.open[id]; if (!r) return;
    r.status = "unresolved"; r.until = this.now() + holdSeconds; this.save();
  }

  kill(reason = "stopped by the owner"): void { this.st.killed = reason; this.save(); }
  resume(): void { this.st.killed = null; this.save(); }

  snapshot() {
    const unresolved = Object.values(this.st.open).filter((r) => r.status === "unresolved" && this.live(r)).reduce((s, r) => s + r.amount, 0n);
    const reserved = Object.values(this.st.open).filter((r) => r.status === "reserved" && this.live(r)).reduce((s, r) => s + r.amount, 0n);
    return {
      totalCap: this.cfg.totalCap, perCallCap: this.cfg.perCallCap, expiresAt: this.cfg.expiresAt,
      settled: this.st.settled, reserved, unresolved, remaining: this.remaining, payments: this.st.count,
      killed: this.st.killed, expired: this.now() >= this.cfg.expiresAt,
      tools: Object.keys(this.cfg.tools),
    };
  }

  private save(): void {
    if (!this.cfg.stateFile || this.cfg.readOnly) return;
    const open: Record<string, { tool: string; amount: string; status: string; until?: number }> = {};
    for (const [id, r] of Object.entries(this.st.open)) {
      if (!this.live(r)) { delete this.st.open[id]; continue; }
      open[id] = { tool: r.tool, amount: r.amount.toString(), status: r.status, until: r.until };
    }
    const tmp = `${this.cfg.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ settled: this.st.settled.toString(), count: this.st.count, killed: this.st.killed, open }), { mode: 0o600 });
    renameSync(tmp, this.cfg.stateFile);
  }
}
