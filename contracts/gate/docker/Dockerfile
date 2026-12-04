# Build and deploy environment for contracts/gate: Rust + wasm32 target + cargo-near + near-cli-rs.
# The host needs only Docker; everything runs in here (scripts/dock.sh).
#
# If your network inspects TLS, put its CA (*.pem) in a directory and set ZCARD_EXTRA_CA_DIR to it;
# scripts/dock.sh passes it as the `hostca` build context. Otherwise an empty directory is used.
#   docker build --build-context hostca=docker/no-extra-ca -t zcard-gate-builder:1 docker/
FROM rust:1.100.1-bookworm
COPY --from=hostca . /tmp/hostca/
RUN for f in /tmp/hostca/*.pem; do [ -e "$f" ] && cp "$f" "/usr/local/share/ca-certificates/$(basename "$f" .pem).crt"; done; \
    update-ca-certificates; rm -rf /tmp/hostca
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
RUN apt-get update && apt-get install -y --no-install-recommends libudev1 jq python3 && rm -rf /var/lib/apt/lists/*
RUN rustup target add wasm32-unknown-unknown && rustup component add rust-src
# Prebuilt release binaries, checked against the sha256 published with each release.
ARG CARGO_NEAR=0.23.0
ARG CARGO_NEAR_SHA=94008b827a457750257eced4b571c33736062cc3bd1ffda3e7af70e2bc9a4073
ARG NEAR_CLI=0.31.1
ARG NEAR_CLI_SHA=8b92f4f79f324a882ad79b58d61b91dccc676dd653dc72a1f23693aa5db99e21
RUN set -eux; mkdir /tmp/dl; cd /tmp/dl; \
    curl -sSLo cn.tgz "https://github.com/near/cargo-near/releases/download/cargo-near-v${CARGO_NEAR}/cargo-near-x86_64-unknown-linux-gnu.tar.gz"; \
    echo "${CARGO_NEAR_SHA}  cn.tgz" | sha256sum -c -; \
    tar -xzf cn.tgz; find . -type f -name cargo-near -exec install -m 0755 {} /usr/local/bin/cargo-near \; ; \
    curl -sSLo nc.tgz "https://github.com/near/near-cli-rs/releases/download/v${NEAR_CLI}/near-cli-rs-x86_64-unknown-linux-gnu.tar.gz"; \
    echo "${NEAR_CLI_SHA}  nc.tgz" | sha256sum -c -; \
    tar -xzf nc.tgz; find . -type f -name near -exec install -m 0755 {} /usr/local/bin/near \; ; \
    cd /; rm -rf /tmp/dl; cargo-near near --version; near --version
# Writable cargo home for a non-root user (scripts/dock.sh runs as the host uid).
RUN chmod -R a+rwX /usr/local/cargo /usr/local/rustup && mkdir -p /home/builder && chmod 0777 /home/builder
WORKDIR /work
