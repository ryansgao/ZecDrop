# deploy/ — the ZecDrop API host (testnet)

Three containers behind one loopback port. The static pages (`web/`, `npm run build`) are served elsewhere at
`PUBLIC_ORIGIN`; that host forwards `/api/*` and `/d/*` (short links, BACKLOG A3/A4) to `127.0.0.1:8820` here (a tunnel publishes the port; `/health` is reached on the tunnel's own hostname), so the pages stay same-origin
(`connect-src 'self'`).

| Service | Image | Serves | State |
|---|---|---|---|
| `front` | `envoyproxy/envoy:v1.40.2` | `127.0.0.1:8820`: `/api/config` (fixed JSON, `config.json`), `/api/lightwalletd/*` (gRPC-web to a public testnet light-wallet server, six methods; the request goes out with only the headers gRPC needs, never the visitor's cookies or address; block streams end after 120 s, at most 200 open), `/api/attestor/*`, `/api/near/*`, `/d/*` (to the attestor, path unchanged; these three get `X-Forwarded-For` = the visitor's address), `/health`; anything else 404 | none |
| `attestor` | `Dockerfile.service`, `SERVICE=attestor` | X sign-in (OAuth 2.0 PKCE) → signed attestation; real mode only. Also the short-link store: `POST /api/attestor/drops`, `GET /d/<id>` (`docs/SHORT-LINKS.md`) | Ed25519 key in the `attestor-data` volume, created on first start; short links in `drops.jsonl` in the same volume (public sealed fields only, bounded: `DROPS_MAX`, `DROPS_TTL_DAYS`); kept cards (BACKLOG D4) in `keeps.jsonl` and their HMAC key in `keeps-key.json`, same volume (no expiry, never rewritten, bounded: `KEEPS_MAX`, `KEEPS_PER_ACCOUNT`); the month's paid X lookup spend in `lookup-spend.json`, same volume. Signs testnet identities only (`ATTESTOR_NETWORKS: t` in `compose.yml`) |
| `relayer` | `Dockerfile.service`, `SERVICE=relayer` | `POST /claim` → `gate.claim` on NEAR testnet (`zcard-gate-fd10ef.testnet`), pays the gas | none; reads its NEAR key from `secrets/relayer-key.json` |

All three run read-only, with no capabilities, as a non-root user. They share the `api` network (`172.30.82.0/24`):
Envoy has the fixed address `172.30.82.10`, and the services read `X-Forwarded-For` only from that peer
(`TRUSTED_PROXY`). If that subnet collides with one on the server, change the subnet and all four addresses in
`compose.yml` together.

## Files on the server (never committed; `deploy/.gitignore`)

`deploy/.env`:

| Variable | Required | Meaning |
|---|---|---|
| `PUBLIC_ORIGIN` | yes | where the pages are served, e.g. `https://zecdrop.ships.sh`. The X app's callback must be `${PUBLIC_ORIGIN}/api/attestor/oauth/callback` |
| `X_CLIENT_ID` | for sign-in | the X app's OAuth 2.0 client id. Empty: the stack runs, but `/api/attestor/oauth/*` answers 501, so no sealed card can be opened |
| `X_CLIENT_SECRET` | no | only for a confidential X client |
| `X_BEARER_TOKEN` | no | enables `/api/attestor/lookup?handle=` (app-only token) |
| `RELAYER_ACCOUNT_ID` | yes | the NEAR account that signs claims and pays gas, e.g. `zcard-claim-fd10ef.testnet` |
| `DROPS_MAX` | no | short links kept at most, default 20000 (~16 MB) |
| `DROPS_TTL_DAYS` | no | days a short link lives, default 365 (the long link works after) |
| `KEEPS_MAX` | no | kept cards held at most, default 50000 (~20 MB; `docs/KEEP.md`) |
| `KEEPS_PER_ACCOUNT` | no | kept cards one X account can hold, default 200 |
| `RELAYER_DAILY_CAP` | no | claims per 24 h, default 300 |
| `NEAR_RPC_URL` | no | comma list, default FastNEAR then dRPC (testnet) |

`deploy/secrets/relayer-key.json`: the relayer's **function-call** key (the relayer refuses a full-access key).

## First deploy

Run from the repo root.

1. **Relayer key.** `node services/relayer/scripts/new-key.mjs deploy/secrets/relayer-key.json` prints the public key.
   Then, from a machine that holds the relayer account's full-access key,
   `CLAIMER=<RELAYER_ACCOUNT_ID> contracts/gate/scripts/add-relayer-key.sh <public key> [allowance NEAR]` adds it as a
   key that can only call the gate's `claim`. Make the file readable by the container's `node` user (uid 1000) and no
   one else; this form works with rootful and rootless Docker alike:
   `docker run --rm -v "$PWD/deploy/secrets:/s" node:24-slim sh -c 'chown 1000:1000 /s/relayer-key.json && chmod 600 /s/relayer-key.json'`
2. **`.env`** as above.
3. **Start.** `docker compose -f deploy/compose.yml -p zecdrop up -d --build`
4. **Tell the gate the attestor's key.** The live gate still holds the *test* attestor key, so until this step every
   real claim is refused with `401 bad_attestation`. Read the deployed key:
   `curl -s http://127.0.0.1:8820/api/attestor/pubkey` (`{ "pubkey": "<64 hex>" }`). Then, from the machine that
   holds the gate account's credentials (`contracts/gate/.near-credentials`), run
   `contracts/gate/scripts/set-attestor-key.sh <pubkey>`. The relayer picks the new key up within 5 minutes, or at the
   first claim whose signature check fails. The gate account, and so every sealed card, stays the same.
   Keep the `attestor-data` volume: a new attestor key means running this step again. The volume also holds
   `keeps.jsonl` and `keeps-key.json` (BACKLOG D4): recipients' kept cards are found only through them, so the volume
   must be backed up and never recreated empty. A backup is as sensitive as the attestor key itself: with that key
   anyone can attest any X id and open every kept card listed beside it (`docs/KEEP.md`), so keep backups encrypted
   and restore the key files with the stores (the attestor refuses to start on `keeps.jsonl` without `keeps-key.json`).
5. **Check.** `curl -s http://127.0.0.1:8820/health`, `.../api/attestor/health` (`"mode":"real"`),
   `.../api/near/health` and `.../api/near/config` (the gate, `v1.signer-prod.testnet`, domain 2, and the attestor key
   from step 4).

## Updating

`docker compose -f deploy/compose.yml -p zecdrop up -d --build && docker compose -f deploy/compose.yml -p zecdrop up -d
--force-recreate --no-deps front` rebuilds from the working tree. The second command is needed: `envoy.yaml` is a
mounted file, so a change to it alone does not make Compose recreate the front, and Envoy keeps serving the old routes
(seen 2026-12-11; recreating costs about a second of downtime).
HTTPS only (G2 review): Envoy adds `Strict-Transport-Security: max-age=63072000` to every answer (`/api/*`, `/d/*`), the
attestor's `/d` pages carry it too, and the pages' `_headers` set it for every static path. The pages host must also
answer every plain-http request (all paths, `/api` and `/d` included) with a 301 to the same https URL. Check after a
deploy: `curl -sI http://<site>/claim` and `curl -sI http://<site>/api/config` give 301 with an https `location`, and
`curl -sI https://<site>/claim`, `/api/config` and a stored `/d/<id>` each carry `strict-transport-security`.
The kept-cards page `/k` (BACKLOG D4) is a static page of `web/dist` (its `_redirects` maps it to `kept.html`): it needs no
forward, only the `/api/attestor/*` one it already has. The pages host must forward `/d/*` to this host as it does `/api/*` (since BACKLOG A3/A4); without that, short links
404 at the pages host; the send page checks that its new short link answers before posting it, so it then falls back
to long links (and says so) instead of posting dead ones. After the first deploy with short links, check live that
the visitor's address reaches the attestor through that forward: make one card on `/s` from two different networks
(e.g. home Wi-Fi and a phone on mobile data), then `docker compose -f deploy/compose.yml -p zecdrop logs attestor |
grep drop_put`. The two lines must carry two different `ip_tag` values. If they are the same, the forward reaches the
tunnel with one shared address and every visitor shares one write bucket (and one `/d` read bucket): key the limits on
a header the pages host sets from the visitor's `cf-connecting-ip` instead (`docs/SHORT-LINKS.md`, Growth bound). Limits in the
attestor and relayer are in memory and reset on restart. The light-wallet routes have two buckets per method in
`envoy.yaml`: 600 a minute for the whole site and 120 a minute per visitor (keyed on `cf-connecting-ip`; a request
without it only counts against the 600). Checked on Envoy v1.40.2 with a local copy: two visitors each got their own
bucket, and the site-wide ceiling still held. `GetBlockRange` has its own buckets (600 a minute site-wide, 60 per
visitor; the engine reads at most 5,000 blocks a call, so a month-old card is about 20 calls), its own cluster with at
most 200 open streams (so held streams can never block the tip, tree-state, send and transaction reads), and each
stream ends after 120 s; the engine picks up where a cut stream stopped, so a slow phone on a dense stretch still
finishes (G2 review; `tests/deploy/envoy.test.mjs` runs this config in the same Envoy image against
local stand-ins: no cookie or client address reaches the light-wallet server, the stream limit and the separate
breaker hold, and the attestor and relayer still get `X-Forwarded-For`). A visitor here is an IP, so a room behind one NAT (a demo room, venue
Wi-Fi) shares one 120: a page watching a claim it sent polls about once a block (25 s), roughly 2.4 calls a minute per
method, so about 50 pages watching at once from one IP fill a method's bucket, sooner when scans come in bursts. Those
pages then say the connection is busy and keep polling; nothing is lost. Before an event in one room, raise
`max_tokens` / `tokens_per_fill` of the per-visitor bucket (the 600 site-wide ceiling still holds).

## Checked

2026-12-04: `docker compose config` with a sample `.env`; the attestor (real mode) and the relayer (NEAR backend,
function-call key, live testnet gate) started in containers with the same lock-down settings, answered
`/health` and `/config`, and stopped on SIGTERM in under a second. Same day, the whole stack on the test server behind
https://zecdrop.ships.sh: every route answers through the site; a live claim through `/api/near/claim` opened a card
(`docs/NEAR.md`); the gate was then given the deployed attestor's key; in-browser claims through
`/api/lightwalletd/*` ran on public testnet (STATUS.md).
