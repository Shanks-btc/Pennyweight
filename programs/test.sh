#!/usr/bin/env bash
# Build both programs for Solana, then run the tests against the built .so files.
# Needs the Solana CLI (cargo build-sbf) and Rust. On Windows, run it inside WSL.
set -euo pipefail
cd "$(dirname "$0")"
for p in registry vault; do
  cargo build-sbf --manifest-path "$p/Cargo.toml" --sbf-out-dir "$PWD/target/deploy"
done
# build-sbf writes a throwaway keypair next to each .so; the deployed program ids come from programs/keys/ instead.
rm -f target/deploy/*-keypair.json
cargo test --manifest-path tests/Cargo.toml
