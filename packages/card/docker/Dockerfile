# Build environment for packages/card: Rust + wasm32 target + wasm-pack + wasm-bindgen + wasm-opt.
# The host has no Rust toolchain; everything builds in here (scripts/dock.sh).
#
# If your network inspects TLS, put its CA (*.pem) in a directory and set ZCARD_EXTRA_CA_DIR to it;
# the scripts pass it as the `hostca` build context. Otherwise an empty directory is used.
#   docker build --build-context hostca=docker/no-extra-ca -t zcard-card-builder:3 docker/
# wasm-pack's own downloader ignores the system CA store, so the tools it would download are
# installed here and found on PATH instead.
FROM rust:1-bookworm
COPY --from=hostca . /tmp/hostca/
RUN for f in /tmp/hostca/*.pem; do [ -e "$f" ] && cp "$f" "/usr/local/share/ca-certificates/$(basename "$f" .pem).crt"; done; \
    update-ca-certificates; rm -rf /tmp/hostca
# clang + llvm-ar: secp256k1-sys (zcash_keys -> zcash_transparent -> zcash_script -> bip32)
# compiles C for wasm32.
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm && rm -rf /var/lib/apt/lists/*
RUN rustup target add wasm32-unknown-unknown
# wasm-bindgen-cli must equal the wasm-bindgen crate version pinned in Cargo.toml.
RUN cargo install --locked wasm-pack@0.15.1 \
 && cargo install --locked wasm-bindgen-cli@0.2.130 \
 && rm -rf /usr/local/cargo/registry
RUN curl -sSL https://github.com/WebAssembly/binaryen/releases/download/version_130/binaryen-version_130-x86_64-linux.tar.gz \
    | tar -xz -C /opt \
 && ln -s /opt/binaryen-version_130/bin/wasm-opt /usr/local/bin/wasm-opt
WORKDIR /work
