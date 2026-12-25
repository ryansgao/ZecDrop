# deploy/ — running ZecDrop (testnet)

A runbook for a new operator, end to end. The site has two halves on one hostname:

| Half | What | Where it runs today |
|---|---|---|
| Pages | `web/dist` (static files, `npm run build`), plus a small forwarder that sends `/api/*` and `/d/*` to the API host | A Cloudflare Worker with static assets on `https://zecdrop.ships.sh` |
| API host | This folder: three locked containers behind one loopback port, `127.0.0.1:8820` | A test server; a Cloudflare Tunnel publishes the port as `https://zecdrop-api.ships.sh` |

The pages call only their own origin (`connect-src 'self'`), so every API call goes through the forwarder.

| Container | Image | Serves | State |
|---|---|---|---|
| `front` | `envoyproxy/envoy:v1.40.2` | `127.0.0.1:8820`: `/health`, `/api/config` (fixed JSON, `config.json`), `/api/lightwalletd/*` (gRPC-web to a public testnet light-wallet server, six methods; the request goes out with only the headers gRPC needs, never the visitor's cookies or address; block streams end after 120 s, at most 1,000 open; per-visitor buckets count an IPv6 /64 as one visitor), `/api/attestor/*`, `/api/near/*`, `/d/*` (to the attestor, path unchanged; these three get `X-Forwarded-For` = the visitor's address); anything else 404 | none |
| `attestor` | `Dockerfile.service`, `SERVICE=attestor` | X sign-in (OAuth 2.0 PKCE) → signed attestations, sign-in sessions, the short-link store (`docs/SHORT-LINKS.md`) and the kept-card store (`docs/KEEP.md`); real mode only. Signs testnet identities only (`ATTESTOR_NETWORKS: t` in `compose.yml`) | the `attestor-data` volume (below) |
| `relayer` | `Dockerfile.service`, `SERVICE=relayer` | `POST /claim` → `gate.claim` on NEAR testnet (`zcard-gate-fd10ef.testnet`); pays the gas | none; its NEAR key is `secrets/relayer-key.json` |

All three run read-only, with no capabilities, as a non-root user, and restart unless stopped. They share the `api`
network (`172.30.82.0/24`): Envoy has the fixed address `172.30.82.10`, and the services read `X-Forwarded-For` only
from that peer (`TRUSTED_PROXY`). Envoy sets `X-Forwarded-For` to the visitor's `cf-connecting-ip` on the attestor,
relayer and `/d` routes only. If the subnet collides with one on the server, change the subnet and every `172.30.82.x`
in `compose.yml` together: ~~all four addresses~~ six places, the subnet, the three container addresses and both
`TRUSTED_PROXY` values (a stale `TRUSTED_PROXY` makes that service ignore `X-Forwarded-For` and put every visitor in one
rate-limit bucket).

## What you need

- A server with Docker and Compose, and Node 24 with npm (first deploy, step 1, makes the relayer key with
  `services/relayer/scripts/new-key.mjs`, which needs `npm ci` in `services/relayer` for `near-api-js`; the pages build
  and the daily check need Node 24 too). The containers bring their own Node.
- A tunnel (or reverse proxy) that publishes `127.0.0.1:8820` over HTTPS at an
  API hostname. Cloudflare Tunnel is what runs today: it adds `cf-connecting-ip`, which the limits key on.
- A static host for the pages that can run the forwarder below on the pages' own hostname (Cloudflare Workers today).
- An X developer app with OAuth 2.0 (scopes `users.read tweet.read`), callback
  `https://<pages host>/api/attestor/oauth/callback`, and its app-only bearer token for `@handle` lookups.
- A NEAR testnet account for the relayer, funded with testnet NEAR (a live claim burned about 0.0019 NEAR). The gate
  contract `zcard-gate-fd10ef.testnet` exists and is pinned in the pages; its account's key signs `set_attestor_public_key`
  (`contracts/gate/.near-credentials`, not in the repo).
- For test cards: the testnet funder wallet, `tests/testnet/FUNDER.md`.

## Files on the server (never committed; `deploy/.gitignore`)

`deploy/.env`:

| Variable | Required | Meaning |
|---|---|---|
| `PUBLIC_ORIGIN` | yes | where the pages are served, e.g. `https://zecdrop.ships.sh`. Also the only origin the session, short-link and kept-card routes answer, and the X callback is `${PUBLIC_ORIGIN}/api/attestor/oauth/callback` |
| `X_CLIENT_ID` | for sign-in | the X app's OAuth 2.0 client id. Empty: the stack runs, but `/api/attestor/oauth/*` answers 501, so no sealed card can be opened |
| `X_CLIENT_SECRET` | no | only for a confidential X client |
| `X_BEARER_TOKEN` | no | enables `/api/attestor/lookup?handle=` (app-only token). Spend is capped at 2 USD a month (`X_LOOKUP_CAP_USD`, not passed by `compose.yml`); each lookup reserves its cost before calling X, and the month's spend survives restarts in `lookup-spend.json` (volume table) |
| `RELAYER_ACCOUNT_ID` | yes | the NEAR account that signs claims and pays gas, e.g. `zcard-claim-fd10ef.testnet` |
| `DROPS_MAX` | no | short links kept at most, default 20000 (~16 MB) |
| `DROPS_TTL_DAYS` | no | days a short link lives, default 365 (the long link works after) |
| `KEEPS_MAX` | no | kept cards held at most, default 50000 (~20 MB) |
| `KEEPS_PER_ACCOUNT` | no | kept cards one X account can hold, default 200 |
| `RELAYER_DAILY_CAP` | no | claims per 24 h, default 300 |
| `NEAR_RPC_URL` | no | comma list, default FastNEAR then dRPC (testnet) |

`DROPS_*` and `KEEPS_*` must be positive whole numbers, or the attestor does not start.

Set by `compose.yml`, not `.env`: `ATTESTOR_NETWORKS: t` (the attestor signs testnet identities only; `operator-attest`
refuses `m` and `r` too; an unknown value stops the start), both `TRUSTED_PROXY` values, and the attestor's origins and
X callback, all derived from `PUBLIC_ORIGIN`.

`deploy/secrets/relayer-key.json`: the relayer's **function-call** key (the relayer refuses a full-access key).

`deploy/config.json` (committed, served as `/api/config`): `"lookup": true` only when `X_BEARER_TOKEN` is set, else the
send page offers `@handle` lookups that fail; `"lightwalletd": true` while Envoy routes `/api/lightwalletd/*`. Fields:
`web/README.md`.

### The `attestor-data` volume

Named `zecdrop-attestor-data` whatever the Compose project is called. Everything the attestor keeps is here:

| File | What | If it is lost |
|---|---|---|
| `attestor-key.json` | The attestor's Ed25519 seed (0600), made on first start. The gate trusts its public key; the pages pin it for sender proofs; the session cookies' HMAC key is derived from it | The next start makes a new key. Every claim is refused (`401 bad_attestation`) until the gate is told the new key (First deploy, step 4); sender proofs show as unchecked until the pages pin it; every 30-day sign-in session ends. Cards are not affected: they are sealed to the gate, not to this key |
| `session-cutoffs.json` | Per-X-id sign-out times, so "sign out everywhere" survives a restart | Sessions signed out within the last 30 days work again until they expire |
| `drops.jsonl` | Short links: public sealed fields only. ~~append-only~~ Appended to; rewritten only when a full store prunes expired links. A torn last line (crash or full disk during an append) is skipped alone and the next link starts a new line | Every short link answers 404. Long links still open; a sender whose only copy was the posted short link loses the way to the reclaim copy |
| `keeps.jsonl` | Kept cards: sealed fields under an HMAC of the X id, append-only, never rewritten | Your kept cards lists nothing. The money stays on chain, sealed to its owner, but the only ways back to it are the copy in the browser that kept it and a keep link the owner copied. **Without those it is lost for good** |
| `keeps-key.json` | The HMAC key for `keeps.jsonl` (0600) | If `keeps.jsonl` holds cards, the attestor refuses to start: restore this file from the same backup |
| `lookup-spend.json` | The month's paid X handle-lookup spend (since G2; appears on the first lookup after the G2 deploy, starting at 0) | The month's count starts again at 0, so up to one more `X_LOOKUP_CAP_USD` can be spent that month. If the file exists but cannot be read, lookups stop for the month (the cap counts as used up) |

The whole volume is as sensitive as the attestor key: with that key anyone can attest any X id and open any sealed card
whose gate trusts it, kept cards included (`docs/KEEP.md`). Back it up (below), encrypted.

## First deploy

Run from the repo root on the server.

1. **Relayer key.** `(cd services/relayer && npm ci) && node services/relayer/scripts/new-key.mjs deploy/secrets/relayer-key.json`
   prints the public key (it refuses to overwrite an existing file).
   Then, from a machine that holds the relayer account's full-access key,
   `CLAIMER=<RELAYER_ACCOUNT_ID> contracts/gate/scripts/add-relayer-key.sh <public key> [allowance NEAR, default 2]`
   adds it as a key that can only call the gate's `claim`, spending at most the allowance. Make the file readable by
   the container's `node` user (uid 1000) and no one else; this works with rootful and rootless Docker alike:
   `docker run --rm -v "$PWD/deploy/secrets:/s" node:24-slim sh -c 'chown 1000:1000 /s/relayer-key.json && chmod 600 /s/relayer-key.json'`
2. **`.env`** as above.
3. **Start.** `docker compose -f deploy/compose.yml -p zecdrop up -d --build`
4. **Tell the gate the attestor's key.** The gate accepts attestations from one key. Read yours:
   `curl -s http://127.0.0.1:8820/api/attestor/pubkey` (`{ "pubkey": "<64 hex>", "mode": "real" }`). If it is not the key
   the gate holds (`curl -s http://127.0.0.1:8820/api/near/config`, field `attestor_public_key`), run
   `contracts/gate/scripts/set-attestor-key.sh <pubkey>` from the machine that holds the gate account's credentials.
   The relayer picks the new key up within 5 minutes, or at the first claim whose signature check fails. The gate
   account, and so every sealed card, stays the same. Then add the key to `attestors` in `web/js/near-constants.js`
   (and the key in `docs/NEAR.md`, which a unit test compares) and deploy the pages, so sender proofs show as checked.
   Today's key is `5cc0874b…bf85`, set on the gate 2026-12-04.
5. **Pages.** Build and deploy them with the forwarder (next section).
6. **Check** (Health, below), then run the daily check once by hand.

## The pages and the `/d` forward

```bash
cd web && npm ci && npm run build      # web/dist: pages, scripts, seal bundle, card and engine WASM, favicon,
                                       # _headers (CSP, HSTS, no-referrer, nosniff, no-transform) and _redirects
                                       # (/s /c /k /r /r/*); web/probe is left out
```

`npm run build` refuses to build unless `js/dev-flag.js` says `false`, so a deploy always uses the NEAR gate and master
key pinned in `js/near-constants.js`, whatever `/api/config` says. Serve `web/dist` with its `_headers` and `_redirects`
files, and forward `/api/*` and `/d/*` (path and query unchanged, method, headers and body passed through) to the API
hostname. `/d/*` carries the short links: X's crawler reads the preview tags in the HTML the attestor returns there.
Without that forward the send page notices (it checks `HEAD /d/<id>` before posting) and posts long links instead.

The forwarder is this Worker, deployed with Wrangler. Since G2 it runs first on every path and answers any plain-http
request with a 301 to the same https URL (before, the whole site, `/api` included, was also served over plain http):

```js
// worker.js
const FORWARD = ["/api", "/d"];
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === "http:") {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (FORWARD.some((p) => url.pathname === p || url.pathname.startsWith(p + "/"))) {
      return fetch(new Request(new URL(url.pathname + url.search, env.API_ORIGIN), request));
    }
    return env.ASSETS.fetch(request);
  },
};
```

```jsonc
// wrangler.jsonc (next to worker.js, with web/dist copied to ./site)
{
  "name": "zecdrop", "main": "worker.js", "compatibility_date": "2026-11-01",
  "workers_dev": false, "preview_urls": false,
  "routes": [{ "pattern": "zecdrop.ships.sh", "custom_domain": true }],
  "assets": { "directory": "./site", "binding": "ASSETS", "run_worker_first": true },
  "vars": { "API_ORIGIN": "https://zecdrop-api.ships.sh" }
}
```

On this host `/s`, `/c` and `/k` answer 307 to `/send`, `/claim` and `/kept` (the asset server drops `.html`); the
browser keeps the `#…` part across the redirect, so posted `/c#…` links open. `/r/<post id>` is a `_redirects` rewrite to
`request.html`; if the host answers it with a redirect that drops the path, the page still works: the post id is in the
signed fragment, and the path is only checked when present (not yet seen live). `Cache-Control: no-transform` in `_headers`
stops the CDN from adding its analytics script to the pages. With `run_worker_first: true` every request, static
files included, counts as a Worker request (free plan: 100,000 a day; over it Cloudflare answers 429 instead of serving
the file), plenty for testnet. Cloudflare's zone setting "Always Use HTTPS" gives the same 301 without a Worker.

## Updating

API host, from the repo root on the server:

```bash
git pull
docker compose -f deploy/compose.yml -p zecdrop up -d --build
docker compose -f deploy/compose.yml -p zecdrop up -d --force-recreate --no-deps front
```

The third command is needed: `envoy.yaml` is a mounted file, so a change to it alone does not make Compose recreate the
front, and Envoy keeps serving the old routes (seen 2026-12-11; recreating costs about a second of downtime). The
volume survives rebuilds.

Pages: `cd web && npm ci && npm run build`, then deploy `web/dist` with the Worker as above. Deploy the pages and the API
host from the same commit, and check the live files afterwards (e.g. `curl -s https://<pages host>/js/claim.js |
sha256sum` against the commit's `web/js/claim.js`).

Before deploying a change to the pages, run the live open check against the NEW build with the API still live:
`cd web && npm run build && cd .. && node tests/testnet/sealed-open-live.mjs --base https://zecdrop.ships.sh --pages web/dist
--attest-cmd '<operator-attest command, as in the daily check>' --to 18446744073709551001`. It makes an unfunded card through the new send page,
checks that an edited copy is refused after the key release and that the real link opens through the NEAR key network,
and watches for page errors (two opens of a brand-new card; no money). Deploy only when every step says ok. On
2026-12-12 a new required tick passed every suite and still broke the daily check on its first deploy; this run would
have stopped it. `npm run test:unit` also has a fast lint for the same class (every send-page checkbox is ticked by the
live scripts); it reads the scripts' text, so it is a first warning, not the gate. The operator's pages deploy command
runs this check first, together with `node tests/testnet/sealed-live.mjs --base https://zecdrop.ships.sh --pages web/dist
--from ''` (the daily check's first step: seal, then Sign in with X reaches the attestor), and deploys only when both
pass, so the gate does not depend on someone remembering it.

Release checks never use the daily check's card. The one limit operator-attested opens meet is the relayer's: 6 opens
an hour per identity, and an identity is one X id with one card's salt (operator attestations do not pass through the
attestor's per-X-id limits). On 2026-12-12 release runs on the daily check's card used up its hour and the scheduled
check failed. Each open check above seals a new unfunded card, so it has its own hour; the made-up ids
(`18446744073709551001` before the deploy, `...002` after) only keep release cards apart from the daily check's in the
logs. Each release spends 4 of the relayer's 300 claims a day for the whole site.

After every deploy: Health and the HTTPS checks below, then the same two checks against the live site (no `--pages`; the
open check with `--to 18446744073709551002`) and every served file compared with the build, before anything is
written down as working. A hand run of the daily check is not needed after that; if one is made, make at most one in
the hour before the scheduled run (each run opens its card twice, and the card allows 6 opens an hour).

### Deploying the G2 fixes (once; the first deploy after main `d5fa602`)

In this order, both halves from the same commit, close together:

1. **API host:** `git pull`, then the two compose commands above (rebuild the attestor; recreate the front so Envoy
   loads the new `envoy.yaml`). No `.env` change: `ATTESTOR_NETWORKS: t` comes from `compose.yml`, and
   `lookup-spend.json` appears in the volume on the first handle lookup, starting the month at 0. The relayer image
   rebuilds unchanged; the key service is not deployed.
2. **Pages:** `cd web && npm ci && npm run build` (new engine WASM: chain reads without cookies, block ranges of at most
   5,000 with resume; the recipient tick; https-only pages; HSTS in `_headers`; no `/probe`; the favicon), then deploy
   `web/dist` with the Worker above (`run_worker_first: true` and the http→https 301 are new; same `API_ORIGIN` and
   `/api` + `/d` forward). Old pages work against the new front, but they send cookies until the front strips them
   and lack the stream resume, so do not leave them out long.
3. **Expect:** the session key tag is now v2, so every existing 30-day session ends and each visitor, the owner
   included, signs in with X once more. Intended: v1 cookies were forwarded to the public light-wallet server.
4. **NEAR gate: nothing.** `new()` is `#[private]` in the code only; never redeploy or re-initialise the live gate.
5. **Check:** the HTTPS checks below; `curl -sI https://<site>/probe/` gives 404; the daily check x1-3 (leave the smoke
   card alone otherwise); one live scan of a card on `/c` whose `/api/lightwalletd/*` requests carry no `cookie` header
   and that reaches the end; `docker exec zecdrop-attestor-1 node bin/operator-attest.mjs` still signs for network `t`
   and refuses `m` and `r`; `curl -sI https://<site>/favicon.ico` answers 200 with `content-type: image/x-icon` (it was
   404 before this deploy). Optional, on the server (needs Docker and the `envoyproxy/envoy:v1.40.2` image, skips
   without it): `node --test tests/deploy/envoy.test.mjs`.
6. **Watch for a few days** whether honest scans hit 'busy': Envoy's `lwd_stream_rl` rate-limit stats and the
   `lightwalletd_stream` circuit-breaker overflow counters say so, but `envoy.yaml` has no admin listener and no access
   log, so they are not readable as deployed (to read them, run a copy with an `admin` block on 127.0.0.1; BACKLOG
   G2-F). If scans do hit 'busy', raise that cluster's `max_requests`; the 120 s stream limit does not need raising,
   the engine resumes.

## The reply bot (off until enabled)

`compose.yml` has a fourth container, `bot` (`services/bot`, the `@zecdrop` reply bot), in the Compose profile `bot`:
the usual `up -d --build` neither builds nor starts it. It needs no port and no route through Envoy, only egress to
`api.x.com`. It holds no money and no card secrets. Everything it needs, and the order (X app, one-time sign-in, live
check, dry run, real): `services/bot/README.md`, "Going live".

`deploy/.env` additions (all optional until the bot is enabled):

| Variable | Meaning |
|---|---|
| `COMPOSE_PROFILES=bot` | turns the bot on (or pass `--profile bot`) |
| `BOT_X_MODE` | `dry` (default: reads X, logs each reply instead of posting) or `real` |
| `X_BOT_USER_ID` | the bot account's numeric id (printed by `services/bot/bin/authorize.mjs`) |
| `BOT_X_CLIENT_ID`, `BOT_X_CLIENT_SECRET` | the bot's X app (OAuth 2.0; secret for a confidential client only) |
| `X_BOT_OWNS_APP` | `1` when @zecdrop owns that app (mention reads $0.001, else $0.005) |
| `BOT_REPLY_COST_USD`, `BOT_USER_READ_COST_USD`, `BOT_DAILY_BUDGET_USD` | X prices and the daily budget (defaults 0.01, 0.010, 5) |
| `BOT_SEND_HOST`, `BOT_HANDLE`, `BOT_POLL_INTERVAL_MS` | defaults `zecdrop.ships.sh`, `zecdrop`, 15000 |
| `BOT_REQUEST_KEY_PATH` | `/run/bot-secrets/request-key.pem` turns on signed one-tap requests (`docs/FORMAT-v1.md` §6.1): the bot replies "Tap to confirm. Only you can approve it." + `/r/<post id>#<signed request>` and reads USD amounts. Empty (default): today's `/s` links, ZEC only. Set it only together with `BOT_REQUEST_PUBKEY` and a deployed `/r` page |
| `BOT_REQUEST_PUBKEY` | (attestor) the bot key's public half, 64 hex, from `request-keygen.mjs`. Pins it for `POST /requests/<post id>`; empty = those routes answer 503. The attestor refuses the published dev key in real mode |
| `REQUESTS_MAX`, `PRICE_QUOTES` | (attestor) request marks kept at most (50,000), and the ZEC price route on/off (1) |

Files: `deploy/secrets/bot/x-tokens.json` (OAuth tokens, rotated by the bot; the directory is mounted read-write
because the refresh token is replaced by rename), `deploy/secrets/bot/request-key.pem` (the bot's Ed25519 request key,
signed requests only; never replaced by the bot, and it cannot move money: a stolen one can only make fake confirm
prompts, design 1.3) and the `bot-data` volume (named `zecdrop-bot-data`; the state file:
newest mention id, answered ids, limit counters). Losing the state makes the next start answer nothing old (it skips
the backlog) but resets the day's counters; losing the tokens file means one more `authorize.mjs` sign-in as @zecdrop.

```bash
mkdir -p deploy/secrets/bot
# once, as @zecdrop. Its loopback callback needs the browser on the machine that runs it: run it there and copy
# x-tokens.json here, or run it here with --paste (X's code lasts ~30 s once the browser lands on the callback).
BOT_X_CLIENT_ID=… BOT_X_TOKENS_PATH=deploy/secrets/bot/x-tokens.json node services/bot/bin/authorize.mjs
docker run --rm -v "$PWD/deploy/secrets/bot:/s" node:24-slim sh -c 'chown -R 1000:1000 /s && chmod 700 /s && chmod 600 /s/x-tokens.json'
docker compose -f deploy/compose.yml -p zecdrop --profile bot run --rm bot node bin/live-check.mjs   # reads only
docker compose -f deploy/compose.yml -p zecdrop --profile bot up -d --build bot                     # BOT_X_MODE=dry first
docker compose -f deploy/compose.yml -p zecdrop logs -f bot
```

Signed one-tap requests (once the `/r` page is deployed; until then leave `BOT_REQUEST_KEY_PATH` empty):

```bash
node services/bot/bin/request-keygen.mjs deploy/secrets/bot/request-key.pem   # prints BOT_REQUEST_PUBKEY=<hex>
docker run --rm -v "$PWD/deploy/secrets/bot:/s" node:24-slim sh -c 'chown -R 1000:1000 /s && chmod 600 /s/request-key.pem'
# deploy/.env: BOT_REQUEST_PUBKEY=<hex>  BOT_REQUEST_KEY_PATH=/run/bot-secrets/request-key.pem ; pin the same hex in the /r page
docker compose -f deploy/compose.yml -p zecdrop up -d attestor          # the attestor reads the pinned key at start
docker compose -f deploy/compose.yml -p zecdrop --profile bot up -d bot  # its start line prints the key it signs with
curl -s https://<site>/api/attestor/pubkey      # bot_request_pubkey must equal that hex
curl -s https://<site>/api/attestor/price/zec-usd
```

If X refuses the bot's refresh token and the tokens file has nothing newer, it logs `fatal` and exits 3; sign in
again with `authorize.mjs --force` (then the chown line below) and the next automatic restart runs normally. A
`tokens_not_saved` line means the tokens directory is not writable by uid 1000: fix it before any restart.

Without every key, the container logs one `config_error` line naming what is missing and exits 2 (Docker keeps
restarting it with growing delays until the profile is turned off or the keys are in). Turning it off:
`docker compose -f deploy/compose.yml -p zecdrop --profile bot stop bot` and remove `bot` from `COMPOSE_PROFILES`.

## The Discord bot (off until enabled)

`compose.yml` has a fifth container, `discord` (`services/bot/bin/discord.mjs`), in the Compose profile `discord`: `/zec send
@bob 0.01` for anyone who added the app to their Discord account. It holds one outbound WebSocket, needs no port, reads no chat
and holds no money. Discord sign-in on the pages is the attestor's (`/oauth/discord/*`).

In the Discord developer portal: a public app, installable by users, with
`https://<site>/api/attestor/oauth/discord/callback` as an OAuth2 redirect. No privileged intents.

| `deploy/.env` | Meaning |
|---|---|
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | the app's id (also the bot's) and OAuth2 secret (attestor) |
| `DISCORD_REQUEST_PUBKEY` | the Discord bot key's public half; the same hex is pinned in `web/js/bot-constants.js` |
| `COMPOSE_PROFILES=discord` | turns the bot on (`bot,discord` for both) |

Files, in `deploy/secrets/discord/` (owner uid 1000, mode 0600): `bot-token` and `request-key.pem` (its own key, never the X
bot's: neither can sign in the other's name). State (answered requests, limit counters) is in the `zecdrop-discord-data`
volume.

```bash
docker run --rm -v "$PWD/services/bot:/b:ro" -v "$PWD/deploy/secrets/discord:/s" node:24-slim \
  sh -c 'node /b/bin/request-keygen.mjs /s/request-key.pem; chown -R 1000:1000 /s; chmod 700 /s; chmod 600 /s/*'
docker compose -f deploy/compose.yml -p zecdrop up -d --build            # attestor and, with the profile, the bot
docker compose -f deploy/compose.yml -p zecdrop logs -f discord          # start, then gateway_ready
```

Off, in two steps:

1. The bot: `docker compose -f deploy/compose.yml -p zecdrop stop discord`, and take `discord` out of `COMPOSE_PROFILES`. No new
   Pay links. Those already handed out (they last 24 hours) can still be paid, and nobody posts in the chat for them.
2. The links too: empty `DISCORD_REQUEST_PUBKEY` in `deploy/.env` and run `docker compose -f deploy/compose.yml -p zecdrop up -d
   attestor`. A Pay page then says sending is off; one that already made its card links to it.

Cards already sent keep opening either way: that needs neither the bot nor its key.

## Moving to another domain

The site's address is one setting per system. The pages use whatever origin serves them, sealed links do not bind the
host (only the NEAR gate account is bound, through the key derivation's app id), and on the API host only the attestor
reads it (`PUBLIC_ORIGIN`, which compose turns into its allowed origins, the X callback and the return origin; the relayer
reads no origin). Code never names the host. The move touches five settings, each in its own system so none can be read from another:
the X app's callback (X's console), the pages Worker's route (the operator's release setting), `PUBLIC_ORIGIN` on the API
host, a redirect Worker for the old host, and, once it runs, the bot's `SEND_HOST`; plus the host written as text in
the docs. A move from `zecdrop.ships.sh` to a new domain is a config change, in this order:

1. X developer console: add `https://<new host>/api/attestor/oauth/callback` as a second callback (keep the old one
   until step 5) and set the app's website to the new host.
2. Pages: deploy the same build to the new host. The operator's release command serves one host per Worker, so this is
   where its site setting changes to the new host (its release check then runs against the new host). The old host keeps
   its current deploy until step 4.
3. and 4. back to back (between them the old host's pages are up but the attestor answers only the new origin, so
   sign-ins, sessions, short links and keeps fail there):
   - API host: set `PUBLIC_ORIGIN=https://<new host>` in `deploy/.env`, then
     `docker compose -f deploy/compose.yml -p zecdrop up -d --force-recreate --no-deps attestor`.
   - Old host: take it off the main Worker (it now carries only the new host) and put it on a separate redirect Worker
     that answers every request with `301` to the same path and query on the new host (the query keeps an X sign-in that
     is in flight). Browsers keep the `#…` part across the redirect, so cards already posted as
     `https://zecdrop.ships.sh/c#…` and short links `/d/<id>` still open (the short-link store is on the API host, so
     every stored id answers on the new host). Keep this redirect for good: a card posted or handed out on the old host may
     still hold money years later, and without the redirect it stops opening with no error anyone sees. Never let the old
     domain lapse. HSTS on the old host stays as it is.
5. Remove the old callback from the X app.
6. Run one daily check against the new host, and update the host named in `README.md`, `STATUS.md`,
   `docs/FORMAT-v1.md`, `docs/SHORT-LINKS.md` and `docs/TRY.md`. Once the reply bot runs, set its `SEND_HOST`.

How sure each claim is: the host is left out of everything signed or sealed (`packages/seal/src/link.ts`,
`sealedLinkFields` builds the envelopes' bound fields and a short link's id without the origin); the kept `#…` part
across a redirect is what the live `/c` → `/claim` 307 already relies on every day. A move to a second host has not
been run end to end: do steps 2-4 on a spare hostname first and open one posted `/c#…` card and one `/d/<id>` link
through the redirect before switching the real one.

What visitors notice: one new X sign-in (the 30-day session cookie is per host). Browser storage is per host and the old
host only redirects from step 4, so what a browser kept there is out of reach for good: a card's copy saved in the
browser, the Pass it on restore copy and the browser's backup of kept cards. Kept cards themselves are on the server,
keyed to the X account, and list on the new host after a sign-in. Nothing about a card's money changes.

## HTTPS only

G2 review: Envoy adds `Strict-Transport-Security: max-age=63072000` to every answer (`/api/*`, `/d/*`), the
attestor's `/d` pages carry it too, and the pages' `_headers` set it for every static path. The pages host must also
answer every plain-http request (all paths, `/api` and `/d` included) with a 301 to the same https URL. Check after a
deploy: `curl -sI http://<site>/claim` and `curl -sI http://<site>/api/config` give 301 with an https `location`, and
`curl -sI https://<site>/claim`, `/api/config` and a stored `/d/<id>` each carry `strict-transport-security`.
With the Worker running first on every path the static files go through it to the asset store: also check that
`curl -sI https://<site>/claim` still carries `content-security-policy` (the strict CSP from `_headers`) and that
`curl -sI https://<site>/lib/engine/zcard_engine_bg.wasm` answers `content-type: application/wasm` (checked before
deploy with `wrangler dev` 4.158.0: `_headers` still applies through the assets binding). HSTS has no `includeSubDomains`
or `preload`.

## Health and the daily check

- `curl -s https://<API hostname>/health` → `{"ok":true}` (Envoy itself; the pages host does not forward `/health`).
- Through the pages host: `/api/attestor/health` → `{"ok":true,"mode":"real"}`; `/api/near/health` → backend `near`, the
  gate, network `t`; `/api/near/config` → the gate, signer `v1.signer-prod.testnet`, domain 2 and the attestor key;
  `/api/config` → `config.json`.
- Compose restarts a container that exits. It does not restart one that is up but not answering, so run a timer on the
  server that fetches `/api/near/health` and restarts the stack when it fails (the test server has one).

**Daily live check** (`tests/testnet/smoke.mjs`, from any machine with Node 24, Chromium and `npm ci` in `web/`):

```bash
node tests/testnet/smoke.mjs --base https://zecdrop.ships.sh --card-file <file with the smoke card's sealed link> \
  --attest-cmd 'ssh <server> "docker exec zecdrop-attestor-1 node bin/operator-attest.mjs {req}"' --log smoke.log
```

It checks that the send page seals a card and Sign in with X reaches X, opens the **smoke card** through the real NEAR
key network with an operator attestation (`services/attestor/README.md`, "Operator attestations"; the image carries
that tool only because `compose.yml` builds it with `OPERATOR_TOOLS=1`), checks that an edited copy is refused and the
Amount row reads 0.0101 TAZ from the chain, and that the live tip sits under the send page's ceiling. It also reports
a notice when a production X iOS app claims X's OAuth page (BACKLOG B4). Exit 0 = all passed, 3 = a check failed,
1 = the script crashed; the last stdout line is a JSON summary. Run it once a day and send exit 3 to whoever maintains
the site.

The smoke card is one funded card (0.01 face + 0.0001 reserve) sealed to a made-up X id, made once with
`tests/testnet/sealed-open-live.mjs --fund-cmd …` and never swept: if it is, the check fails loudly. Each run spends
two key releases on it, and the relayer allows 6 per card per hour, so at most three runs fit in an hour (other opens
of the smoke card count too). Each run also costs two NEAR claims' gas from the relayer account.

## Backups

Back up the `attestor-data` volume after the first start (the key) and then daily (the stores grow). Stop the attestor
for the copy (a few seconds; sign-ins and short links fail meanwhile): a copy cut in the middle of a write ends in a torn
line. Both stores now skip a torn last line on load and start the next write on a new line (~~the short-link store
does not~~: it does since G2), so a torn copy loses only the line that was being written; stopping still gives a
consistent set of files.

```bash
docker compose -f deploy/compose.yml -p zecdrop stop attestor
docker run --rm -v zecdrop-attestor-data:/data:ro -v "$PWD":/b node:24-slim \
  tar -C /data -czf /b/attestor-data-$(date -u +%Y%m%d).tgz .
docker compose -f deploy/compose.yml -p zecdrop start attestor
# encrypt it before it leaves the server (it opens every sealed card): e.g. age -r <recipient> -o <file>.age <file>
```

Restore onto a stopped attestor, all files together (never a store without its key file):

```bash
docker compose -f deploy/compose.yml -p zecdrop stop attestor
docker run --rm -v zecdrop-attestor-data:/data -v "$PWD":/b node:24-slim \
  sh -c 'tar -C /data -xzf /b/<backup>.tgz && chown -R 1000:1000 /data'
docker compose -f deploy/compose.yml -p zecdrop up -d attestor
```

What losing the volume means, file by file: the table under "The `attestor-data` volume". In short: a new attestor key
is a gate transaction and a pages deploy away; lost short links fall back to long links; **lost kept cards can strand
money**.

## Limits and the visitor's address

Limits in the attestor and relayer are in memory and reset on restart. Values: `services/attestor/README.md`,
`services/relayer/README.md`, `docs/SHORT-LINKS.md`, `docs/KEEP.md`. The light-wallet routes have two buckets per
method in `envoy.yaml`: 600 a minute for the whole site and 120 a minute per visitor (keyed on `x-client-key`, which
Envoy's `client_key` filter writes from `cf-connecting-ip` with an IPv6 address cut to its /64, replacing any value the
client sent; a request without `cf-connecting-ip` only counts against the 600). The attestor and relayer key their
per-address limits the same way, from `X-Forwarded-For` (one IPv6 host holds a whole /64; G2-F). Checked on Envoy v1.40.2 with a local copy: two visitors each got their
own bucket, and the site-wide ceiling still held. `GetBlockRange` has its own buckets (600 a minute site-wide, 60 per
visitor; the engine reads at most 5,000 blocks a call, so a month-old card is about 20 calls), its own cluster with at
most 1,000 open streams (so held streams can never block the tip, tree-state, send and transaction reads), and each
stream ends after 120 s; the engine picks up where a cut stream stopped, so a slow phone on a dense stretch still
finishes (G2 review; `tests/deploy/envoy.test.mjs` runs this config in the same Envoy image against
local stand-ins: no cookie or client address reaches the light-wallet server, the stream limit and the separate
breaker hold, every light-wallet route runs the header allow-list, an IPv6 /64 is one visitor, and the attestor and
relayer still get `X-Forwarded-For`). Residual (G2 review, ~~"one address can still fill the stream breaker for up to
120 s at a time"~~, ~~"two addresses, or one IPv6 host across its /64, can keep it full"~~): one visitor can hold
60 a minute × 120 s = 120 streams against the breaker's 1,000, so keeping it full takes 9 visitors (IPv4 addresses or
IPv6 /64s) re-opening every 120 s. While it is full every scan on the site gets 'busy', which stops claims and funding
checks; the other light-wallet calls keep working. No per-visitor limit stops an attacker with many addresses; that is
the edge's job (Cloudflare rate limiting), not this file's. A visitor here is an IP, so a room behind one NAT (a demo room, venue
Wi-Fi) shares one 120: a page watching a claim it sent polls about once a block (25 s), roughly 2.4 calls a minute per
method, so about 50 pages watching at once from one IP fill a method's bucket, sooner when scans come in bursts. Those
pages then say the connection is busy and keep polling; nothing is lost. Before an event in one room, raise
`max_tokens` / `tokens_per_fill` of the per-visitor bucket (the 600 site-wide ceiling still holds), and
`RELAYER_DAILY_CAP` if more than 300 key releases are expected. The attestor's own room limits: 240 requests a minute
per address, and at most 100 pending X sign-ins per address (10 minutes each; ~~10~~ before G2-F), so a room of ~60
signing in within a minute fits; past 100 the oldest pending one is pushed out, and its return from X says too many
sign-ins were started from that network (`#error=signin_crowded`), not that it expired.

**Still to check live:** that the visitor's own address reaches the attestor through the pages forwarder. Make one card
on `/s` from two different networks (e.g. home Wi-Fi and a phone on mobile data), then
`docker compose -f deploy/compose.yml -p zecdrop logs attestor | grep drop_put`. The two lines must carry two different
`ip_tag` values. If they are the same, the forward reaches the tunnel with one shared address and every visitor shares
one short-link write bucket (and one `/d` read bucket): key the limits on a header the forwarder sets from the visitor's
`cf-connecting-ip` instead (`docs/SHORT-LINKS.md`, Growth bound). The same check tells whether the pending-sign-in
bound (100 per address) is per visitor or, if the forward collapses addresses, 100 for the whole site.
Run 2026-12-12 12:54Z on the live site from two server hosts on different networks (not yet a home connection against
a phone network): two new short links logged `ip_tag` 4014fb07 and d9258703
(both hosts resolved the site to Cloudflare), so the forward does not merge visitors into one address.
Test residue from that run, left in the store until it expires (2027-12-12): `x06msbKB6GwgIZ8g` and `NIfkRUB19TdqfYfQ`
(copies of the daily check's card with the amount edited, so they refuse to open) and `Bj0ZLUnjomReWVoJ` (a short link to
the daily check's card itself). They hold only the public sealed fields a posted link shows. The daily check also adds
one short link per run in the same way. There is no delete route; a hand edit of `drops.jsonl` on a live store is not worth
the risk for public test data.

~~Envoy passes `cf-connecting-ip` and the `X-Forwarded-For` it sets to the public light-wallet server too, so that server
can see visitors' addresses.~~ Fixed by G2: the light-wallet routes pass on only the headers gRPC needs (pseudo-headers,
`content-type`, `te`, `grpc-*`, `x-grpc-web`, `x-user-agent`), so that server sees neither visitors' addresses nor their
cookies; the pages' chain reads also send no cookies (~~except the send page's own tip read, which the front strips~~:
it sends none either since G2-F).

## Checked

2026-12-04: `docker compose config` with a sample `.env`; the attestor (real mode) and the relayer (NEAR backend,
function-call key, live testnet gate) started in containers with the same lock-down settings, answered
`/health` and `/config`, and stopped on SIGTERM in under a second. Same day, the whole stack on the test server behind
https://zecdrop.ships.sh: every route answers through the site; a live claim through `/api/near/claim` opened a card
(`docs/NEAR.md`); the gate was then given the deployed attestor's key; in-browser claims through
`/api/lightwalletd/*` ran on public testnet (STATUS.md).

2026-12-12, deployed `b005ab2`: `/health` on the API hostname, `/api/attestor/health` (real), `/api/near/health` and
`/api/near/config` (gate, `v1.signer-prod.testnet`, domain 2, attestor key `5cc0874b…bf85`) answer as above; every page,
script and stylesheet served by the pages host matches the commit byte for byte (the engine WASM included); `/s`, `/c`,
`/k` answer 307 to `/send`, `/claim`, `/kept`; `/favicon.ico` answered 404 (fixed in the next pages deploy).

2026-12-12, not deployed (the G2 fixes and these docs, before the first deploy of them): `docker compose config` shows
`ATTESTOR_NETWORKS: t`; `tests/deploy/envoy.test.mjs` 4/4 runs this `envoy.yaml` in `envoyproxy/envoy:v1.40.2`; two
real testnet scans through this front with the stream limit cut to 5 s resumed and reached the tip (55,024 and 55,034
blocks, 176-178 s, 17-18 calls); the http→https Worker was checked in a local harness and with `wrangler dev`, not live.
