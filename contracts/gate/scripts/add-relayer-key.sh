#!/usr/bin/env bash
# Give a relayer a FUNCTION-CALL access key on the caller account: it may only call the gate's `claim`, and its gas
# spending is capped by the allowance. The relayer keeps the secret half; this adds only the public key.
#
# Usage: scripts/add-relayer-key.sh <ed25519:PUBLIC_KEY> [allowance in NEAR, default 2]
# Env: CLAIMER (default zcard-claim-fd10ef.testnet), GATE (default zcard-gate-fd10ef.testnet), NETWORK (default
# testnet). CLAIMER's full-access key must be in .near-credentials.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
CLAIMER="${CLAIMER:-zcard-claim-fd10ef.testnet}"
GATE="${GATE:-zcard-gate-fd10ef.testnet}"
NETWORK="${NETWORK:-testnet}"
pk="${1:-}"
allowance="${2:-2}"
if ! [[ "$pk" =~ ^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$ ]]; then
  echo "usage: $0 <ed25519:PUBLIC_KEY> [allowance NEAR, default 2]" >&2
  exit 2
fi
if ! [[ "$allowance" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  echo "allowance must be a number of NEAR, e.g. 2 or 0.5" >&2
  exit 2
fi

"$here/scripts/dock.sh" near account add-key "$CLAIMER" grant-function-call-access \
  --allowance "$allowance NEAR" --contract-account-id "$GATE" --function-names claim \
  use-manually-provided-public-key "$pk" network-config "$NETWORK" sign-with-legacy-keychain send
"$here/scripts/dock.sh" near account list-keys "$CLAIMER" network-config "$NETWORK" now
