// Runs the whole flow with no network, no wallet and no money: a stub facilitator stands in for the chain.
import { world } from "../packages/buyer/test/helpers";
import { formatUsd } from "@pennyweight/core";
const w = await world({ totalCap: 2500n, perCallCap: 2000n });
const show = (label: string, r: Awaited<ReturnType<typeof w.guard.call>>) =>
  console.log(label.padEnd(26), r.kind === "ok" ? `ok, paid ${formatUsd(r.paid?.amount ?? 0n)} USDC, tx ${r.paid?.tx}` : r.kind === "refused" ? `REFUSED ${r.code}: ${r.detail}` : `error ${r.message}`);
console.log("budget 0.002500 USDC, per call cap 0.002000, price 0.001000\n");
show("call 1", await w.guard.call("echo", { text: "a" }));
show("call 2", await w.guard.call("echo", { text: "b" }));
show("call 3 (would pass cap)", await w.guard.call("echo", { text: "c" }));
w.policy.kill("demo");
show("after the kill switch", await w.guard.call("echo", { text: "d" }));
const s = w.policy.snapshot();
console.log(`\nspent ${formatUsd(s.settled)}, remaining ${formatUsd(s.remaining)}, tool ran ${w.ran()} times, facilitator settled ${w.calls.settle} times`);
console.log("Offline demo: payments here are simulated. Real mainnet results are in docs/LIVE-CHECKS.md.");
