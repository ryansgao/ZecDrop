# ZecDrop backlog — to "finished" (agent-facing, started 2026-12-11)

Owner: the ZecDrop build lead. Inputs: the four points of the
2026-12-11 feedback round (local notes), `STATUS.md`, the open items it lists. Each item: id, outcome, check that
proves it, state. States: `todo` · `doing` · `done <date> <evidence>` · `deferred <reason>`.

## Definition of finished

ZecDrop is finished (for the one review round at the end) when all of these hold:

1. Every item below is `done`, or `deferred` with a reason a reader can check (mainnet items are deferred by project
   rule until the near/mpc maintainers sign off).
2. Every user flow passes a **live test on public testnet through the deployed site** (Zcash testnet + NEAR testnet),
   run by a script in this repo, with real X sign-in (a test X account) where the flow has it:
   send sealed to @handle → claim (send to address · pass it on) · reclaim by the sender · send by message · reply bot.
3. Each failure path in F1–F8 shows a tested, plain message and leaves no money stuck.
4. Unit, e2e and regtest suites pass; the deployed site serves the committed build.
5. `README.md`, `STATUS.md`, `docs/FORMAT-*.md`, `deploy/README.md` describe what is deployed.
6. An agent that did not build it re-ran checks 2–4 and found them passing.
7. One hand-over page for the owner: what to try, in order, on his phone and Mac.

## A. Correctness and trust of what the page shows

| id | outcome | check | state |
|---|---|---|---|
| A1 | Nothing the claim page shows as fact comes from editable link fields. Sealed link v=2: the envelope's AEAD binds `n`, `h`, `a`, `from`; any edit makes the card refuse to open ("this link was changed"). Before sign-in, amount/sender are shown as "the link says…, checked when you sign in". After opening, the page scans the card and shows the **on-chain** balance as the amount; a mismatch with the stated amount is called out. Bearer (gift) links: amount from the chain, not from `amount=`. v=1 links still open, with their fields marked unchecked. | seal tests (tamper each field → decrypt-failed); web unit + e2e (edited `a` refused; on-chain amount shown); live testnet claim | done 2026-12-11: commits 4635a9d, 07a93fd + race fix; suites green; live amount check passed; independent review (2 important findings fixed, re-review pass). Live on the sealed path 2026-12-11 (`tests/testnet/sealed-open-live.mjs`, commit 8ab2719): a v=2 card sealed on zecdrop.ships.sh/s to a made-up X id, funded 0.0101 TAZ, opened with a testnet operator attestation standing in for X's sign-in (the X leg itself is covered by the OAuth tests and the live redirect check): the copy with `a=` edited was refused after the key release (relayer 200, "this link was changed"), the unedited link opened and the Amount row read 1010000 zats from the chain. Repeated daily by the G1 smoke |
| A2 | Sender identity verified: when the sender signs in with X on `/s` (optional, recommended), the attestor signs (sender X id, hash of the envelopes and fields); the claim page shows "sent by @alice, checked with X" **before** the recipient signs in. Strongest anti-phishing signal available. | attestor + web tests; live: sealed drop sent by the test X account shows the verified sender | built 2026-12-11 on branch `a2-sender`, live check needs a working X account (the test X account is suspended). Link key `p` = `<x id>.<sign-in time>.<Ed25519 sig>` over `zecdrop-sender-v1:<mode>`, id, handle (= `from`), time and SHA-256 of every other link key (FORMAT §2.1); `POST /session/sender` signs for the session's own id and handle; `/oauth/start?signin=1` signs a sender in with no card. ~~The claim page checks it against the gate's attestor key (via `/api/near/config`, gate name must match the pinned one)~~ The claim page checks it against the attestor key pinned in `web/js/near-constants.js` (review fix: the relayer's `/config` is a cross-check only, so a hostile relayer cannot grant the label) and shows "@handle — checked with X" (lowercased) before sign-in; anything else falls back to "the link says". The send page's sign-in is a 1-hour sender session that `/session/attest` refuses, so it can never open a card (review fix), and the page says so. Links grow by 120 characters (562 → 682 with a reclaim copy). Tests: seal 58 (vector cross-checked with OpenSSL Ed25519), attestor 46, web unit 30, e2e 27 + 1 skipped |
| A3 | Shorter, less scary links. Options weighed on data: drop the sender envelope unless asked, a short path `/d/<id>` whose server copy is only the public envelope (integrity from A1's AEAD, availability is the cost), base encoding. | link length before/after; tamper test on the short path | todo |
| A4 | X link-preview card names sender and amount (needs a path the server can see, so A3; authenticity from A2). | X card validator / a real post from a test account | todo |
| A5 | Own domain instead of `*.ships.sh` (needs the owner: a domain purchase). | site served on it; X callback moved | todo (ask, batched) |

## B. X sign-in friction (research: `docs/research/x-signin-2026-12.md`)

| id | outcome | check | state |
|---|---|---|---|
| B1 | Scope stays `users.read tweet.read` (research: X staff, 2026-10-15, `/2/users/me` needs both; that is the minimum and X's consent wording for it is fixed). Never `offline.access` or write/DM scopes. App profile in X's console (name without "X", description, website, our own domain once A5 lands). | consent screen screenshot from a working X account (our test X account is suspended, 2026-12-11) | todo |
| B2 | Returning recipients: zero taps. X never skips consent (staff, 2026-04-20), and OAuth 1.0a is off for apps made after ~2026-12-01 (retired for all 2027-03-31). So the attestor keeps its own first-party session after a sign-in: signed, httpOnly, Secure cookie {x_id, expiry} (~30 days); later claims get attestations with no trip to X; page shows "Signed in as @handle · not you?" with sign-out. Rigour = "this browser proved id N within the TTL". | attestor tests (cookie forged/expired/other id refused); e2e: second claim with no redirect | built and deployed, NOT proven live end to end (live so far: the cookie path through the edge; not yet: a real X sign-in, then a second card opened with one tap on the same phone). 2026-12-11: d6e3c70 + review fixes af49bdd, deployed (Worker 7ae6db2e, attestor rebuilt). **One tap, not zero**: "Open the card as @handle", no trip to X. Auto-open was built and dropped after review: each try is a NEAR claim recording H(X id, card salt) on chain, which anyone holding the link can test, so a signed-in visitor who is not the recipient would leak that they looked; a page elsewhere could also burn the account's quota. State cookie is `__Host-` (a sibling *.ships.sh could otherwise plant a session); sign-out ends every session of that id on every browser (cutoff file next to the key). Attestor 37 tests, e2e 24; independent re-review PASS. Live: session route answers the site's Origin through the Worker and refuses a sibling's. Live, 2026-12-11: the sign-in state cookie reaches the browser through the edge with its `__Host-` prefix intact (checked daily by `sealed-live.mjs`); the session cookie is set the same way by the callback. **Not yet exercised: a real X sign-in on the deployed site setting the session, then a second card opened with one tap** (the test X account is suspended; run it once the appeal clears, or in the owner's evaluation round) Zero taps would need a recipient hint in the link (a v=3 format change); weigh with A3. 2026-12-11 research (`docs/research/x-proof-and-walletless-2026-12.md` §1): no outside mechanism removes the tap (zkTLS, embedded-wallet logins, FedCM/One Tap, zk-email all checked); the hint is the only zero-tap route, and it must be a keyed hash of the id, never the plain id |
| B3 | Before the button: what X's screen will say and why (smallest read permission; we read only the numeric id once, revoke the token at once, can never post/DM/follow); inside X's in-app viewer, "X will ask you to sign in once in this window". | e2e copy check | built and deployed, NOT proven live (X's real consent screen not seen beside it). 2026-12-11: d6e3c70; copy checked in e2e (explainer, in-app viewer line); deployed; X's real consent screen not yet seen next to it (same blocker as B2) |
| B4 | Notice the day X's iOS app takes over OAuth authorize: then "Sign in with X" from a browser opens the signed-in X app (one tap, no password). The daily smoke (G1) re-fetches `https://x.com/.well-known/apple-app-site-association` and reports when a production app id (`8248RGMF2D.com.atebits.Tweetie2`, `N66CZ3Y3BX.com.twitter.*`) lists `/i/oauth2/authorize` without `exclude`. 2026-12-11: only the internal dogfood build claims it. | smoke check unit test on a saved copy of the file with and without the entry; first scheduled run observed | todo |
| B5 | zkTLS proofs of an X session (Reclaim, TLSNotary, zkPass, Opacity, Primus) and embedded-wallet X logins (Privy, Dynamic, Web3Auth) as the sign-in. | research `docs/research/x-proof-and-walletless-2026-12.md` §1.2-1.4 | deferred: rejected 2026-12-11. zkTLS needs an extension, an app/App Clip or a fresh X sign-in in a remote browser (more taps than OAuth, not in X's viewer), adds a notary to trust, and stock X proofs reveal the handle, not the numeric id; if ever adopted, the attestor verifies it and the gate stays unchanged. Embedded wallets run the same X OAuth consent and cannot hold shielded ZEC (no Pallas keys); Web3Auth paused after a key-exposure incident 2026-11-06. Re-open only if a provider proves the numeric id on a phone with no new sign-in |

## C. The wait after sign-in (point 3)

| id | outcome | check | state |
|---|---|---|---|
| C1 | Each leg measured on live testnet: X redirect, attestor, relayer → gate → MPC, unmask, card module load, scan, prove, broadcast. | timings table in STATUS | done 2026-12-11: STATUS "Where the wait goes", measured live with `tests/testnet/sealed-open-live.mjs` and the relayer's submit/executed logs, before and after C2. The X redirect itself is not timed (no working test X account) |
| C2 | Cut it: load WASM and connect to the light-wallet server during sign-in; scan right after opening (A1 does this); prefetch compact blocks from the birthday while the key is released if the engine allows. | C1 rerun, before/after | done 2026-12-11: 16b40d7 (relayer returns the executed MPC answer, not the final one; block hash reused 60 s; page loads the card module and engine while the key is released) + d9d9175. Live after deploy: key release 6.1-7.1 s (before 8.5-9.2 s), sign-in return → card open 7.2-8.3 s (before ~9-10 s). Independent reviews PASS (soundness of executed-not-final written in the relayer README). Prefetching compact blocks during the release: not done, the scan after opening already takes ~2 s with a birthday a few blocks behind the tip |
| C3 | Design the wait on data: staged honest progress with a short animation; optimistic success only if measured failure is rare and the failure state is handled. | e2e of each stage; live run | done 2026-12-11: three honest stages (check sign-in, key release with a bar sized to the measured 7-10 s, open), each failure marks the step that failed (e2e: relayer error → key step, wrong account → last step, ended session → steps cleared); no optimistic success, since the page cannot know the card opens until the key arrives. Live: same flow on zecdrop.ships.sh, no CSP problems |

## D. Wallets and people with no wallet (research: `docs/research/wallets-2026-12.md`)

| id | outcome | check | state |
|---|---|---|---|
| D1 | Claim page lists wallets that work today (research 2026-12-11): paste the link: Zodl only (Vizor's gift.zodl.com support unmerged; Zipher beta, Ironwood unclear). Send to my address: Zodl, Vizor, Zingo, Zkool, Cake Wallet, Edge (seen paying into Ironwood 2026-12-08); Unstoppable, Keystone, Gemini weaker evidence. Not listed: Trust, Exodus, Coinbase, Kraken, Binance (transparent only), Brave, Ledger, YWallet, Nighthawk. 2026-12-11 (x-proof-and-walletless §2.2): Zillions (browser app + Keychain extension, audited 2026-11, Ironwood) is a desktop candidate for "send to my address", not yet checked against our address rule; its ZIP 324 payment links are planned, re-check for paste-the-link when they ship. | e2e copy | done 2026-12-11: b37adb1, 'Which wallets can take it?' on the claim page (e2e copy check); deployed |
| D2 | Address check accepts only a unified address with an Orchard receiver on the card's network; refuses transparent, TEX, Sapling-only, Sprout, wrong network, each with a reason and the workaround (claim into Zodl, then send/unshield from there). | engine/unit tests with real addresses | done 2026-12-11: b37adb1, engine refusal per kind with the way out; engine test with real encoded addresses (UA with/without Orchard, P2PKH, P2SH, TEX, Sapling, other networks, Sprout-looking), WASM 5, e2e; deployed |
| D3 | No-wallet onboarding: Zodl (only wallet that redeems our links), store links, come back to the same card. | e2e | done 2026-12-11: b37adb1, Zodl store links (from zodl.com) under 'Put it in Zodl' (e2e); coming back to the same card = one tap with the B2 session |
| D4 | "Keep it with my X account" (research `docs/research/x-proof-and-walletless-2026-12.md` §2.2 E), replacing the undecided "keep it in this browser": after opening, the page sweeps the card into a fresh card sealed **only** to the signed-in id (no sender envelope, so the sender can no longer reclaim it) and sends its sealed fields (`n`, `h`, `r`; never the secret) to the attestor, which stores them under HMAC(server key, id); only a session of that id can list them. "Your kept cards" on any device: sign in with X (or the B2 session), list, open one with one tap, then send to an address or pass it on. Browser storage and a "copy your keep link" button are backups, not the store. Works in X's in-app viewer (no passkeys needed). No new cryptography, no FORMAT change to the link. | attestor tests (store/list only for the session's id; another id or no session refused; no secret ever accepted); e2e: keep → sign out → sign in on a fresh browser → kept card listed and opens; sender's reclaim of the original fails after the sweep; live testnet run | todo |
| D5 | Claim through the real Zodl app (paste link). | needs a device: hand-over page item if no emulator works | todo |

## E. Sender side and distribution

| id | outcome | check | state |
|---|---|---|---|
| E1 | Reply bot `@zecdrop` live on its own X account, replying with a prefilled send link. Needs a working X account (our test X account is suspended, 2026-12-11) and API credit: a bot post with a link costs $0.20 (vs $0.015 without; research). | live mention → reply | todo (blocked: account) |
| E2 | Funding is easy: send page shows a ZIP 321 request/QR for face value + fee reserve, and confirms when the card is funded. | e2e + live | todo |
| E3 | Phone probe of X's in-app viewer on real devices. | hand-over page item | todo |

## F. Failure paths (each: tested message, no stuck money)

F1 relayer down or rate-limited · F2 MPC slow / timeout · F3 light-wallet server down · F4 card already claimed ·
F5 funding not yet confirmed · F6 sender/recipient race · F7 tab closed mid-claim (resume from the same card) ·
F8 attestation expired / sign-in cancelled. State: todo (some already handled in `claim.js`; audit first).

| id | outcome | check | state |
|---|---|---|---|
| F1a | A room behind one NAT (hackathon, campus wifi) is not locked out by per-IP limits. | edge tests with default limits | done 2026-12-11: per-IP limits are flood guards only, never the cost guard (gas: attestation + 6/h per identity + daily cap 300; attestations: 20/h per X id; paid X lookups: monthly cap + 24 h cache). Relayer 10 → 120/min (1-2 claims per person: ~60 people a minute), attestor 60 → 240/min (~4 requests per person). Tests: 15 claimers × 2 claims from one IP pass and the 121st request is refused; 240 attestor requests pass, the 241st is refused. Trade-off kept: the testnet daily cap (300 claims) is the ceiling for a large event; raise `RELAYER_DAILY_CAP` before one |

## G. Robustness and ops

| id | outcome | check | state |
|---|---|---|---|
| G1 | Daily live smoke of the deployed testnet site (our own site only), failures reported to the maintainer automatically. | first run observed firing | built 2026-12-11: a daily scheduled run of `tests/testnet/smoke.mjs` (`sealed-live.mjs`, then `sealed-open-live.mjs --card <smoke card>`) (a dedicated funded card, not swept); a failed check reports itself to the maintainer. First run by hand green (9 checks, open 31 s); run by the scheduler 2026-12-11 09:13Z: green, 29 s |
| G2 | Independent security review of seal v2, attestor, relayer limits. | review findings closed | todo |
| G3 | Docs current (README for users, FORMAT, deploy runbook). | definition of finished item 5 | todo |

## Deferred by rule

- Mainnet: near/mpc maintainers' sign-off on CKD-as-IBE, then lock the gate (no full-access key, no upgrade), per-card
  caps. Project rule; ask the owner before any real-money step.
- David's repo (davidzech27/x.com-zec): paused by the owner.
