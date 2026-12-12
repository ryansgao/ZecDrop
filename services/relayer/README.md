# services/relayer — sends the NEAR gate claim and pays its gas

The claim page cannot pay NEAR gas, so on networks `t` and `m` it hands the gate's `claim` arguments to this service.
The relayer checks the claim the way the gate would, sends `gate.claim(identity, expiry, attestation, app_public_key)`
from its own account (300 Tgas, no deposit), waits for the executed outcome (EXECUTED_OPTIMISTIC, since 2026-12-11), including the MPC network's answer through
the signer's yield/resume callback, and returns the signer's `{ big_y, big_c }` (FORMAT-v1 sections 3.1 and 4,
`docs/NEAR.md`). It never sees `a`, `d` or the card. The response is public on chain anyway; only the holder of `a`
can unmask it.

Plain Node 24 ESM, `node:http`, same patterns as `services/keyservice` and `services/attestor` (error shape, limits,
`TRUSTED_PROXY`). Dependencies pinned: `near-api-js` 7.5.3 (the maintained NEAR JS client; v7 folds the old
`@near-js/*` packages into one), `@noble/curves` / `@noble/hashes` 2.4.0, `@scure/base` 2.4.0.

```
npm install
npm test                                           # 52 tests, offline (see "Tests")
RELAYER_BACKEND=mock ATTESTOR_PUBKEY=<hex> npm start                   # dev, loopback only, port 8789
RELAYER_BACKEND=near GATE_ACCOUNT_ID=zcard-gate-fd10ef.testnet \
  RELAYER_ACCOUNT_ID=zcard-claim-fd10ef.testnet RELAYER_KEY_PATH=<key file> npm start
```

## Endpoints

All binary values are lowercase hex. Errors are `{ "error": "<code>" }`, plus `tx` when a transaction was sent.

| Method | Path | Body / reply |
|---|---|---|
| POST | `/claim` | `{ identity, expiry, attestation, app_public_key }` → `{ big_y, big_c, tx }`. `big_y`, `big_c` are NEAR `bls12381g1:<base58>` strings (pass them to `packages/seal` `ckdUnmask`); `tx` is the NEAR transaction hash (`mock-<hex>` on the mock) |
| GET | `/config` | `{ gate, signer, domain_id, network, attestor_public_key }`, read from the gate's `config` view; the mock adds `mpk` |
| GET | `/health` | `{ ok, backend, gate, network }` |

`/config` is for operators and tests. **Pages must not take `GATE` or `MPK` from it**: they are pinned in code
(`packages/seal` `NEAR_CKD` and the page's constants), because whoever controls them controls who can open a card.
Only the dev mock's own `mpk` comes from here.

### Checks before any gas (both backends)

In this order; a request that fails one never reaches NEAR, so it costs us nothing:

| Check | Error |
|---|---|
| per-IP limit (120 / min, a flood guard sized for ~60 claimers behind one NAT; gas is bounded by the rows below; behind a proxy, the client from `X-Forwarded-For` only if the peer is in `TRUSTED_PROXY`; an IPv6 client counts by its /64, `src/http.js` `clientKey`) | 429 `rate_limited` |
| JSON body, `content-type: application/json`, at most 4 KiB | 415, 400 `invalid_json`, 413 `body_too_large` |
| `identity` is exactly `zcard:v1:<gate network>:x:<64 lowercase hex>` (77 chars) | 400 `bad_identity` |
| `attestation` 64 bytes, `app_public_key` 144 bytes, lowercase hex | 400 `bad_attestation`, `bad_app_public_key` |
| `expiry` an integer, more than 5 s in the future, at most `max_expiry_ahead_s` (600) ahead | 400 `bad_expiry`, 401 `attestation_expired`, `attestation_ttl_too_long` |
| attestation verifies, strict RFC 8032, against the gate's attestor key with tag `real` (mock: `ATTESTOR_MODE`) | 401 `bad_attestation` |
| `app_public_key` = a·G1 ‖ a·G2: both valid subgroup points, same scalar (pairing check) | 400 `bad_app_public_key` |
| a repeat of a claim already sent (same `identity`, `expiry`, `app_public_key`): no new transaction | the first request's reply, success or error |
| per-identity limit (6 / h; the identity is one X account's identity for one card), counted only on the first sight of a valid attestation | 429 `identity_rate_limited` with `retry_after_s` (seconds until its hour resets) |
| global cap, `RELAYER_DAILY_CAP` claims per 24 h (default 300), counted only after all checks (a refusal here does not charge the identity) | 429 `daily_cap_reached` |

Why 6 an hour for one account on one card: a recipient opens a card once, sometimes again after closing the tab or when
a proof expired, and every open sends one `gate.claim` the relayer pays gas for; 6 leaves room for those retries and
bounds what one card can cost in an hour. The account-wide bounds are the attestor's (20 proofs an hour, 24 a day per X
account) and the daily cap above. Counted on 2026-12-12: one run of the daily live check opens its card twice (the
edited copy and the real link), so at most three runs fit in one window; the owner's final review opens each of its
cards at most twice. The two never share an identity (a different account and different cards).

Limits are in memory and reset on restart.

**Replays.** Every `gate.claim` argument is public on NEAR once the first transaction lands, so anyone could re-post
a real claim body until it expires, spending our gas and the victim's per-identity quota. The relayer sends each
claim tuple at most once: a repeat while the first is in flight or after it settled gets the same reply (harmless:
only the holder of `a` can unmask it) and counts against no limit. An error that came with a `tx` (a transaction was
sent, or may still land) is kept the same way; an error before any transaction (`near_unavailable`, `near_rejected`,
`relayer_unfunded`, a `near_timeout` with no `tx`) is forgotten, so the claimant can retry the same body, and its
per-identity and daily counts are given back: an outage does not use up anyone's hour or the site's day while no
claim was sent. Entries go when the attestation expires.

### Errors after sending (near backend)

| Gate panic / condition | Error |
|---|---|
| `attestation expired` | 401 `attestation_expired` |
| `attestation expiry too far ahead` | 401 `attestation_ttl_too_long` |
| `attestation signature is not valid`, bad attestation hex | 401 / 400 `bad_attestation` |
| `identity must be …` | 400 `bad_identity` |
| `app_public_key must be …` | 400 `bad_app_public_key` |
| `attach at least 50 Tgas` | 500 `gas_too_low` (a relayer bug) |
| any other contract failure (e.g. inside `v1.signer`) | 502 `ckd_failed` |
| other transaction failure, bad return value | 502 `near_failed`, `near_bad_response` |
| RPC refused the transaction / RPC unreachable | 502 `near_rejected` / `near_unavailable` |
| relayer account out of balance or allowance, key removed | 503 `relayer_unfunded` |
| not executed within 60 s of submission, or the whole claim (queue wait included) past its 80 s budget | 504 `near_timeout` (with `tx`: it may still land; the same body gets the same error, a fresh sign-in sends a new claim. Without `tx`: the budget ran out before sending, nothing was sent) |

The 80 s claim budget (`claimBudgetMs`) stays under the edge proxy's 90 s route timeout for `/api/near/`
(`deploy/envoy.yaml`), so the page always gets the relayer's own `near_timeout`, never the proxy's bodyless 504.
Change the two together.

## How the near backend sends

- **Start-up.** Reads the gate's `config` view; the gate is the source of truth for the attestor key, network, signer
  and domain. It refuses to start if it cannot, if the gate's tag is not `zcard-attest-v1:real`, if the RPC's chain
  does not match the gate's network, or if the relayer key is not a **function-call key with receiver = the gate and
  methods = `["claim"]`** (a stolen relayer key can then only send claims, up to its allowance).
- **Attestor key rotation.** The testnet gate can change its attestor key (`set_attestor_public_key`). The relayer
  re-reads the config every `RELAYER_CONFIG_REFRESH_S` (300 s), and a failed signature check re-reads it at most once
  a minute, so a rotation takes effect without a restart. A change of signer, domain or network is refused (restart
  after review).
- **Nonces.** One queue for all sends: reserve nonce+1, sign, submit with `wait_until: INCLUDED`. So transaction n is
  in a block before n+1 is signed; concurrent claims never collide or overtake each other. Only inclusion (about one
  block) is serialised; waiting for the outcome is not. `InvalidNonce` (the key was used elsewhere) refetches the nonce and
  re-signs, up to 3 times; the refused transaction never executed. A submit that times out keeps its nonce (gaps are
  allowed) and goes on to the outcome poll.
- **Errors through `FailoverRpcProvider`.** It tries every URL, then throws one `FailoverRpcError` holding each URL's
  error, so the backend unwraps it (`rpcCause`) before deciding: a timeout from any URL means "may still land" (never
  re-sign), otherwise the first typed RPC error (`InvalidNonce`, `NotEnoughBalance`, allowance, removed key) decides.
- **Executed, not final (since 2026-12-11, BACKLOG C2).** The MPC network answers about 6 blocks after the claim,
  through a yield/resume callback, so a plain `send_tx` wait can time out. The relayer polls `tx` with
  `wait_until: EXECUTED_OPTIMISTIC` until it reports a `SuccessValue` or `Failure` with every receipt executed,
  retrying `TIMEOUT_ERROR`, `UNKNOWN_TRANSACTION` and transport errors, bounded at 60 s. Waiting for FINAL cost ~1-2 s
  per claim and protects nothing here: the claim page accepts the answer only if e(d, G2) = e(Q, MPK) under the pinned
  master key, and d = msk·H(identity) is the same on any retry, so a reverted block can neither forge nor change a key.
  What `EXECUTED_OPTIMISTIC` means (NEAR RPC `TxExecutionStatus`, docs.near.org "Transaction" RPC reference): every
  receipt of the transaction has executed in an optimistic block that may not be final yet. The MPC answer arrives in
  the yield callback receipt (live tx `Ha1ifWUX…`: transaction → gate → `v1.signer-prod` → callback, the only receipt
  holding `{big_y, big_c}`); until that runs the top-level status is `Started`, and `isFinal` polls on until a
  `SuccessValue` or `Failure` object appears. If that optimistic block were later dropped:
  - nothing is "marked claimed": `gate.claim` takes `&self` and writes no state, and the relayer keeps no per-card state
    beyond its replay cache of the reply;
  - a "second release" gives the same d to the same attested requester (d = msk·H(identity) is fixed; the answer is
    masked to the requester's one-time app key), so it reveals nothing new;
  - an optimistic Failure that the canonical chain would have turned into success shows the user a key-network error;
    a fresh sign-in retries, costing one of the 6 claims per identity per hour. Money and the seal are never at risk.
  None of this depends on the network, so it holds on mainnet too: no step trusts the answer before the page's own
  pairing check, and the gate has no claim marker to revert. Checked by an independent review of 16b40d7 (2026-12-11)
  against the gate source and the live receipts.
  New transactions reuse a final block hash for up to 60 s (one RPC less per claim). Measured live 2026-12-11 before
  the change: submit 1.8-2.5 s, FINAL 5.8-6.7 s, whole key release 8.5-9.2 s seen from the page.
- **RPC.** `NEAR_RPC_URL` is a comma list tried in order (`FailoverRpcProvider`). Default, checked live 2026-12-04:
  `https://rpc.testnet.fastnear.com` (FastNEAR, listed public endpoint; ~0.4 s), then `https://near-testnet.drpc.org`
  (~1 s). `https://rpc.testnet.near.org` still answers (~4 s) but is no longer in NEAR's provider list
  (`docs.near.org/api/rpc/providers`); NEAR's own free tier is marked "severely rate limited".

## Environment

| Variable | Backend | Default | Meaning |
|---|---|---|---|
| `RELAYER_BACKEND` | all | **required** | `near` or `mock` |
| `RELAYER_PORT`, `RELAYER_HOST` | all | `8789`, `127.0.0.1` | listen address (`0.0.0.0` in a container; never for mock) |
| `RELAYER_DAILY_CAP` | all | `300` | claims per 24 h, all callers |
| `TRUSTED_PROXY` | all | none | comma list of proxy IPs; `X-Forwarded-For` (rightmost) is read only from these peers |
| `ALLOWED_ORIGINS` | all | none (near), `*` (mock) | CORS; the pages call `/api/near/*` same-origin, so production needs none |
| `GATE_ACCOUNT_ID` | near | **required** | the gate contract, e.g. `zcard-gate-fd10ef.testnet` |
| `RELAYER_ACCOUNT_ID` | near | **required** | the account that signs and pays, e.g. `zcard-claim-fd10ef.testnet` |
| `RELAYER_KEY_PATH` | near | **required** | file with the function-call key: `ed25519:<base58>`, or near-cli JSON `{ "private_key" }`; mode 0600 |
| `NEAR_RPC_URL` | near | see above | comma list of RPC URLs |
| `RELAYER_CONFIG_REFRESH_S` | near | `300` | re-read the gate config |
| `RELAYER_ALLOW_FULL_ACCESS_KEY` | near | unset | `1` accepts a full-access key (testing only) |
| `ATTESTOR_PUBKEY` | mock | **required** | hex Ed25519 key of the (mock) attestor |
| `ATTESTOR_MODE` | mock | `mock` | attestation tag the mock gate accepts |
| `MOCK_GATE_ACCOUNT_ID` | mock | `zcard-gate-dev.test` | the dev gate name in `app_id` (the dev page must seal with the same) |
| `MOCK_NETWORK` | mock | `t` | identities the mock gate accepts |
| `RELAYER_MSK_PATH` | mock | `./.dev-data/msk.json` | dev master secret (created 0600, gitignored) |

### Relayer key (testnet)

```
node scripts/new-key.mjs <path>                                 # writes the key file (0600), prints the public key
contracts/gate/scripts/add-relayer-key.sh <public key> [NEAR]   # adds it as a function-call key: gate, claim only
```

The allowance caps what the key can spend. A claim attaches 300 Tgas; the allowance is charged for attached gas, so
size it for many claims (the live claims burnt about 0.0019 NEAR each) and watch `relayer_unfunded`.

## Mock backend (dev and e2e)

Emulates the gate plus the MPC network with a local `msk`: the gate's checks (identity for its network, expiry,
attestation under `ATTESTOR_MODE`), then `Q = nearHashToG1(mockMPK, MOCK_GATE_ACCOUNT_ID)(identity)`, `y` random,
`Y = y·G1`, `C = msk·Q + y·pk1`, the same JSON shape. It binds to loopback only (the start-up and the server both
refuse anything else). Its MPK is in `GET /config` as `mpk`; a dev page may take the MPK and gate from there, a
production page never.

## Tests

`npm test` is offline:

- `test/near-backend.test.mjs`: an injected fake provider. Start-up config and key checks, the exact transaction
  (method, args, 300 Tgas, no deposit), gate panics → error codes, timeout then the executed outcome, the 60 s bound, 8 concurrent
  claims (one submit at a time, nonces 101…108), `InvalidNonce` recovery, transport and funding errors, key rotation;
  the same through a real `FailoverRpcProvider` (its wrapped errors: `InvalidNonce`, balance, allowance, removed key,
  send timeout).
- `test/bin-near.test.mjs`: `bin/relayer.mjs` with `RELAYER_BACKEND=near` against a local fake JSON-RPC node, so the
  real `near-api-js` client and failover are exercised; nearcore's `INVALID_TRANSACTION` replies (`InvalidNonce` →
  re-sign, `NotEnoughBalance` → `relayer_unfunded`); refusal of a full-access key and of an RPC on the wrong chain.
- `test/server.test.mjs`: every pre-check before the backend, limits, replays (one backend call, no quota used),
  `TRUSTED_PROXY`, CORS, rotation re-check.
- `test/seal-e2e.test.mjs`: the mock backend end to end with `packages/seal` (built `dist/`; skipped if absent):
  seal → `ckdAppKey` → attestation → `/claim` → `ckdUnmask` → `ckdCheckKey` against `nearHashToG1(mockMPK, devGate)`
  → `openEnvelope`; byte agreement with `packages/seal`; the real testnet vector passes the pre-checks.

**Live (opt-in, not in `npm test`; sends one real claim and spends gas):**

```
ATTESTOR_KEY_PATH=<gate's TEST attestor key JSON {"sk"}> GATE_ACCOUNT_ID=zcard-gate-fd10ef.testnet \
  RELAYER_ACCOUNT_ID=zcard-claim-fd10ef.testnet RELAYER_KEY_PATH=<key file> npm run live-testnet
# or against a running relayer: RELAYER_URL=http://127.0.0.1:8789 ATTESTOR_KEY_PATH=... npm run live-testnet
```

It seals a card with the pinned testnet MPK, claims through the relayer, unmasks, runs the pairing check and opens
the envelope. Prints a JSON summary; exit 0 = ok. Run 2026-12-04 through `bin/relayer.mjs` (NEAR backend, the default
two RPC URLs, a function-call key on `zcard-claim-fd10ef.testnet`): ok in 10.5 s, tx `FiotpzmF…` (`docs/NEAR.md`).
