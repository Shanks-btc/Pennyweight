// The budget on disk, for readers other than the proxy that owns it. The proxy writes its caps once to
// budget-config.json (tool names only, no addresses) next to budget.json; a reader rebuilds the same snapshot
// from the two files without writing anything.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatUsd } from "./money";
import { BudgetPolicy } from "./policy";

export type BudgetConfigFile = { totalCap: string; perCallCap: string; expiresAt: number; tools: string[] };

export function writeBudgetConfig(stateDir: string, c: { totalCap: bigint; perCallCap: bigint; expiresAt: number; tools: string[] }): void {
  const file: BudgetConfigFile = { totalCap: c.totalCap.toString(), perCallCap: c.perCallCap.toString(), expiresAt: c.expiresAt, tools: c.tools };
  writeFileSync(join(stateDir, "budget-config.json"), JSON.stringify(file), { mode: 0o600 });
}

/** The amounts as dollar strings, in the order pennyweight_budget reports them. */
export function budgetJson(s: ReturnType<BudgetPolicy["snapshot"]>) {
  return {
    totalCap: formatUsd(s.totalCap), settled: formatUsd(s.settled), reserved: formatUsd(s.reserved), unresolved: formatUsd(s.unresolved),
    remaining: formatUsd(s.remaining), payments: s.payments, killed: s.killed, expired: s.expired, expiresAt: s.expiresAt, tools: s.tools,
  };
}

/** The current snapshot of the budget in `stateDir`, or null when no proxy has written one there. */
export function readBudgetSnapshot(stateDir: string, now?: () => number): ReturnType<BudgetPolicy["snapshot"]> | null {
  const configFile = join(stateDir, "budget-config.json");
  if (!existsSync(configFile)) return null;
  const c = JSON.parse(readFileSync(configFile, "utf8")) as BudgetConfigFile;
  const tools = Object.fromEntries(c.tools.map((name) => [name, { payTo: "" }]));
  const policy = new BudgetPolicy({
    network: "", asset: "", totalCap: BigInt(c.totalCap), perCallCap: BigInt(c.perCallCap), expiresAt: c.expiresAt, tools,
    stateFile: join(stateDir, "budget.json"), readOnly: true,
  }, now);
  return policy.snapshot();
}
