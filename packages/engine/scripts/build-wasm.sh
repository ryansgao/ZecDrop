#!/usr/bin/env bash
# Build pkg/ (ES module, runs in browsers, Web Workers and Node 18+):
#   import init, { scanCard, broadcast, txStatus, prepareProver } from "./pkg/zcard_engine.js"
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$here/pkg"
"$here/scripts/dock.sh" wasm-pack build --release --target web --out-dir pkg --out-name zcard_engine \
  -- --features wasm
# wasm-pack writes pkg/.gitignore = "*"; pkg/ is committed (the hosts that serve the pages have no Rust).
rm -f "$here/pkg/.gitignore"
ls -l "$here/pkg"
