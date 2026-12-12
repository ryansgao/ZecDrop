#!/usr/bin/env bash
# Run a command in the Rust builder container with the harness mounted read-write and
# packages/card mounted read-only (the harness links it as a path dependency).
# Cargo target and registry live in docker volumes, so nothing is written outside
# tests/regtest. Joins the regtest docker network so the harness can reach `zebra`.
# Usage: tests/regtest/dock.sh cargo build --release
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
image=zcard-card-builder:3   # same image packages/card/scripts/dock.sh builds
if ! docker image inspect "$image" >/dev/null 2>&1; then
  # See packages/card/docker/Dockerfile for the optional ZCARD_EXTRA_CA_DIR.
  docker build --build-context hostca="${ZCARD_EXTRA_CA_DIR:-$repo/packages/card/docker/no-extra-ca}" -t "$image" "$repo/packages/card/docker"
fi
docker network inspect zcard-regtest >/dev/null 2>&1 || docker network create zcard-regtest >/dev/null
exec docker run --rm -i --network zcard-regtest \
  -v "$repo/packages/card":/repo/packages/card:ro \
  -v "$here":/repo/tests/regtest \
  -v zcard-regtest-target:/target \
  -v zcard-regtest-cargo-registry:/usr/local/cargo/registry \
  -v zcard-regtest-cargo-git:/usr/local/cargo/git \
  -v zcard-regtest-data:/data \
  -e CARGO_TARGET_DIR=/target \
  -e ZEBRA_RPC="${ZEBRA_RPC:-http://zebra:18232}" \
  -e ZEBRA_GRPC="${ZEBRA_GRPC:-http://zebra:9067}" \
  -e DATA_DIR=/data \
  -e ZCARD_REGTEST_NU8="${ZCARD_REGTEST_NU8:-}" \
  -w /repo/tests/regtest/harness "$image" "$@"
