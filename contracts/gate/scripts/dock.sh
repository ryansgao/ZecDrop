#!/usr/bin/env bash
# Run a command inside the gate builder container, with this contract mounted at /work and the cargo
# registry cached in named docker volumes. Usage: scripts/dock.sh cargo test
# NEAR CLI credentials live in ./.near-credentials (gitignored), mounted as the container's ~/.near-credentials.
# Written for rootless Docker (container root = your user). With rootful Docker, files the container creates in
# target/ and .near-credentials/ are owned by root; add `--user "$(id -u):$(id -g)"` below if that matters to you.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
img=zcard-gate-builder:1
if ! docker image inspect "$img" >/dev/null 2>&1; then
  docker build --build-context hostca="${ZCARD_EXTRA_CA_DIR:-$here/docker/no-extra-ca}" -t "$img" "$here/docker"
fi
mkdir -p "$here/.near-credentials"
tty=()
if [ -t 0 ] && [ -t 1 ]; then tty=(-t); fi
exec docker run --rm -i "${tty[@]}" \
  -e HOME=/home/builder \
  -v "$here":/work \
  -v "$here/.near-credentials":/home/builder/.near-credentials \
  -v zcard-gate-cargo-registry:/usr/local/cargo/registry \
  -v zcard-gate-cargo-git:/usr/local/cargo/git \
  -w /work "$img" "$@"
