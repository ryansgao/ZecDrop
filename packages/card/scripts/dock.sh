#!/usr/bin/env bash
# Run a command inside the card builder container, with this package mounted at /work and the
# cargo registry cached in a named docker volume. Usage: scripts/dock.sh cargo test
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
if ! docker image inspect zcard-card-builder:3 >/dev/null 2>&1; then
  docker build --build-context hostca="${ZCARD_EXTRA_CA_DIR:-$here/docker/no-extra-ca}" -t zcard-card-builder:3 "$here/docker"
fi
exec docker run --rm -i \
  -v "$here":/work \
  -v zcard-card-cargo-registry:/usr/local/cargo/registry \
  -v zcard-card-cargo-git:/usr/local/cargo/git \
  -w /work zcard-card-builder:3 "$@"
