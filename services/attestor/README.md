# services/attestor — "signed in to X as #id" checker

FORMAT-v1 §5. Proves which numeric X id signed in, recomputes the card identity from `x_id + salt + network`,
and Ed25519-signs `utf8("zcard-attest-v1:<mode>") ‖ 0x00 ‖ utf8(identity) ‖ app_pk[32] ‖ u64_be(expiry)` — the exact
bytes the key service verifies (`<mode>` = `mock` or `real`, see Modes). Holds no keys to funds. Plain Node 24 ESM,
`node:http`, @noble/curves + @noble/hashes 2.4.0 (pinned).

```
npm install
npm test                                   # 15 tests: mock, real-mode lockout, OAuth PKCE + state cookie, mode tag,
                                           # bind guard, X id < 2^64, trusted proxy, rate limits
ATTESTOR_MODE=mock npm start               # 127.0.0.1:8787; or `node ../dev.mjs` for attestor + keyservice
```

## Endpoints

| Endpoint | Does |
|---|---|
| `GET /pubkey` | `{ pubkey, mode }` — hex Ed25519 key; give it to the key service as `ATTESTOR_PUBKEY` |
| `POST /attest { x_access_token, x_id, salt, network, app_pk }` | **Mock mode only** (real mode: 403 `attest_disabled_in_real_mode`). → `{ identity, attestation, expiry }`. `salt` 16 B hex, `network` `m`/`t`/`r`, `app_pk` 32 B hex, `x_id` decimal < 2^64. 403 `x_id_mismatch` when the token is for someone else |
| `GET /oauth/start?return_to=&app_pk=&network=&salts=<hex>[,<hex>]` | 302 to `https://x.com/i/oauth2/authorize` (PKCE S256, scopes `users.read tweet.read`, one-time `state`, 10 min) and sets cookie `zcard_oauth_state = base64url(SHA-256(state))`: `HttpOnly; SameSite=Lax; Secure; Path=<OAUTH_REDIRECT_URI path>; Max-Age=600` (`Secure` dropped only when the redirect URI is on loopback) |
| `GET /oauth/callback?code=&state=` | requires that cookie to match H(state) (else 400 `state_not_bound_to_browser`, nothing consumed, no code exchange), exchanges the code at `https://api.x.com/2/oauth2/token`, calls `/2/users/me` with that token, attests each salt (recipient and sender envelopes), revokes the token, clears the cookie, 302 to `return_to#x_id=&expiry=&i0=&a0=[&i1=&a1=]`. The X token never reaches the browser |

Expiry is now + 300 s. Rate limits: 20 attestations per X id per hour, 60 requests per IP per minute (in memory).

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
- **Behind a reverse proxy**: `TRUSTED_PROXY=<ip>[,<ip>]`. `X-Forwarded-For` is read only when the TCP peer is one of
  these, and then only its rightmost entry (the address that proxy saw; one trusted hop). Otherwise the per-IP limit
  keys on the socket peer and the header is ignored. Default: no proxy trusted.

## Mocked / not done

- Tested against a fake X (injected `fetch`), never against the live API: no X app exists yet. Endpoint URLs and PKCE
  parameters checked against docs.x.com on 2026-12-04.
- Signing seed is a dev file (`.dev-data/attestor-key.json`, 0600); production wants a TEE/HSM key.
- OAuth `state` store and rate limits are in memory (single process). One state cookie per browser: starting a second
  sign-in in another tab replaces the first one's cookie, and the first then fails with `state_not_bound_to_browser`.
- A proxy in front of the attestor must pass `Cookie` / `Set-Cookie` through (the web dev server's `/api/attestor/*`
  proxy forwards neither as of 2026-12-04; it only runs mock mode, which does not use OAuth).
- The claim page reads the callback fragment; that page is not built here.
