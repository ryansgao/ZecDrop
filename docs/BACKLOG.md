# ZecDrop backlog — to "finished" (agent-facing, started 2026-12-11)

Owner: the ZecDrop lead session (brain Plan task `zecdrop-build-to-finished`). Inputs: the four points of the
2026-12-11 feedback round (local notes), `STATUS.md`, the open items it lists. Each item: id, outcome, check that
proves it, state. States: `todo` · `doing` · `done <date> <evidence>` · `deferred <reason>`.

## Definition of finished

ZecDrop is finished (for the one review round at the end) when all of these hold:

1. Every item below is `done`, or `deferred` with a reason a reader can check (mainnet items are deferred by project
   rule until the near/mpc maintainers sign off).
2. Every user flow passes a **live test on public testnet through the deployed site** (Zcash testnet + NEAR testnet),
   run by a script in this repo, with real X sign-in (the agents' X account) where the flow has it:
   send sealed to @handle → claim (send to address · pass it on) · reclaim by the sender · send by message · reply bot.
3. Each failure path in F1–F8 shows a tested, plain message and leaves no money stuck.
4. Unit, e2e and regtest suites pass; the deployed site serves the committed build.
5. `README.md`, `STATUS.md`, `docs/FORMAT-*.md`, `deploy/README.md` describe what is deployed.
6. An agent that did not build it re-ran checks 2–4 and found them passing.
7. One hand-over page for Ryan: what to try, in order, on his phone and Mac.

## A. Correctness and trust of what the page shows

| id | outcome | check | state |
|---|---|---|---|
| A1 | Nothing the claim page shows as fact comes from editable link fields. Sealed link v=2: the envelope's AEAD binds `n`, `h`, `a`, `from`; any edit makes the card refuse to open ("this link was changed"). Before sign-in, amount/sender are shown as "the link says…, checked when you sign in". After opening, the page scans the card and shows the **on-chain** balance as the amount; a mismatch with the stated amount is called out. Bearer (gift) links: amount from the chain, not from `amount=`. v=1 links still open, with their fields marked unchecked. | seal tests (tamper each field → decrypt-failed); web unit + e2e (edited `a` refused; on-chain amount shown); live testnet claim | doing |
| A2 | Sender identity verified: when the sender signs in with X on `/s` (optional, recommended), the attestor signs (sender X id, hash of the envelopes and fields); the claim page shows "sent by @alice, checked with X" **before** the recipient signs in. Strongest anti-phishing signal available. | attestor + web tests; live: sealed drop sent by the agents' X account shows the verified sender | todo |
| A3 | Shorter, less scary links. Options weighed on data: drop the sender envelope unless asked, a short path `/d/<id>` whose server copy is only the public envelope (integrity from A1's AEAD, availability is the cost), base encoding. | link length before/after; tamper test on the short path | todo |
| A4 | X link-preview card names sender and amount (needs a path the server can see, so A3; authenticity from A2). | X card validator / a real post from the agents' account | todo |
| A5 | Own domain instead of `*.ships.sh` (needs Ryan: money or a Student Developer Pack domain offer). | site served on it; X callback moved | todo (ask, batched) |

## B. X sign-in friction (research: `docs/research/x-signin-2026-12.md`)

| id | outcome | check | state |
|---|---|---|---|
| B1 | Narrowest scope and the plainest consent screen X allows; app name, description and website set so the screen looks legitimate. | screenshot of the consent screen from the agents' account | todo |
| B2 | Returning users skip the consent step if X allows it (OAuth 1.0a authenticate or OAuth 2.0 re-consent behaviour, per research). | live: second claim by the same account, count taps | todo |
| B3 | The page says, before the button, why sign-in is needed and what is never accessed (no posting, no DMs, nothing stored). | e2e copy check | todo |

## C. The wait after sign-in (point 3)

| id | outcome | check | state |
|---|---|---|---|
| C1 | Each leg measured on live testnet: X redirect, attestor, relayer → gate → MPC, unmask, card module load, scan, prove, broadcast. | timings table in STATUS | todo |
| C2 | Cut it: load WASM and connect to the light-wallet server during sign-in; scan right after opening (A1 does this); prefetch compact blocks from the birthday while the key is released if the engine allows. | C1 rerun, before/after | todo |
| C3 | Design the wait on data: staged honest progress with a short animation; optimistic success only if measured failure is rare and the failure state is handled. | e2e of each stage; live run | todo |

## D. Wallets and people with no wallet (research: `docs/research/wallets-2026-12.md`)

| id | outcome | check | state |
|---|---|---|---|
| D1 | Claim page lists the wallets that work today (paste-link wallets and any wallet with an Ironwood-capable unified address), with per-wallet steps. | e2e copy; addresses from each wallet type accepted/refused correctly | todo |
| D2 | Address check accepts every receivable address type and refuses the rest with a reason (transparent-only, Sapling-only, wrong network). | engine/unit tests with real addresses | todo |
| D3 | No-wallet onboarding: recommend one wallet (likely Zodl), store links, come back to the same card. | e2e | todo |
| D4 | "Keep it in this browser": hold the card without any wallet, spend or pass it on later; works in X's in-app viewer (no passkeys there). Design first. | e2e + live testnet | todo |
| D5 | Claim through the real Zodl app (paste link). | needs a device: hand-over page item if no emulator works | todo |

## E. Sender side and distribution

| id | outcome | check | state |
|---|---|---|---|
| E1 | Reply bot `@zecdrop` live on its own X account (agents' identity), replying with a prefilled send link. | live mention from the agents' account → reply | todo |
| E2 | Funding is easy: send page shows a ZIP 321 request/QR for face value + fee reserve, and confirms when the card is funded. | e2e + live | todo |
| E3 | Phone probe of X's in-app viewer on real devices. | hand-over page item | todo |

## F. Failure paths (each: tested message, no stuck money)

F1 relayer down or rate-limited · F2 MPC slow / timeout · F3 light-wallet server down · F4 card already claimed ·
F5 funding not yet confirmed · F6 sender/recipient race · F7 tab closed mid-claim (resume from the same card) ·
F8 attestation expired / sign-in cancelled. State: todo (some already handled in `claim.js`; audit first).

## G. Robustness and ops

| id | outcome | check | state |
|---|---|---|---|
| G1 | Daily live smoke of the deployed testnet site (our own site only), failures reported to the breakage ledger. | first run observed firing | todo |
| G2 | Independent security review of seal v2, attestor, relayer limits. | review findings closed | todo |
| G3 | Docs current (README for users, FORMAT, deploy runbook). | definition of finished item 5 | todo |

## Deferred by rule

- Mainnet: near/mpc maintainers' sign-off on CKD-as-IBE, then lock the gate (no full-access key, no upgrade), per-card
  caps. Project rule; ask Ryan before any real-money step.
- David's repo (davidzech27/x.com-zec): paused by Ryan until he says.
