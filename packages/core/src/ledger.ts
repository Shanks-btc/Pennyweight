// An append-only record of what happened to every payment decision: settled, blocked, failed or unresolved.
// Rows pass through the redactor, carry short addresses only, and are the data behind the dashboard.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { redactValue } from "./redact";

export type LedgerStatus = "settled" | "blocked" | "failed" | "unresolved";
export type LedgerRow = {
  ts: number; id: string; tool: string; status: LedgerStatus;
  amount: string; payTo?: string; tx?: string; code?: string; detail?: string;
};

export class Ledger {
  private mem: LedgerRow[] = [];
  constructor(private readonly file?: string) {
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { this.mem.push(JSON.parse(line) as LedgerRow); } catch { /* skip a damaged line */ }
      }
    }
  }
  add(row: Omit<LedgerRow, "ts"> & { ts?: number }): LedgerRow {
    const full = redactValue({ ts: Math.floor(Date.now() / 1000), ...row }) as LedgerRow;
    this.mem.push(full);
    if (this.file) appendFileSync(this.file, JSON.stringify(full) + "\n", { mode: 0o600 });
    return full;
  }
  rows(): LedgerRow[] { return [...this.mem]; }
  /** Rows that do not carry a transaction signature are never presented as receipts. */
  receipts(): LedgerRow[] { return this.mem.filter((r) => r.status === "settled" && r.tx); }
}
