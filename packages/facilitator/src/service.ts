// A small x402 facilitator over HTTP: GET /supported, POST /verify, POST /settle.
// Hard caps come first. A request outside them is answered with a reason and never reaches the code that signs.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SupportedResponse } from "@x402/core/types";
import { shortAddress } from "@pennyweight/core";

export type Caps = {
  network: string;
  /** Largest single settlement, in the asset's base units. */
  maxAmount: bigint;
  /** Addresses that may be paid. */
  allowPayTo: string[];
  /** Assets that may be moved; empty means any. */
  allowAssets: string[];
  maxSettlesPerMinute: number;
};

export type Decision = { op: "verify" | "settle"; ok: boolean; reason?: string; tx?: string };

export type ServiceOptions = {
  /** What actually verifies and settles (exact, and on devnet vault). */
  inner: FacilitatorClient;
  caps: Caps;
  log?: (line: string) => void;
  now?: () => number;
};

const MAX_BODY = 64 * 1024;

export function logLine(d: Decision): string {
  return `facilitator op=${d.op} ok=${d.ok} reason=${d.reason ?? "-"} tx=${d.tx ? shortAddress(d.tx) : "-"}`;
}

export function createFacilitatorService(o: ServiceOptions) {
  const now = o.now ?? (() => Date.now());
  const log = o.log ?? ((line: string) => console.error(line));
  const settles: number[] = [];

  /** Why this request is outside the caps, or undefined when it is inside them. */
  function outsideCaps(payload: PaymentPayload, r: PaymentRequirements): string | undefined {
    if (payload.x402Version !== 2) return "unsupported_x402_version";
    if (r.network !== o.caps.network) return "network_not_allowed";
    if (typeof r.amount !== "string" || !/^[1-9]\d{0,19}$/.test(r.amount)) return "invalid_amount";
    if (BigInt(r.amount) > o.caps.maxAmount) return "amount_over_max";
    if (!o.caps.allowPayTo.includes(r.payTo)) return "payee_not_allowed";
    if (o.caps.allowAssets.length && !o.caps.allowAssets.includes(r.asset)) return "asset_not_allowed";
    // Split payments would let one request pay addresses that are not on the list.
    const splits = [r.extra?.splits, payload.accepted?.extra?.splits];
    if (splits.some((s) => s !== undefined && !(Array.isArray(s) && s.length === 0))) return "splits_not_allowed";
    return undefined;
  }

  function overRate(): boolean {
    const from = now() - 60_000;
    while (settles.length && settles[0]! <= from) settles.shift();
    if (settles.length >= o.caps.maxSettlesPerMinute) return true;
    settles.push(now());
    return false;
  }

  async function verify(payload: PaymentPayload, requirements: PaymentRequirements) {
    const refused = outsideCaps(payload, requirements);
    const out = refused ? { isValid: false, invalidReason: refused } : await o.inner.verify(payload, requirements);
    log(logLine({ op: "verify", ok: out.isValid, reason: out.invalidReason }));
    return out;
  }

  async function settle(payload: PaymentPayload, requirements: PaymentRequirements) {
    const refused = outsideCaps(payload, requirements) ?? (overRate() ? "too_many_settlements" : undefined);
    const out = refused
      ? { success: false, errorReason: refused, transaction: "", network: requirements.network }
      : await o.inner.settle(payload, requirements);
    log(logLine({ op: "settle", ok: out.success, reason: out.errorReason, tx: out.transaction || undefined }));
    return out;
  }

  /** Only the v2 kinds on the served network. */
  async function supported(): Promise<SupportedResponse> {
    const all = await o.inner.getSupported();
    return { ...all, kinds: all.kinds.filter((k) => k.x402Version === 2 && k.network === o.caps.network) };
  }

  return { verify, settle, supported };
}

export type Service = ReturnType<typeof createFacilitatorService>;

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createHttpServer(service: Service): Server {
  return createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && path === "/supported") return reply(res, 200, await service.supported());
      if (req.method !== "POST" || (path !== "/verify" && path !== "/settle")) return reply(res, 404, { error: "not_found" });
      // A web page cannot send this content type to another origin without a preflight, which is never answered.
      if (!req.headers["content-type"]?.startsWith("application/json")) return reply(res, 415, { error: "content_type_must_be_application_json" });
      let body: { paymentPayload?: PaymentPayload; paymentRequirements?: PaymentRequirements };
      try {
        body = (await readBody(req)) as typeof body;
      } catch {
        return reply(res, 400, { error: "invalid_json_body" });
      }
      const { paymentPayload, paymentRequirements } = body ?? {};
      if (!paymentPayload || typeof paymentPayload !== "object" || !paymentRequirements || typeof paymentRequirements !== "object") {
        return reply(res, 400, { error: "need_paymentPayload_and_paymentRequirements" });
      }
      return reply(res, 200, await service[path === "/verify" ? "verify" : "settle"](paymentPayload, paymentRequirements));
    })().catch(() => {
      // Error texts from the RPC layer can carry the endpoint URL, so none are passed on.
      if (!res.headersSent) reply(res, 500, { error: "facilitator_error" });
      else res.end();
    });
  });
}
