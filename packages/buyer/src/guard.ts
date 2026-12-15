// The guard sits between an agent and any paid MCP server. Every paid call goes through it one at a time:
//   402 from the tool -> policy.evaluate -> reserve (written to disk) -> sign and send -> record settled / released / unresolved.
// The x402 client signs only the one requirement the policy approved, never another one the server lists.
import { randomUUID } from "node:crypto";
import type { x402MCPClient } from "@x402/mcp";
import type { x402Client } from "@x402/core/client";
import { BudgetPolicy, Ledger, Mutex, formatUsd, shortAddress, type Accept, type RefusalCode } from "@pennyweight/core";

export type GuardResult =
  | { kind: "ok"; content: unknown[]; isError?: boolean; paid?: { amount: bigint; tx?: string; settled: boolean } }
  | { kind: "refused"; code: RefusalCode; detail: string }
  | { kind: "error"; message: string };

/** A signed Solana payment is valid for about a minute; 150 s covers the blockhash window. */
export const HOLD_SECONDS = 150;

type Current = { id: string; tool: string; accept: Accept; amount: bigint };

/** The vault program's error name, when a vault-scheme payment came back refused by the chain. */
function programRefusal(accept: Accept, answer: unknown): string | undefined {
  if (accept.scheme !== "vault") return undefined;
  return /vault_program_refused:([A-Za-z]+)/.exec(JSON.stringify(answer ?? ""))?.[1];
}

export class PaymentGuard {
  private readonly lock = new Mutex();
  private current: Current | null = null;
  private refusal: { code: RefusalCode; detail: string } | null = null;
  private blockedTool = "";
  /** True once the x402 client has actually signed a payment for the current call. Before that, nothing has left the process. */
  private signed = false;

  constructor(
    private readonly mcp: x402MCPClient,
    private readonly payer: x402Client,
    readonly policy: BudgetPolicy,
    readonly ledger: Ledger,
  ) {
    this.payer.onAfterPaymentCreation(async () => { this.signed = true; });
    this.payer.registerPolicy((_v, reqs) => {
      const c = this.current;
      if (!c) return [];
      return reqs.filter((r) => r.scheme === c.accept.scheme && r.network === c.accept.network && r.asset === c.accept.asset && r.payTo === c.accept.payTo && String(r.amount) === String(c.accept.amount));
    });
  }

  /** Wire this as the x402 client's `onPaymentRequested`. */
  readonly approve = async (ctx: { toolName: string; paymentRequired: { accepts: unknown[] } }): Promise<boolean> => {
    const accepts = ctx.paymentRequired.accepts as Accept[];
    const d = this.policy.evaluate(ctx.toolName, accepts);
    if (!d.ok) {
      this.refusal = { code: d.code, detail: d.detail }; this.blockedTool = ctx.toolName;
      return false;
    }
    const id = randomUUID();
    this.policy.reserve(id, ctx.toolName, d.amount);
    this.current = { id, tool: ctx.toolName, accept: d.accept, amount: d.amount };
    return true;
  };

  async call(tool: string, args: Record<string, unknown>): Promise<GuardResult> {
    return this.lock.run(async () => {
      this.current = null; this.refusal = null; this.signed = false;
      try {
        const res = await this.mcp.callTool(tool, args) as { content: unknown[]; isError?: boolean; paymentMade?: boolean; paymentResponse?: { success: boolean; transaction?: string; errorReason?: string } };
        const c = this.current as Current | null;
        if (!c) return { kind: "ok", content: res.content, isError: res.isError };
        const pr = res.paymentResponse;
        if (res.paymentMade && pr?.success && pr.transaction) {
          this.policy.settle(c.id);
          this.ledger.add({ id: c.id, tool, status: "settled", amount: c.amount.toString(), payTo: shortAddress(c.accept.payTo), tx: pr.transaction });
          return { kind: "ok", content: res.content, isError: res.isError, paid: { amount: c.amount, tx: pr.transaction, settled: true } };
        }
        if (pr && pr.success === false && !(c.accept.scheme === "vault" && pr.errorReason === "vault_unconfirmed")) {
          // The server reported that settlement failed. No transaction was recorded, so nothing was charged.
          this.policy.holdThenRelease(c.id, HOLD_SECONDS);
          this.ledger.add({ id: c.id, tool, status: "failed", amount: "0", payTo: shortAddress(c.accept.payTo), code: pr.errorReason ?? "settle_failed" });
          const refused = programRefusal(c.accept, pr.errorReason);
          return { kind: "ok", content: refused ? this.describeProgramRefusal(refused) : res.content, isError: true, paid: { amount: 0n, settled: false } };
        }
        if (!res.paymentMade) {
          this.policy.release(c.id);
          this.ledger.add({ id: c.id, tool, status: "failed", amount: "0", code: "not_paid" });
          return { kind: "ok", content: res.content, isError: res.isError };
        }
        if (res.isError) {
          // The tool failed on the seller's side, and a seller only settles after a successful run. Held briefly, then released.
          this.policy.holdThenRelease(c.id, HOLD_SECONDS);
          const refused = programRefusal(c.accept, res.content);
          this.ledger.add({ id: c.id, tool, status: "failed", amount: "0", payTo: shortAddress(c.accept.payTo), code: refused ? `vault_program_refused:${refused}` : "tool_error_not_charged" });
          return { kind: "ok", content: refused ? this.describeProgramRefusal(refused) : res.content, isError: true, paid: { amount: 0n, settled: false } };
        }
        // Paid, a normal result, but no settlement answer: unknown. It keeps counting against the budget.
        this.policy.markUnresolved(c.id);
        this.ledger.add({ id: c.id, tool, status: "unresolved", amount: c.amount.toString(), payTo: shortAddress(c.accept.payTo), code: "no_settlement_response" });
        return { kind: "ok", content: res.content, isError: res.isError, paid: { amount: c.amount, settled: false } };
      } catch (e) {
        const c = this.current as Current | null;
        const msg = e instanceof Error ? e.message : String(e);
        const refusal = this.refusal as { code: RefusalCode; detail: string } | null;
        if (refusal) {
          const r = refusal;
          this.ledger.add({ id: randomUUID(), tool: this.blockedTool || tool, status: "blocked", amount: "0", code: r.code, detail: r.detail });
          return { kind: "refused", code: r.code, detail: r.detail };
        }
        if (c && !this.signed) {
          // Failed before anything was signed (for example the client refused the requirement). Nothing was sent.
          this.policy.release(c.id);
          this.ledger.add({ id: c.id, tool, status: "failed", amount: "0", code: "not_signed", detail: msg.slice(0, 200) });
        } else if (c) {
          // The signed payment may have left the process. Unknown outcome: keep it counted.
          this.policy.markUnresolved(c.id);
          this.ledger.add({ id: c.id, tool, status: "unresolved", amount: c.amount.toString(), payTo: shortAddress(c.accept.payTo), code: "call_failed", detail: msg.slice(0, 200) });
        }
        return { kind: "error", message: msg };
      } finally { this.current = null; }
    });
  }

  describeRefusal(r: { code: RefusalCode; detail: string }): string {
    const s = this.policy.snapshot();
    // With the vault scheme (devnet, a test token) two layers can say no, so each refusal names its own.
    const vault = this.policy.scheme === "vault";
    return `Payment refused${vault ? " by the proxy" : ""} (${r.code}): ${r.detail}. Remaining budget ${formatUsd(s.remaining)} ${vault ? "test tokens" : "USDC"}.`;
  }

  private describeProgramRefusal(name: string) {
    return [{ type: "text", text: `Payment refused by the vault program (${name}): the chain did not accept the transaction, so nothing was charged.` }];
  }
}
