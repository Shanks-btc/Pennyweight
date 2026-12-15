// An MCP server that an agent connects to instead of the paid server. It lists the upstream's tools, adds two free
// tools of its own (budget status and kill; resume is on the dashboard), and forwards each call through the payment guard.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { budgetJson } from "@pennyweight/core";
import type { PaymentGuard } from "./guard";

const OWN = [
  { name: "pennyweight_budget", description: "Show the remaining budget, what was spent and whether the kill switch is on.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "pennyweight_kill", description: "Stop all payments immediately.", inputSchema: { type: "object" as const, properties: {} } },
];

export function createProxy(upstream: Client, guard: PaymentGuard): Server {
  const server = new Server({ name: "pennyweight-proxy", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const up = await upstream.listTools();
    return { tools: [...OWN, ...up.tools] };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name } = req.params; const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    if (name === "pennyweight_budget") return { content: [{ type: "text", text: JSON.stringify(budgetJson(guard.policy.snapshot()), null, 2) }] };
    if (name === "pennyweight_kill") { guard.policy.kill("stopped by the agent or owner"); return { content: [{ type: "text", text: "All payments are stopped." }] }; }
    const r = await guard.call(name, args);
    if (r.kind === "ok") return { content: r.content as never, isError: r.isError };
    if (r.kind === "refused") return { content: [{ type: "text", text: guard.describeRefusal(r) }], isError: true };
    return { content: [{ type: "text", text: `Call failed: ${r.message}` }], isError: true };
  });
  return server;
}
