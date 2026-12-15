import { request } from "node:http";
import { it, expect } from "vitest";
import { world } from "./helpers";
import { startDashboard } from "@pennyweight/buyer";
it("dashboard serves state, blocks non-local hosts, kills", async () => {
  const w = await world(); await w.guard.call("echo", { text: "x" });
  const srv = startDashboard(w.guard, 18787);
  await new Promise((r) => setTimeout(r, 100));
  const s = await (await fetch("http://127.0.0.1:18787/api/state")).json() as any;
  expect(s.budget.settled).toBe("0.001000"); expect(s.rows[0].tx).toBe("STUBTX1");
  expect(JSON.stringify(s)).not.toMatch(/secret|keypair/i);
  const badStatus = await new Promise<number>((resolve) => { const r = request({ host: "127.0.0.1", port: 18787, path: "/api/kill", method: "POST", headers: { host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }); r.end(); });
  expect(badStatus).toBe(403); expect(w.policy.snapshot().killed).toBeNull();
  await fetch("http://127.0.0.1:18787/api/kill", { method: "POST" });
  expect(w.policy.snapshot().killed).not.toBeNull();
  const html = await (await fetch("http://127.0.0.1:18787/")).text(); expect(html).toContain("Pennyweight");
  srv.close();
});
