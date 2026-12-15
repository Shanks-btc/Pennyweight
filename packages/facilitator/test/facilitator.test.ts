import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSigner } from "@solana/kit";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { afterEach, describe, expect, it } from "vitest";
import { SOLANA_DEVNET, SOLANA_MAINNET, USDC_MAINNET_MINT } from "@pennyweight/core";
import { buildFacilitator } from "../src/build";
import { createFacilitatorService, createHttpServer, type Caps, type ServiceOptions } from "../src/service";

const PAY_TO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const OTHER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SIGNATURE = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

const caps: Caps = { network: SOLANA_MAINNET, maxAmount: 10_000n, allowPayTo: [PAY_TO], allowAssets: [USDC_MAINNET_MINT], maxSettlesPerMinute: 30 };

const requirements = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: "exact", network: SOLANA_MAINNET, asset: USDC_MAINNET_MINT, amount: "1000", payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {}, ...over,
});
const payload = (r: PaymentRequirements, x402Version = 2): PaymentPayload => ({ x402Version, accepted: r, payload: { transaction: "AAAA" } });

function spy() {
  const calls: string[] = [];
  const inner: FacilitatorClient = {
    async verify() { calls.push("verify"); return { isValid: true }; },
    async settle(_p, r) { calls.push("settle"); return { success: true, transaction: SIGNATURE, network: r.network }; },
    async getSupported() { return { kinds: [], extensions: [], signers: {} }; },
  };
  return { inner, calls };
}

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function start(o: Partial<ServiceOptions> & { inner: FacilitatorClient }) {
  const lines: string[] = [];
  const url = await listen(createHttpServer(createFacilitatorService({ caps, log: (l) => lines.push(l), ...o })));
  const post = async (path: string, r: PaymentRequirements, version = 2) => {
    const res = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 2, paymentPayload: payload(r, version), paymentRequirements: r }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { url, post, lines };
}

describe("hard caps", () => {
  const outside: Array<[string, Partial<PaymentRequirements>, string]> = [
    ["an amount over the maximum", { amount: "10001" }, "amount_over_max"],
    ["a zero amount", { amount: "0" }, "invalid_amount"],
    ["a fractional amount", { amount: "1.5" }, "invalid_amount"],
    ["a payee that is not allowed", { payTo: OTHER }, "payee_not_allowed"],
    ["another asset", { asset: OTHER }, "asset_not_allowed"],
    ["another network", { network: SOLANA_DEVNET }, "network_not_allowed"],
    ["split legs", { extra: { splits: [{ payTo: OTHER, amount: "1" }] } }, "splits_not_allowed"],
  ];

  it.each(outside)("refuses %s without forwarding it", async (_name, over, reason) => {
    const { inner, calls } = spy();
    const { post, lines } = await start({ inner });
    expect(await post("/verify", requirements(over))).toMatchObject({ status: 200, body: { isValid: false, invalidReason: reason } });
    expect(await post("/settle", requirements(over))).toMatchObject({ status: 200, body: { success: false, errorReason: reason, transaction: "" } });
    expect(calls).toEqual([]);
    expect(lines).toEqual([`facilitator op=verify ok=false reason=${reason} tx=-`, `facilitator op=settle ok=false reason=${reason} tx=-`]);
  });

  it("refuses x402 version 1", async () => {
    const { inner, calls } = spy();
    const { post } = await start({ inner });
    expect((await post("/settle", requirements(), 1)).body).toMatchObject({ errorReason: "unsupported_x402_version" });
    expect(calls).toEqual([]);
  });

  it("passes a request inside the caps on, and logs a short signature only", async () => {
    const { inner, calls } = spy();
    const { post, lines } = await start({ inner });
    expect((await post("/verify", requirements({ amount: "10000" }))).body).toEqual({ isValid: true });
    expect((await post("/settle", requirements())).body).toMatchObject({ success: true, transaction: SIGNATURE });
    expect(calls).toEqual(["verify", "settle"]);
    expect(lines[1]).toBe("facilitator op=settle ok=true reason=- tx=5VER...kQUW");
  });

  it("limits settlements per minute", async () => {
    const { inner, calls } = spy();
    let clock = 1_000_000;
    const { post } = await start({ inner, caps: { ...caps, maxSettlesPerMinute: 2 }, now: () => clock });
    await post("/settle", requirements());
    await post("/settle", requirements());
    expect((await post("/settle", requirements())).body).toMatchObject({ success: false, errorReason: "too_many_settlements" });
    expect(calls).toHaveLength(2);
    clock += 61_000;
    expect((await post("/settle", requirements())).body).toMatchObject({ success: true });
  });

  it("gives clear errors for other requests", async () => {
    const { inner, calls } = spy();
    const { url } = await start({ inner });
    const bad = await fetch(`${url}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect([bad.status, await bad.json()]).toEqual([400, { error: "invalid_json_body" }]);
    expect((await fetch(`${url}/settle`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await fetch(`${url}/anything`)).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("the real facilitator behind it", () => {
  it("never touches the RPC for a refused request, and describes what it supports", async () => {
    const rpcCalls: string[] = [];
    const rpcUrl = await listen(createServer((req, res) => { rpcCalls.push(req.url ?? ""); res.writeHead(500); res.end(); }));
    const feePayer = await generateKeyPairSigner();
    const inner = buildFacilitator({ feePayer, rpcUrl, network: SOLANA_MAINNET });
    const { url, post } = await start({ inner });

    expect((await post("/settle", requirements({ amount: "999999" }))).body).toMatchObject({ errorReason: "amount_over_max" });
    expect((await post("/verify", requirements({ payTo: OTHER }))).body).toMatchObject({ invalidReason: "payee_not_allowed" });
    expect(rpcCalls).toEqual([]);

    // The shape the x402 HTTP client reads.
    const client = new HTTPFacilitatorClient({ url });
    const supported = await client.getSupported();
    expect(supported.kinds).toEqual([expect.objectContaining({ x402Version: 2, scheme: "exact", network: SOLANA_MAINNET, extra: expect.objectContaining({ feePayer: feePayer.address }) })]);
    const r = requirements({ amount: "999999" });
    expect(await client.settle(payload(r), r)).toMatchObject({ success: false, errorReason: "amount_over_max" });
  });

  it("serves the vault scheme on devnet only", async () => {
    const feePayer = await generateKeyPairSigner();
    const vaultProgram = (await generateKeyPairSigner()).address;
    expect(() => buildFacilitator({ feePayer, rpcUrl: "http://127.0.0.1:1", network: SOLANA_MAINNET, vaultProgram })).toThrow(/devnet only/);
    const inner = buildFacilitator({ feePayer, rpcUrl: "http://127.0.0.1:1", network: SOLANA_DEVNET, vaultProgram });
    const { url } = await start({ inner, caps: { ...caps, network: SOLANA_DEVNET } });
    const supported = (await (await fetch(`${url}/supported`)).json()) as { kinds: Array<{ scheme: string; network: string }> };
    expect(supported.kinds.map((k) => k.scheme).sort()).toEqual(["exact", "vault"]);
    expect(supported.kinds.every((k) => k.network === SOLANA_DEVNET)).toBe(true);
  });
});

describe("the command line", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "packages/facilitator/src/cli.ts", ...args], { cwd: root, encoding: "utf8" });

  it("prints usage for --help", () => {
    const r = run("--help");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Usage: npm run facilitator");
  });

  it("reports a bad flag without a stack trace", () => {
    const r = run("--max", "1");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^error: /);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });
});
