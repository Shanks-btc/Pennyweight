// Loads a Solana keypair file (the JSON array of 64 numbers that `solana-keygen` writes). The secret never leaves this
// function: the caller gets a signer object, and errors never include file contents.
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";

export async function loadSigner(file: string): Promise<KeyPairSigner> {
  let bytes: number[];
  try { bytes = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`could not read a keypair from ${file}`); }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((n) => Number.isInteger(n) && n >= 0 && n < 256)) throw new Error(`${file} is not a 64-byte Solana keypair file`);
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
}
