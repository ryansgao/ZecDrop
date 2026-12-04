#!/usr/bin/env bash
# Build pkg/ (ES module for browsers: `import init, {newCard, parseLink, cardAddress} from "./pkg/zcard.js"`).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$here/pkg"
"$here/scripts/dock.sh" wasm-pack build --release --target web --out-dir pkg --out-name zcard \
  -- --no-default-features --features wasm
# wasm-pack writes pkg/.gitignore = "*"; pkg/ is meant to be committed (no Rust on the hosts
# that serve the pages), so drop it.
rm -f "$here/pkg/.gitignore"
