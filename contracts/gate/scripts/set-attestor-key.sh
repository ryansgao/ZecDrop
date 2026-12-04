#!/usr/bin/env bash
# Rotate the gate's attestor key: call `set_attestor_public_key` signed by the gate account's own full-access key
# (the method is #[private]; a locked gate has no key and cannot run this), then print the gate's `config` view.
#
# Usage: scripts/set-attestor-key.sh <64 lowercase hex: the attestor's Ed25519 public key>
# Env: GATE (default zcard-gate-fd10ef.testnet), NETWORK (default testnet). GATE's key must be in .near-credentials.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
GATE="${GATE:-zcard-gate-fd10ef.testnet}"
NETWORK="${NETWORK:-testnet}"
key="${1:-}"
if ! [[ "$key" =~ ^[0-9a-f]{64}$ ]]; then
  echo "usage: $0 <attestor public key: 32 bytes, 64 lowercase hex>" >&2
  exit 2
fi

"$here/scripts/dock.sh" near contract call-function as-transaction "$GATE" set_attestor_public_key \
  json-args "{\"attestor_public_key\":\"$key\"}" prepaid-gas '30 Tgas' attached-deposit '0 NEAR' \
  sign-as "$GATE" network-config "$NETWORK" sign-with-legacy-keychain send
"$here/scripts/dock.sh" near contract call-function as-read-only "$GATE" config json-args '{}' \
  network-config "$NETWORK" now
