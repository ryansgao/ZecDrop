#!/usr/bin/env bash
# Run a command in the Rust builder container (the image packages/card/docker/Dockerfile builds),
# with this package mounted read-write and packages/card read-only (a path dependency).
# Cargo target, registry and git caches live in docker volumes, so nothing outside this
# package is written. Optional: DOCK_NETWORK=<docker network> to reach a node from tests.
# Usage: scripts/dock.sh cargo test
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
image=zcard-card-builder:3
if ! docker image inspect "$image" >/dev/null 2>&1; then
  # See packages/card/docker/Dockerfile for the optional ZCARD_EXTRA_CA_DIR.
  docker build --build-context hostca="${ZCARD_EXTRA_CA_DIR:-$repo/packages/card/docker/no-extra-ca}" -t "$image" "$repo/packages/card/docker"
fi
net=()
[ -n "${DOCK_NETWORK:-}" ] && net=(--network "$DOCK_NETWORK")
exec docker run --rm -i "${net[@]}" \
  -v "$repo/packages/card":/repo/packages/card:ro \
  -v "$here":/repo/packages/engine \
  -v zcard-engine-target:/target \
  -v zcard-engine-cargo-registry:/usr/local/cargo/registry \
  -v zcard-engine-cargo-git:/usr/local/cargo/git \
  -e CARGO_TARGET_DIR=/target \
  -w /repo/packages/engine "$image" "$@"
