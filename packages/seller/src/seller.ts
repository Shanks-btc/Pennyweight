// The seller side: an MCP server whose tools cost money per call. Each tool is wrapped with the x402 payment wrapper,
// so the order is always verify -> run the tool -> settle. A tool that throws is never charged. A tool that takes longer
// than the time limit is stopped BEFORE settlement, because a signed Solana payment lives only about twenty seconds
// after verification (measured on mainnet: settlement failed for a tool that ran 50 s).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type { SchemeNetworkServer } from "@x402/core/types";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { createPaymentWrapper } from "@x402/mcp";
import type { ZodRawShape } from "zod";
import { Ledger, SOLANA_MAINNET, shortAddress } from "@pennyweight/core";

export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export type SellerTool = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  /** Dollar price per call, for example "$0.005". */
  price: string;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
  tags?: string[];
};

export type SellerOptions = {
  payTo: string;
  facilitator: FacilitatorClient;
  tools: SellerTool[];
  network?: string;
  serviceName?: string;
  /** A tool that runs longer than this is stopped and not charged. Default 15 000 ms. */
  toolTimeoutMs?: number;
  /** Where earnings rows are written. */
  earnings?: Ledger;
  /** Another payment scheme than "exact" (the devnet "vault" scheme), with the extra fields each tool's requirement carries. */
  scheme?: { server: SchemeNetworkServer; extraFor: (tool: string) => Record<string, unknown> };
};

export type Manifest = {
  service: string; network: string; payTo: string;
  tools: Array<{ name: string; description: string; price: string; tags: string[] }>;
};

export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;

export async function createSeller(opts: SellerOptions) {
  const network = opts.network ?? SOLANA_MAINNET;
  const service = opts.serviceName ?? "Pennyweight seller";
  const timeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const earnings = opts.earnings ?? new Ledger();
  const server: SchemeNetworkServer = opts.scheme?.server ?? new ExactSvmScheme();
  const resource = new x402ResourceServer(opts.facilitator).register(network as `${string}:${string}`, server);
  await resource.initialize();

  const prepared: Array<{ tool: SellerTool; paid: ReturnType<typeof createPaymentWrapper> }> = [];
  for (const tool of opts.tools) {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(tool.name)) throw new Error(`bad tool name: ${tool.name}`);
    const extra = opts.scheme ? { extra: opts.scheme.extraFor(tool.name) } : {};
    const accepts = await resource.buildPaymentRequirements({ scheme: server.scheme, network: network as `${string}:${string}`, payTo: opts.payTo, price: tool.price, ...extra });
    const paid = createPaymentWrapper(resource, {
      accepts,
      resource: { url: `mcp://pennyweight/${tool.name}`, description: tool.description, mimeType: "application/json", serviceName: service, tags: tool.tags ?? [] },
      hooks: {
        onAfterSettlement: ({ toolName, settlement }) => {
          earnings.add({ id: settlement.transaction || `${toolName}-${Date.now()}`, tool: toolName, status: settlement.success ? "settled" : "failed", amount: String(accepts[0]?.amount ?? "0"), payTo: shortAddress(opts.payTo), tx: settlement.transaction || undefined });
        },
      },
    });
    prepared.push({ tool, paid });
  }

  /** A fresh MCP server for one connection. The payment machinery behind it is shared. */
  const newServer = (): McpServer => {
    const server = new McpServer({ name: service, version: "0.1.0" });
    for (const { tool, paid } of prepared) {
      server.tool(tool.name, tool.description, tool.inputSchema, paid(async (args) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        try {
          const result = await Promise.race([
            tool.handler(args as Record<string, unknown>),
            new Promise<never>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error(`tool timed out after ${timeoutMs} ms; not charged`)))),
          ]);
          if (result.isError) throw new Error(result.content[0]?.text ?? "tool returned an error; not charged");
          return result;
        } finally { clearTimeout(timer); }
      }) as never);
    }
    return server;
  };

  const manifest = (): Manifest => ({
    service, network, payTo: opts.payTo,
    tools: opts.tools.map((t) => ({ name: t.name, description: t.description, price: t.price, tags: t.tags ?? [] })),
  });
  return { newServer, manifest, earnings };
}
