#!/usr/bin/env bash
# Deploy both programs to devnet with the throwaway keys in programs/keys/ and write deployments/devnet.json.
# Build first (bash programs/test.sh). Needs the Solana CLI; on Windows, run it inside WSL.
set -euo pipefail
cd "$(dirname "$0")/.."

URL="${PENNYWEIGHT_DEPLOY_URL:-devnet}"
case "$URL" in
  devnet) CLUSTER=devnet ;;
  http://127.0.0.1:*) CLUSTER=localnet ;;
  *) echo "error: this script deploys to devnet or a local validator only" >&2; exit 1 ;;
esac
OUT="${PENNYWEIGHT_OUT_DIR:-.}"
KEYS=programs/keys
NEED=500000000 # lamports: at devnet's rent both deploys, their temporary buffers and the demo accounts fit in this

DEPLOYER=$(solana-keygen pubkey "$KEYS/deployer.json")
have=$(solana balance "$DEPLOYER" --url "$URL" --lamports | awk '{print $1}')
if [ "$have" -lt "$NEED" ]; then
  echo "The devnet deployer holds $have lamports and needs about $NEED (0.5 SOL)."
  echo "Send devnet SOL to $DEPLOYER (https://faucet.solana.com), then run this again."
  exit 1
fi

entries=""
for p in registry vault; do
  so="programs/target/deploy/pennyweight_$p.so"
  [ -f "$so" ] || { echo "error: $so is missing; run bash programs/test.sh first" >&2; exit 1; }
  # A buffer key of our own: otherwise the CLI makes a temporary one and prints its recovery phrase.
  solana-keygen new --no-bip39-passphrase --silent --force --outfile "$KEYS/$p-buffer.json" >/dev/null
  result=$(solana program deploy "$so" --program-id "$KEYS/$p-program.json" --keypair "$KEYS/deployer.json" \
    --upgrade-authority "$KEYS/deployer.json" --buffer "$KEYS/$p-buffer.json" --url "$URL" --use-rpc --output json)
  id=$(solana-keygen pubkey "$KEYS/$p-program.json")
  signature=$(echo "$result" | grep -o '"signature": *"[^"]*"' | cut -d'"' -f4 || true)
  bytes=$(stat -c %s "$so")
  echo "pennyweight_$p: program $id, $bytes bytes, deploy signature ${signature:-not reported}"
  entries="$entries${entries:+,}
    \"pennyweight_$p\": { \"programId\": \"$id\", \"deploySignature\": \"$signature\", \"soBytes\": $bytes }"
done

mkdir -p "$OUT/deployments"
printf '{\n  "cluster": "%s",\n  "date": "%s",\n  "programs": {%s\n  }\n}\n' \
  "$CLUSTER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$entries" > "$OUT/deployments/$CLUSTER.json"
echo "written: deployments/$CLUSTER.json"
