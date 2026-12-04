#!/usr/bin/env bash
# One real end-to-end claim on NEAR testnet:
#   seal a random card secret to a test X id (packages/seal, live testnet MPK) -> attest it with the test attestor
#   key -> call the deployed gate's `claim` from a second account -> unmask d = C - a·Y -> pairing check -> open.
#
# Usage: GATE=<gate>.testnet CLAIMER=<caller>.testnet scripts/e2e-testnet.sh
# Needs: the gate deployed with the test attestor key (testnet-keys/attestor.json), CLAIMER's key in
# .near-credentials (both gitignored), Node 24 and `npm install` in packages/seal.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
seal="$here/../../packages/seal"
: "${GATE:?set GATE}" "${CLAIMER:?set CLAIMER}"
DOMAIN="${DOMAIN:-2}"
mkdir -p "$here/testnet-keys/runs"
state="$here/testnet-keys/runs/$(date -u +%Y%m%dT%H%M%SZ).json"

args="$(cd "$seal" && node scripts/near-testnet-e2e.ts prepare --gate "$GATE" --domain "$DOMAIN" \
  --keys "$here/testnet-keys" --state "$state")"
echo "claim args: $args"

out="$("$here/scripts/dock.sh" near contract call-function as-transaction "$GATE" claim json-args "$args" \
  prepaid-gas '300 Tgas' attached-deposit '0 NEAR' sign-as "$CLAIMER" network-config testnet \
  sign-with-legacy-keychain send 2>&1)" || true
printf '%s\n' "$out" | sed 's/\x1b\[[0-9;]*m//g' > "$state.cli.log"
tx="$(grep -oE 'Transaction ID: [1-9A-HJ-NP-Za-km-z]+' "$state.cli.log" | head -1 | awk '{print $3}')"
if [ -z "$tx" ]; then
  echo "no transaction id; near CLI output:" >&2
  cat "$state.cli.log" >&2
  exit 1
fi
echo "claim tx: $tx"
cd "$seal" && node scripts/near-testnet-e2e.ts finish --state "$state" --tx "$tx" --sender "$CLAIMER"
