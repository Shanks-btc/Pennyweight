// Two ways to serve a seller: stdio (for a local MCP client) and streamable HTTP (for remote agents).
// The HTTP server also publishes /.well-known/pennyweight.json so a buyer can see each tool, its price and the address
// that must be paid, and then name that address on the buyer's allowlist.
import express from "express";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Manifest } from "./seller";

export async function serveStdio(server: McpServer) { await server.connect(new StdioServerTransport()); }

export function serveHttp(opts: { newServer: () => McpServer; manifest: () => Manifest; port: number; host?: string }) {
  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.post("/mcp", async (req, res) => {
    const server = opts.newServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.get("/.well-known/pennyweight.json", (_req, res) => { res.json(opts.manifest()); });
  app.get("/health", (_req, res) => { res.json({ ok: true }); });
  return app.listen(opts.port, opts.host ?? "127.0.0.1");
}
