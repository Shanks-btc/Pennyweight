/**
 * Client side of the two on-chain programs: addresses, instructions, account decoding and error names.
 * The layouts mirror programs/registry/src/lib.rs and programs/vault/src/lib.rs.
 */
import { createHash } from "node:crypto";
import {
  AccountRole,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";

/** The devnet deployments. */
export const REGISTRY_PROGRAM_ID = address("5fhJy9rreM36XM7jeob5AWkXNF3NbjNmPgYa2egNUvQ7");
export const VAULT_PROGRAM_ID = address("9HEp9CJQXLKxKa78QsJMSLz59bAWxKYAe8sdvK4XBS5Z");

export const TOKEN_PROGRAM_ID = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");

export const TOOL_ACCOUNT_LEN = 138;
export const BUDGET_ACCOUNT_LEN = 411;

export const REGISTRY_ERRORS = ["InvalidInstruction", "InvalidAccount", "Unauthorized", "InvalidPrice", "AlreadyRegistered"] as const;
export const VAULT_ERRORS = [
  "InvalidInstruction", "InvalidAccount", "Unauthorized", "InvalidCaps", "InvalidExpiry", "InvalidSellerList",
  "InvalidAgent", "Killed", "BudgetExpired", "UnknownTool", "MintMismatch", "PayeeNotAllowed", "InvalidAmount",
  "OverPerCallCap", "OverTotalCap", "InsufficientVault",
] as const;

/** Name of a custom program error: 6000+ is the vault, 6100+ the registry. */
export function errorName(code: number): string | undefined {
  if (code >= 6100) return REGISTRY_ERRORS[code - 6100];
  return VAULT_ERRORS[code - 6000];
}

/** Reads the error out of a simulation or confirmation result, e.g. {InstructionError:[2,{Custom:6014}]}. */
export function describeChainError(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  const ie = (err as { InstructionError?: [unknown, unknown] }).InstructionError;
  if (!ie) return Object.keys(err as object)[0] ?? "unknown_error";
  const detail = ie[1] as string | { Custom?: number | bigint };
  if (typeof detail === "string") return detail;
  if (detail?.Custom === undefined) return Object.keys(detail ?? {})[0] ?? "unknown_error";
  const code = Number(detail.Custom);
  return errorName(code) ?? `Custom(${code})`;
}

const addr = getAddressEncoder();

/** A tool's 16-byte id on chain: the first half of sha256 of its name. */
export function toolIdFor(name: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(name).digest().subarray(0, 16));
}

export function u64le(n: bigint | number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}

function i64le(n: bigint | number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(n), true);
  return b;
}

function concat(...parts: (Uint8Array | number[] | ReturnType<typeof addr.encode>)[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p as Uint8Array, at);
    at += p.length;
  }
  return out;
}

export async function toolPda(seller: Address, toolId: Uint8Array, programAddress: Address = REGISTRY_PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress, seeds: ["tool", addr.encode(seller), toolId] });
  return pda;
}

export async function budgetPda(owner: Address, id: bigint, programAddress: Address = VAULT_PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress, seeds: ["budget", addr.encode(owner), u64le(id)] });
  return pda;
}

/** The associated token account of `owner` for `mint` (classic token program). */
export async function ataOf(owner: Address, mint: Address): Promise<Address> {
  const [pda] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ID });
  return pda;
}

// ---- instructions ----

const writable = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });
const readonly = (a: Address) => ({ address: a, role: AccountRole.READONLY });
const signer = (s: TransactionSigner, role = AccountRole.READONLY_SIGNER) => ({ address: s.address, role, signer: s });
const payer = (s: TransactionSigner) => signer(s, AccountRole.WRITABLE_SIGNER);

export async function registerToolIx(a: {
  seller: TransactionSigner;
  toolId: Uint8Array;
  payee: Address;
  mint: Address;
  price: bigint;
  programAddress?: Address;
}): Promise<Instruction> {
  const programAddress = a.programAddress ?? REGISTRY_PROGRAM_ID;
  const tool = await toolPda(a.seller.address, a.toolId, programAddress);
  return {
    programAddress,
    accounts: [payer(a.seller), writable(tool), readonly(a.mint), readonly(SYSTEM_PROGRAM_ID)],
    data: concat([0], a.toolId, addr.encode(a.payee), u64le(a.price)),
  };
}

export function updatePriceIx(a: { seller: TransactionSigner; tool: Address; price: bigint; programAddress?: Address }): Instruction {
  return {
    programAddress: a.programAddress ?? REGISTRY_PROGRAM_ID,
    accounts: [signer(a.seller), writable(a.tool)],
    data: concat([1], u64le(a.price)),
  };
}

export function setActiveIx(a: { seller: TransactionSigner; tool: Address; active: boolean; programAddress?: Address }): Instruction {
  return {
    programAddress: a.programAddress ?? REGISTRY_PROGRAM_ID,
    accounts: [signer(a.seller), writable(a.tool)],
    data: new Uint8Array([2, a.active ? 1 : 0]),
  };
}

export async function createBudgetIx(a: {
  owner: TransactionSigner;
  id: bigint;
  agent: Address;
  mint: Address;
  totalCap: bigint;
  perCallCap: bigint;
  /** Unix seconds. */
  expiresAt: bigint;
  sellers: Address[];
  programAddress?: Address;
}): Promise<Instruction> {
  const programAddress = a.programAddress ?? VAULT_PROGRAM_ID;
  const budget = await budgetPda(a.owner.address, a.id, programAddress);
  return {
    programAddress,
    accounts: [
      payer(a.owner),
      writable(budget),
      readonly(a.mint),
      writable(await ataOf(budget, a.mint)),
      readonly(TOKEN_PROGRAM_ID),
      readonly(ATA_PROGRAM_ID),
      readonly(SYSTEM_PROGRAM_ID),
    ],
    data: concat(
      [0], u64le(a.id), addr.encode(a.agent), u64le(a.totalCap), u64le(a.perCallCap), i64le(a.expiresAt),
      [a.sellers.length], ...a.sellers.map((s) => addr.encode(s)),
    ),
  };
}

export async function depositIx(a: {
  owner: TransactionSigner;
  budget: Address;
  mint: Address;
  amount: bigint;
  programAddress?: Address;
}): Promise<Instruction> {
  return {
    programAddress: a.programAddress ?? VAULT_PROGRAM_ID,
    accounts: [
      signer(a.owner),
      readonly(a.budget),
      readonly(a.mint),
      writable(await ataOf(a.owner.address, a.mint)),
      writable(await ataOf(a.budget, a.mint)),
      readonly(TOKEN_PROGRAM_ID),
    ],
    data: concat([1], u64le(a.amount)),
  };
}

export async function payIx(a: {
  agent: TransactionSigner;
  budget: Address;
  mint: Address;
  tool: Address;
  payeeToken: Address;
  amount: bigint;
  programAddress?: Address;
}): Promise<Instruction> {
  return {
    programAddress: a.programAddress ?? VAULT_PROGRAM_ID,
    accounts: [
      signer(a.agent),
      writable(a.budget),
      readonly(a.mint),
      writable(await ataOf(a.budget, a.mint)),
      readonly(a.tool),
      writable(a.payeeToken),
      readonly(TOKEN_PROGRAM_ID),
    ],
    data: concat([2], u64le(a.amount)),
  };
}

export function killIx(a: { signer: TransactionSigner; budget: Address; programAddress?: Address }): Instruction {
  return {
    programAddress: a.programAddress ?? VAULT_PROGRAM_ID,
    accounts: [signer(a.signer), writable(a.budget)],
    data: new Uint8Array([3]),
  };
}

export function resumeIx(a: { owner: TransactionSigner; budget: Address; programAddress?: Address }): Instruction {
  return {
    programAddress: a.programAddress ?? VAULT_PROGRAM_ID,
    accounts: [signer(a.owner), writable(a.budget)],
    data: new Uint8Array([4]),
  };
}

export async function withdrawAndCloseIx(a: {
  owner: TransactionSigner;
  budget: Address;
  mint: Address;
  programAddress?: Address;
}): Promise<Instruction> {
  return {
    programAddress: a.programAddress ?? VAULT_PROGRAM_ID,
    accounts: [
      payer(a.owner),
      writable(a.budget),
      readonly(a.mint),
      writable(await ataOf(a.budget, a.mint)),
      writable(await ataOf(a.owner.address, a.mint)),
      readonly(TOKEN_PROGRAM_ID),
    ],
    data: new Uint8Array([5]),
  };
}

// ---- accounts ----

const decodeAddress = (d: Uint8Array, at: number): Address => getAddressDecoder().decode(d.subarray(at, at + 32));
const view = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const tagOf = (d: Uint8Array) => new TextDecoder().decode(d.subarray(0, 8));

export interface ToolAccount {
  seller: Address;
  payee: Address;
  mint: Address;
  pricePerCall: bigint;
  active: boolean;
  updatedAt: bigint;
}

export function decodeTool(d: Uint8Array): ToolAccount {
  if (d.length !== TOOL_ACCOUNT_LEN || tagOf(d) !== "PWTOOL01") throw new Error("not a Tool account");
  return {
    seller: decodeAddress(d, 8),
    payee: decodeAddress(d, 56),
    mint: decodeAddress(d, 88),
    pricePerCall: view(d).getBigUint64(120, true),
    active: d[128] === 1,
    updatedAt: view(d).getBigInt64(129, true),
  };
}

export interface BudgetAccount {
  owner: Address;
  id: bigint;
  agent: Address;
  mint: Address;
  totalCap: bigint;
  perCallCap: bigint;
  spent: bigint;
  callCount: bigint;
  expiresAt: bigint;
  killed: boolean;
  allowedSellers: Address[];
}

export function decodeBudget(d: Uint8Array): BudgetAccount {
  if (d.length !== BUDGET_ACCOUNT_LEN || tagOf(d) !== "PWBUDGT1") throw new Error("not a Budget account");
  const v = view(d);
  return {
    owner: decodeAddress(d, 8),
    id: v.getBigUint64(40, true),
    agent: decodeAddress(d, 48),
    mint: decodeAddress(d, 80),
    totalCap: v.getBigUint64(112, true),
    perCallCap: v.getBigUint64(120, true),
    spent: v.getBigUint64(128, true),
    callCount: v.getBigUint64(136, true),
    expiresAt: v.getBigInt64(144, true),
    killed: d[152] !== 0,
    allowedSellers: Array.from({ length: Math.min(d[153], 8) }, (_, i) => decodeAddress(d, 154 + 32 * i)),
  };
}
