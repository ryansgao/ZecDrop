# services/attestor — "signed in to X as #id" checker

FORMAT-v1 §5. Proves which numeric X id signed in, recomputes the card identity from `x_id + salt + network`,
and Ed25519-signs `utf8("zcard-attest-v1:<mode>") ‖ 0x00 ‖ utf8(identity) ‖ app_pk ‖ u64_be(expiry)` — the exact
bytes its verifier checks (`<mode>` = `mock` or `real`, see Modes). Holds no keys to funds. Plain Node 24 ESM,
`node:http`, @noble/curves + @noble/hashes 2.4.0 (pinned).

## The app key, by network

| network | `app_pk` | verifier of the attestation |
|---|---|---|
| `r` (regtest) | 32-byte X25519 public key | the mock key service, `POST /release` |
| `t`, `m` (NEAR) | 144 bytes: `pk1 = a·G1` (48 B compressed) ‖ `pk2 = a·G2` (96 B compressed), as `packages/seal` `ckdAppKey()` makes it | the gate contract's `claim` (`attestation_message`), called by the relayer |

The length is fixed by the network (a wrong length is 400 `bad_app_pk`), and the network letter inside the identity
fixes it again when the message is built, so a key for one path is never signed for the other. A 144-byte key is
checked before anything is signed or a sign-in is started (`src/appkey.js`, all curve code @noble/curves): `pk1` a
valid G1 point and `pk2` a valid G2 point (on the curve, in the prime-order subgroup, not the identity, canonical
compressed bytes), and `e(pk1, G2) == e(G1, pk2)` (the same scalar). A malformed key would waste the relayer's gas; an
inconsistent pair would make the MPC answer impossible to unmask. Cost: about 25 ms per check.

The signed bytes for `t`/`m` equal `contracts/gate` `attestation_message` and `packages/seal` `nearAttestationMessage`:
`test/near-appkey.test.mjs` pins a fixed vector (the gate's own test inputs; signature cross-checked with an independent
Ed25519) and, when `packages/seal/dist` is built, verifies a live attestation with the seal's function.

```
npm install
npm test                                   # 126 tests, 4 skipped without packages/seal/dist (session: test/session.test.mjs; sender proof: test/sender.test.mjs; short links: test/drops.test.mjs; kept cards: test/keeps.test.mjs; one-tap requests: test/requests.test.mjs; price: test/price.test.mjs, mocked sources only):
                                           # mock, real-mode lockout, OAuth PKCE + state cookie, mode tag,
                                           # bind guard, X id < 2^64, trusted proxy, rate limits, lookup, NEAR app key
                                           # checks + gate/seal byte vector, sender proof vector + route checks,
                                           # /health, the bin as a container runs it
ATTESTOR_MODE=mock npm start               # 127.0.0.1:8787; or `node ../dev.mjs` for attestor + keyservice
```

## Endpoints

| Endpoint | Does |
|---|---|
| `GET /pubkey` | `{ pubkey, mode[, bot_request_pubkey] }` — hex Ed25519 key; give it to the key service as `ATTESTOR_PUBKEY`, and to the gate contract as `attestor_public_key` at deploy. `bot_request_pubkey`: the bot key pinned for `/requests` (when set) |
| `GET /requests/<post id>?e=<expiry>`, `POST /requests/<post id> { request, card }` | One-tap request status (`src/requests.js`, `docs/FORMAT-v1.md` §6.1, design §1.3). Only with `BOT_REQUEST_PUBKEY` set (else 503 `requests_not_configured`). GET (no origin needed; its own 600 reads a minute per address) → `{ post_id, status: "sent", card, path: "/d/<card>" }` once marked, else `open` / `expired` from the caller's `e` (the request's signed expiry; the server keeps no copy). POST (same origin rules as `/session*`; a session, full or sender, whose X id is the request's signed `from`) checks the bot's Ed25519 signature with the pinned key (@noble/curves, strict RFC 8032), `p` = the path's id, a network this attestor signs for, not expired and at most 24 h + 10 min ahead, `card` a stored short link whose sender proof (if any) names this sender; marks it sent **once** (the same card again: 200 `created: false`; another: 409 `request_already_sent`), 30 marks an hour per account. Error codes: FORMAT-v1 §6.1. Stored in `requests.jsonl` next to the key: post id, card id, sent time, expiry; no amount, sender or recipient; deleted 7 days after expiry (pruned at start and hourly; unreadable lines carried over), at most `REQUESTS_MAX` (50,000; 507 `store_full`). Logs `request_sent` (post id and card only) |
| `GET /price/zec-usd` | ZEC/USD for the confirm page (`src/price.js`, design §3.4; the page keeps `connect-src 'self'`): Kraken and Coinbase order-book mids and CoinGecko, each counted only if at most 60 s old; the largest group spanning at most 2% must hold two or more, else 503 `price_unavailable` (`reason` `too_few_fresh_sources` / `sources_disagree`, with each source's state); the quote is its median. `{ pair, usd_per_zec, at, max_age_s: 60, used, sources }`, plus `testnet: true` and the "worth nothing" `label` when this attestor does not sign `m`. Cached 10 s (a refusal 5 s); concurrent asks share one fetch; per-address limit as below. `PRICE_QUOTES=1` (default in real mode; off in mock mode, where `services/dev.mjs` passes a mocked market) |
| `GET /health` | `{ ok: true, mode }` (for the server's health timer) |
| `POST /attest { x_access_token, x_id, salt, network, app_pk }` | **Mock mode only** (real mode: 403 `attest_disabled_in_real_mode`). → `{ identity, attestation, expiry }`. `salt` 16 B hex, `network` `m`/`t`/`r`, `app_pk` lowercase hex of the network's app key (table above; else 400 `bad_app_pk`), `x_id` decimal < 2^64. 403 `x_id_mismatch` when the token is for someone else |
| `GET /oauth/start?return_to=&app_pk=&network=&salts=<hex>[,<hex>]` | `app_pk` checked as for `/attest` before any state or cookie is made. A bad or foreign `return_to` is a JSON 400; every later failure (per-IP limit, bad `network`/`salts`/`app_pk`, `busy` when too many sign-ins are in flight) is a 302 back to `return_to#error=<code>` with no cookie, so the page shows it in words. Otherwise 302 to `https://x.com/i/oauth2/authorize` (PKCE S256, scopes `users.read tweet.read`, one-time `state`, 10 min) and sets cookie `__Host-zcard_oauth_state = base64url(SHA-256(state))`: `HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=600` (host-only, so a sibling subdomain cannot plant it; on a loopback redirect URI it is `zcard_oauth_state` with `Path=<OAUTH_REDIRECT_URI path>` and no `Secure`) |
| `POST /session`, `POST /session/attest { network, salts: [hex], app_pk }`, `POST /session/end` | Returning visitors (BACKLOG B2): the callback also sets a 30-day sign-in session cookie (`__Host-zecdrop_session`, HttpOnly, Secure, SameSite=Strict, Path=/, HMAC keyed from the signing seed; `src/session.js`). These routes answer only `Origin` ∈ `OAUTH_RETURN_ORIGINS` (mock: loopback origins) with `Sec-Fetch-Site` absent or `same-origin`, and send no CORS headers: an attestation for someone's id under another app key would release their card key. `/session` says who is signed in (plus `sender_only: true` for a send-page session), `/session/attest` attests the session's id with the same checks and limits as the callback (a full session only: a sender session gets 401 `sender_only_session`), `/session/end` clears it and ends every session of that id on every browser (cutoff file `session-cutoffs.json` next to the key, so it survives restarts). Format: `docs/FORMAT-v1.md` §5 |
| `GET /oauth/start?return_to=&signin=1` | The send page's sign-in (BACKLOG A2): the same X sign-in with no card, so no `network`, `salts` or `app_pk` (`signin_takes_no_card` if any is given, returned like the other start errors below). Its callback sets a **sender session** (`sc: "sender"` inside the MAC, 1 hour) and returns `return_to#signed_in=1`; nothing is attested. A sender session only signs sender proofs and is refused by `/session/attest`, so signing in to send on a shared device leaves nothing there that can open a card, the sender's reclaim copies included |
| `POST /session/sender { card_hash }` | Sender proof (BACKLOG A2; `docs/FORMAT-v1.md` §2.1, `src/sender.js`): → `{ x_id, handle, iat, signature }`, Ed25519 over `utf8("zecdrop-sender-v1:<mode>") ‖ 0x00 ‖ x_id ‖ 0x00 ‖ handle ‖ 0x00 ‖ u64_be(iat) ‖ card_hash`. `card_hash` (32 B hex) is the page's SHA-256 of the link's keys without `p`; the id, handle and `iat` (sign-in time, seconds) are the session's, never the request's. 401 `no_session`, 409 `no_handle`, 400 `bad_card_hash`; same origin rules as the other session routes. The claim page checks it against the attestor keys pinned in `web/js/near-constants.js` (the gate's `attestor_public_key`, read through the relayer, is a cross-check only) and shows "@handle — checked with X". A full session signs too; it is not refreshed, so its handle can be up to 30 days old (`iat` says when). `test/sender.test.mjs` pins a vector shared with `packages/seal` (signature cross-checked with OpenSSL's Ed25519) |
| `POST /session/mock { x_access_token: "mock:<id>", handle }` | **Mock mode only** (real mode: 403 `mock_signin_disabled_in_real_mode`): the send page's stand-in for X sign-in; sets a sender session (1 hour) with that handle |
| `GET /oauth/start?return_to=&signin=full` | The kept-cards page's sign-in (BACKLOG D4): as `signin=1` (no card parameters, `#signed_in=1` back), but the callback sets a **full** 30-day session, the one a claim's sign-in sets, since that page lists and opens cards. `POST /session/mock { …, full: true }` is its mock-mode stand-in |
| `POST /keeps { link }`, `POST /keeps/list {}`, `POST /keeps/empty { id, empty }` | Kept cards (BACKLOG D4; `src/keeps.js`, `docs/KEEP.md`). Same origin rules as `/session*`, and a **full** session only (401 `no_session` / `sender_only_session`). `/keeps` takes exactly `{ link }` with `link` = `v=2&n=<t\|r>&h=&r=<envelope>` and nothing else (400 `bad_keep` for any other key, such as a `key=` card secret or `s=`, or any other body field), files it under hex HMAC-SHA256(keep key, "zecdrop-keep-owner-v1" ‖ 0x00 ‖ session x_id) with `id` = base64url(SHA-256("zecdrop-keep-v1" ‖ 0x00 ‖ fragment))[first 12 bytes], and answers `{ id, x_id, count }`; the same link again from the same account is a no-op, any other reuse 409 `keep_id_taken`. 429 `keep_rate_limited` (60 an hour per address), `keep_account_daily_limit` (50 a day per account), `keep_daily_limit` (2,000 a day for the site) (both days count stored cards only, as for short links: a repeat, a 409 or a 507 costs them nothing, and a repeat is answered when the day is used up); 507 `keeps_full_for_account` (`KEEPS_PER_ACCOUNT`, 200) or `store_full` (`KEEPS_MAX`, 50,000). `/keeps/list` → `{ x_id, keeps: [{ id, link, t, empty? }] }`, the session's own cards, newest first. `/keeps/empty` labels one of them empty, or (once the label is an hour old) holding money again → `{ id, x_id, empty }`, 404 `keep_not_found`; one line in the file per change. Stored in `keeps.jsonl` next to the key, no expiry, append-only and never rewritten (a line that no longer matches its id is skipped on load, logged, and left in the file); the keep key is its own file, `keeps-key.json`, so a new signing key keeps the lists. Logs `keep_put` (with `ip_tag`) and `keep_store_full`. Only enabled when a store is passed (`bin/attestor.mjs` and `services/dev.mjs` do) |
| `POST /drops { link }`, `GET /d/<id>` | Short links (BACKLOG A3/A4; `src/drops.js`, `docs/FORMAT-v1.md` §2.2, `docs/SHORT-LINKS.md`). `POST /drops` (same origin rules as `/session*`) takes a v=2 sealed link fragment (testnet or regtest; envelopes' `U` valid G2 points; strict keys), stores its canonical form under `id` = base64url(SHA-256("zecdrop-drop-v1" ‖ 0x00 ‖ fragment))[first 12 bytes] and answers `{ id, path, keep_days }` (`keep_days` = `DROPS_TTL_DAYS`, which the send page shows); the same link again gives the same id, a taken id 409 `drop_id_taken`. 400 `bad_link`, 429 `drop_rate_limited` (60 an hour per address) or `drop_daily_limit` (2,000 stored links a day for the site: a malformed write, a repeat or a full store costs it nothing, and a repeat is answered when the day is used up), 507 `store_full` (`DROPS_MAX`, default 20,000 entries; expired ones are pruned first). Kept `DROPS_TTL_DAYS` (365) in `drops.jsonl` next to the key; a line whose content no longer hashes to its id, that fails today's checks or looks expired is left out of memory on load and never served; loading never writes the file (only a prune of a full store rewrites it, keeping unreadable lines verbatim), so a code change or a clock wrong at start loses nothing; a last line torn by a crash or a full disk during an append is skipped alone, and the next link starts a new line (as in `keeps.jsonl`), so it never takes an acknowledged link with it. `GET /d/<id>` (forwarded from the site root, no origin needed): HTML with `og:*`/`twitter:*` tags (sender only when its proof verifies with this attestor's key on a testnet link; amount always "says"), a refresh to `/c#<fragment>`, CSP `default-src 'none'; style-src 'self'` (the site's `/css/pages.css`, same origin through the pages host's forward), `cache-control: no-store, no-transform` (no CDN script injection); unknown or expired: 404 page, no refresh; its own per-address limit (600 a minute, apart from the 240 below: a room opening its links and its sign-ins do not use up each other's), over it a 429 page (`retry-after: 60`), never JSON. `DROPS_MAX` and `DROPS_TTL_DAYS` must be positive whole numbers or the server does not start. Logs `drop_put` (with `ip_tag`, a per-process HMAC of the address), `drop_store_full` and `drops_skipped_on_load`. Only enabled when a store is passed (`bin/attestor.mjs` and `services/dev.mjs` do) |
| `GET /oauth/callback?code=&state=` | requires that cookie to match H(state) (else 302 to `return_to#error=state_not_bound_to_browser`, nothing consumed, no code exchange; a state the attestor no longer knows, because the sign-in took over 10 minutes or the attestor restarted, goes to `<first OAUTH_RETURN_ORIGINS>/c#error=signin_expired`; one pushed out by more than 100 newer sign-ins from the same address, an IPv6 /64 counting as one, goes to `return_to#error=signin_crowded`). X's `error=access_denied` returns `#error=x_denied`; any other X error, or no code, `#error=x_error`. Then it exchanges the code at `https://api.x.com/2/oauth2/token`, calls `/2/users/me` with that token, attests each salt (recipient and sender envelopes), revokes the token, clears the cookie, 302 to `return_to#x_id=&expiry=&i0=&a0=[&i1=&a1=]`. The X token never reaches the browser |

Expiry is now + 300 s. Rate limits: per X id, counted per attestation (one per salt, so a card with a reclaim copy
costs two), 20 an hour (429 `xid_rate_limited`) and 24 a day (429 `xid_daily_limited`; both also as `#error=` on the
callback, which still sets the session); 240 requests per IP per minute (429 `rate_limited`) (in memory; a flood guard
sized for ~60 people signing in behind one NAT, ~4 requests each; `/d/<id>` reads have their own 600 a minute,
short-link writes their own 60 an hour on top). Both per-id limits are checked before either is charged, so a refused
request costs nothing; reading the session (`POST /session`) costs none. Why per attestation and a day (G2 review):
each salt is an identity the relayer sends its own `gate.claim` for, and salts are the caller's choice, so the
relayer's per-identity limit does not bound a person; the per-id day bounds one account's share of the relayer's
site-wide day (`RELAYER_DAILY_CAP`, 300) to 24 (8%), so using it up takes 13 X accounts, not one. Honest use: opening
a card signs 1-2 salts, so the day is 12 two-envelope openings (retries of a failed claim reuse the same attestations;
a new sign-in signs again). The relayer's own per-identity limit (6 claims per card per hour) is the tighter one for
retries of a single card.

Pending X sign-ins (`/oauth/start` to the callback, 10 minutes each): at most 100 live per address and 10,000 in all.
An address at its 100 loses its own oldest pending sign-in, never someone else's (that sign-in's return from X goes to
its page as `#error=signin_crowded`), and expired ones are dropped on every start, so fewer than 100 addresses cannot
fill the store and turn everyone's sign-in into `#error=busy` (G2 review); 100 fits a room of ~60 behind one address
signing in within a minute (the per-address minute's design point, below), where 10 did not (G2-F).

Addresses: every per-address limit and bound here keys on the client address from `X-Forwarded-For` (`TRUSTED_PROXY`
only), with an IPv6 address cut to its /64 (`src/http.js` `clientKey`): one IPv6 host holds a whole /64 and could use a
new address for every request. A whole IPv6 network behind one router is then one address, as an IPv4 network behind
one NAT already is; the log's `ip_tag` is of that key.

Networks: `ATTESTOR_NETWORKS` (comma list, default `t,r`; the testnet deploy sets `t`) is what this key signs for; any
other network is 400 `bad_network` (`#error=bad_network` from `/oauth/start`), and `bin/operator-attest.mjs` refuses it
too. Mainnet (`m`) is never signed unless listed, and a mainnet gate gets a freshly made attestor key that never lived on
a testnet box.

Handle lookup (`GET /lookup?handle=`, with `X_BEARER_TOKEN`): X bills $0.010 per user returned, and `X_LOOKUP_CAP_USD`
(default 2) caps a month. Each lookup reserves its cost before it calls X (given back when X returned no user or the
connection was never made; a timeout keeps it), at most 4 calls to X run at once with up to 32 waiting (beyond that 503
`lookup_busy`), each call times out after 5 s (502 `x_lookup_failed`), and the month's spend is kept in
`lookup-spend.json` next to the key, so neither a burst nor a restart passes the cap (G2 review).

## Modes

`ATTESTOR_MODE` is **required** (no default); the bin exits 2 without it. The mode is part of every signature (domain
tag above), and the key service accepts only the tag of the mode it is configured with, so a mock attestation can never
open a card on a real-mode key service, even if a signing key were reused.

- **mock**: `POST /attest` accepts only `x_access_token = "mock:<id>"`; no network. Because anyone can type any id,
  mock refuses to bind anywhere but loopback: the bin exits 2 on a non-loopback `ATTESTOR_HOST`, and `server()` closes
  itself and emits `error` if it finds itself listening elsewhere.
- **real**: the only way to an attestation is `/oauth/callback`, where the token comes from our own code exchange
  (our client id, our PKCE verifier). `POST /attest` is 403: it would trust any bearer token the caller holds, e.g. one
  another X app obtained from the victim.
- **OAuth**: set `X_CLIENT_ID`, `OAUTH_REDIRECT_URI` (must equal the X app's callback, and be on the same host as
  `/oauth/start` so the state cookie comes back), `OAUTH_RETURN_ORIGINS` (allowlist of claim-page origins), and
  `X_CLIENT_SECRET` only for a confidential client (adds HTTP Basic). Without `X_CLIENT_ID` the OAuth routes return 501
  (so real mode without it attests no one).
- **In a container** (real mode): `ATTESTOR_HOST=0.0.0.0` (mock refuses it), `ATTESTOR_KEY_PATH` on a persistent
  volume (the seed is created there on first start, 0600, and reused after), and read the key from the start line
  `attestor (real) on http://0.0.0.0:8787  pubkey=<hex>` or `GET /pubkey`. Without `X_CLIENT_ID` it still starts
  (a warning on stderr) and serves `/pubkey`, `/health` and `/lookup` (503 `lookup_not_configured` until
  `X_BEARER_TOKEN` is set), so it can be deployed before the X app exists. SIGTERM closes the server and exits 0.
- **Under `/api/attestor/` behind a proxy** that strips the prefix (the dev server and the deploy's Envoy both do): set
  `OAUTH_REDIRECT_URI=https://<host>/api/attestor/oauth/callback` and `OAUTH_RETURN_ORIGINS=https://<host>`. The state
  and session cookies use `Path=/` (on a loopback callback the state cookie's `Path` is the browser-facing
  `/api/attestor/oauth/callback`), so they come back even though the attestor itself sees `/oauth/callback`. The proxy must pass `Cookie` / `Set-Cookie`, and `Origin` / `Sec-Fetch-Site` (the session routes refuse a request without the pages' `Origin`).
- **Behind a reverse proxy**: `TRUSTED_PROXY=<ip>[,<ip>]`. `X-Forwarded-For` is read only when the TCP peer is one of
  these, and then only its rightmost entry (the address that proxy saw; one trusted hop). Otherwise the per-IP limit
  keys on the socket peer and the header is ignored. Default: no proxy trusted.

## Mocked / not done

- The tests use a fake X (injected `fetch`). Against the live API: the site's X app exists since 2026-12-04 (the
  deployed `/oauth/start` answers 302 to X's authorize page, checked daily by the live smoke), and the owner opened a
  sealed testnet card through a real X sign-in on the deployed site that day; sessions, sender proofs and kept cards
  have not been through a real X sign-in yet. Endpoint URLs and PKCE parameters checked against docs.x.com on 2026-12-04.
- Signing seed is a dev file (`.dev-data/attestor-key.json`, 0600); production wants a TEE/HSM key.
- OAuth `state` store and rate limits are in memory (single process). One state cookie per browser: starting a second
  sign-in in another tab replaces the first one's cookie, and the first then fails with `state_not_bound_to_browser`.
- ~~A proxy in front of the attestor must pass `Cookie` / `Set-Cookie` through (the web dev server's `/api/attestor/*`
  proxy forwards neither as of 2026-12-04)~~: it forwards both now (web/README).
- The claim page reads the callback fragment; that page is not built here.
- **Shared devices (the trade behind the 30-day session).** Anyone who uses a browser after its owner signed in can open
  that owner's cards with one tap, for 30 days or until "Not you? Sign out" (shown above the button on every card page,
  e2e-tested) or a sign-out anywhere else. That is no wider than X itself: a browser still signed in to x.com lets the
  next person pass X's consent with one tap too. It is wider only where someone signs out of x.com but not of ZecDrop.
  30 days because X re-shows its consent screen on every sign-in, so a shorter session sends returning recipients back
  through it; the risk is a shared or borrowed device. Mitigations in place: one tap, never automatic (a spectator who
  only views a link sends nothing); the account name shown above the button; sign-out everywhere. The sender-side
  sign-in on /s is being narrowed to a short sender-only session (review of A2), since a sender holds a reclaim copy of
  every card they make.
- The sender proof has not been made through a real X sign-in yet: that is the owner's final round, with his own X
  account. Its route, signature
  and the pages around it are tested against the fake X and in the web e2e (mock mode).

## Operator attestations (testnet only) and what they expose

`bin/operator-attest.mjs` signs an attestation for any X id with the attestor key, with no X sign-in. It exists so the
sealed path can be checked live end to end without an X account (`tests/testnet/sealed-open-live.mjs`, and a daily smoke
of the deployed testnet site). It refuses network `m`, but that is a check in the tool, not a limit on the key: **anyone
who can run it can open any card whose gate trusts this key.** It adds no power beyond what reading the key file already
gives (a shell on the attestor host can sign anything with the key), but it makes that power one command.

Rules that follow, before any mainnet gate exists:
- The mainnet gate gets its own attestor key, never this testnet key (the attestation message names the network, and the
  gate checks the key it holds, so a separate key keeps testnet operator signatures worthless on mainnet).
- The mainnet attestor image ships without `bin/operator-attest.mjs`: `deploy/Dockerfile.service` deletes it unless the
  build sets `OPERATOR_TOOLS=1`, which only the testnet compose file does. The host gives no shell to anything else.
- Misuse checks (`test/operator-attest.test.mjs`): network `m`, a missing or malformed id, salt or key, and a key of the
  wrong length are refused with exit 2 and nothing signed; a `t` attestation names `zcard:v1:t:` identities, which the
  gate's `check_identity` requires, so it can never open a mainnet card even under a gate holding the same key.
