# ZecDrop

Send Zcash to anyone by link: in a private message, or posted on X so that only one X account can open it.

**Testnet only.** https://zecdrop.ships.sh runs on Zcash testnet (TAZ, no value) and NEAR testnet. It is unaudited;
do not use real money. Mainnet is switched off in the pages.

**Trying it?** A step-by-step guide with test money: [`docs/TRY.md`](docs/TRY.md).

A ZecDrop is a ZIP 324 payment link (the "gift card" format Zodl redeems): a small wallet whose key is the link. Sent by
message, the link is the money. Posted to an X account, the key is sealed with identity-based encryption to that
account's numeric X id, so only someone who signs in with X as that account can open it. The key for the seal comes from
NEAR's MPC network (confidential key derivation), through a gate contract that checks the sign-in. A Blockchain at
Berkeley open-source project, started 2026-12-04.

## Send

1. Open https://zecdrop.ships.sh and tap **Send ZEC**.
2. Choose how:
   - **Send by message** (for DMs, Signal, iMessage). Anyone who has the link can claim it, so send it privately.
   - **Post to @handle.** Type the recipient's `@handle` or numeric X id. Only that X account can open the card. A
     second sealed copy goes to your own X account, so you can take the money back until it is claimed. Optional:
     **Sign in with X** first; the claim page then shows "@you — checked with X" before the recipient signs in.
     When you came from a link that already names the recipient (`/s#to=<X id>`, as the reply bot makes), the page
     asks you to tick **This is the person I mean** next to a link to that account's X profile before it makes the
     card; a recipient you typed yourself needs no tick.
3. Enter the amount and tap **Make card**. The card is made in your browser; its key never leaves it.
4. **Fund it.** Send the amount plus 0.0001 ZEC (the card's fee reserve) to the card's address from a testnet wallet:
   scan the QR code (a ZIP 321 payment request) or copy the address and amount. The page shows when the payment is in
   a block and when it has 10 confirmations, which is when it can be claimed.
5. **Share it.** By message: **Copy link** or **Share…**. By post: **Post to X** opens X with a short link
   ready to post (`https://zecdrop.ships.sh/d/<id>`, 43 characters), whose X preview says the amount the link states.
   The long link is shown too and keeps working if the short-link store is gone; when the site cannot store the link,
   the page posts the long link and says why.

To take the money back before it is claimed: redeem your own copy of the message link, or open the posted link and sign
in with your own X account (your reclaim copy). If you both claim at once, the first claim to reach a block wins.

## Claim

**A link posted to you on X** (`…/d/<id>` or `…/c#v=2&…`): open it and tap **Sign in with X**. X shows its consent
screen; ZecDrop reads only your numeric account id, once, and revokes the permission at once. The card's key is then
released by the NEAR key network (usually 7 to 10 seconds) and the card opens. The amount shown is read from the Zcash
network, not from the link. Then choose one:

- **Send to my Zcash address.** Paste a unified address with an Orchard receiver from a testnet wallet (`utest1…`). The
  page builds and proves one fully shielded transaction in the browser (25 to 70 seconds) and sends it.
- **Pass it on.** The page makes a new card and shows its link. Save or share that link first; only then does the money
  move into the new card. Send the new link to whoever should have it.
- **Keep it with my X account** (no wallet needed; offered to the recipient only). The money moves into a new card
  sealed only to your X account (the sender can no longer take it back). The site keeps that card's sealed copy, never
  its key. Later, on any device: https://zecdrop.ships.sh/k ("Your kept cards"), sign in with X, tap the card, then
  send it to an address or pass it on.

After one X sign-in this browser stays signed in to ZecDrop for 30 days, so your next card opens with one tap and no
trip to X. **Not you? Sign out** on any browser ends it on every browser.

**A plain link sent by message** (`https://gift.zodl.com/#v=1&key=…`): paste it into Zodl (More → Redeem Gift Card →
Paste link; tapping the link does not redeem it). The App Store and Play Store Zodl is mainnet-only, so for a testnet
card, open it in the browser instead: `https://zecdrop.ships.sh/c#` followed by everything after the `#`. It opens with
no sign-in and offers Send to my Zcash address and Pass it on (Keep is for sealed cards only).

### Which wallets

| How | Wallets |
|---|---|
| Paste the link | Zodl only (Vizor's support for these links is not released) |
| Send to my Zcash address | Zodl, Vizor, Zingo, Zkool, Cake Wallet, Edge, or a Gemini shielded deposit address: any unified address with an Orchard receiver |
| Not directly | Coinbase, Kraken, Binance and other exchanges, Trust Wallet, Exodus: they take Zcash only at transparent addresses. Claim into Zodl first, then send on |

On testnet the address must come from a testnet wallet. Research behind the list: `docs/research/wallets-2026-12.md`.

## What the site can and cannot see

The pages are static files with a strict Content-Security-Policy and no third-party script, served over https only
(plain http gets a redirect, and the pages refuse to make or pass on a card when opened over plain http). Everything
after `#` in a link stays in your browser: browsers do not send it to servers.

| Part | Sees | Never sees |
|---|---|---|
| Pages host | Every request to the site and your IP address (it also forwards the API calls below) | The link after `#` (the card) |
| Sign-in service (the attestor) | Your numeric X id and handle when you sign in, logged with the card it signed for; the handle you look up on the send page; the public sealed fields of short links and kept cards (the same fields a posted long link shows) | A card's key; your X token after the sign-in (revoked at once); your posts or messages |
| Claim relayer and NEAR testnet | A per-card hash of your X id and a one-time public key. The claim is a public NEAR transaction: anyone who has the link can tell the card was opened, and when | Your X id in the clear; the released key (the answer on chain is masked with a one-time key only your browser holds) |
| Zcash light-wallet server (a public testnet server, reached through the site's proxy) | Which blocks your browser scans, and the shielded transaction it sends | Which card you are reading (the browser decrypts blocks itself); your IP address and cookies: the proxy passes on only the headers gRPC needs (~~it passed your address on in its forwarding headers~~ until the G2 fixes) |

What the operator can do: the attestor's signing key is what the key network trusts to say who signed in. Whoever holds
that key (the operator of the API host) can attest any X id and so open any sealed card, kept cards included. On testnet
the operator uses this for the daily live check. The pages you run come from the site, so you also trust the deployed
pages; their source is this repository. A trusted-hardware attestor (design: `docs/design.html`) is not built.

## Limits

| Limit | Value |
|---|---|
| Networks | Zcash testnet and NEAR testnet; mainnet sealed cards are refused and claiming mainnet cards in the browser is off |
| Amount | More than 0.00005 ZEC, at most 8 decimals. A card is funded with the amount + 0.0001 ZEC; claiming a card paid in one payment costs 0.00002 ZEC on testnet (ZIP 2009) and the rest goes to the claimant |
| Opening sealed cards | Per X account, 20 sign-in checks an hour and 24 a day (a card with a reclaim copy uses two, so about 12 openings a day); 6 key releases per card per hour; 300 key releases a day for the whole site (one opening can use more than one) |
| Sign-in | 30 days on a browser after opening a card or Your kept cards; 1 hour for the send page's sign-in, which cannot open cards |
| Short links | Kept 365 days (the long link works without them); 60 new ones per hour per address, 2,000 per day for the site |
| Kept cards | 200 per X account, 50 new per account per day; no expiry |
| Light-wallet calls | 120 a minute per visitor and 600 a minute for the whole site, each per call type; block downloads 60 a minute per visitor, each ending after 120 s (the page picks up where it stopped) |
| `@handle` lookups on the send page | X bills them; capped at 2 USD a month for the site. Over the cap, type the numeric X id |

"Per address" and "per visitor" mean one IPv4 address or one IPv6 /64 (all the addresses one IPv6 network hands out
count as one), so a room behind one router shares them.

Exact values, where each is enforced and why: `docs/SHORT-LINKS.md`, `docs/KEEP.md`, `services/attestor/README.md`,
`services/relayer/README.md`, `deploy/README.md`.

## Run it locally

Needs Node 24 and Chromium (`/usr/bin/chromium`, or set `CHROMIUM_PATH`) for the browser tests. Rust builds run in
Docker only; the card and engine WASM builds are committed (`packages/card/pkg`, `packages/engine/pkg`).

```bash
for d in services/attestor services/keyservice services/relayer packages/seal web; do (cd $d && npm ci); done
(cd packages/seal && npm run build)   # the pages load packages/seal/dist/seal.browser.js
node web/dev-server.mjs               # http://127.0.0.1:8790 (/s send, /c claim, /k kept cards)
```

The dev server starts a mock attestor (sign in by typing any numeric X id), a mock key network standing in for NEAR,
and the key service for regtest cards, all on loopback. It talks to no chain: claiming in the browser needs a gRPC-web
light-wallet server (`LIGHTWALLETD_URL=…`; `tests/regtest/README.md` runs Zebra with one).

Tests: `cd web && npm test` (unit + Playwright), `npm test` in each `services/*` and in `packages/seal`,
`tests/regtest/run.sh` (a Zebra regtest chain in Docker), `node --test tests/testnet/*.test.mjs`,
`node --test tests/deploy/envoy.test.mjs` (the front's config in Envoy, Docker). Commands and last
results for every part: `STATUS.md`. Deploying the API host and the pages: `deploy/README.md`.

## Repository

| Path | What |
|---|---|
| `web/` | The pages: send `/s`, claim `/c`, kept cards `/k` (static, strict CSP); `web/probe` is a phone probe of X's in-app viewer, not part of the site's build |
| `packages/seal` | The seal: identity-based envelopes to an X id, sealed links, sender proofs (TypeScript, @noble) |
| `packages/card` | The ZIP 324 card: secret, link, card address (Rust, librustzcash; WASM for the browser) |
| `packages/engine` | The claim engine: scan, build, prove and send the sweep in the browser (Rust → WASM) |
| `contracts/gate` | The NEAR gate contract: checks the sign-in attestation, asks the MPC network for the card's key |
| `services/attestor` | X sign-in → signed attestation; sign-in sessions; short-link and kept-card stores |
| `services/relayer` | Sends the gate's `claim` on NEAR and pays the gas |
| `services/keyservice` | Stand-in key network for regtest cards only |
| `services/bot` | `@zecdrop` reply bot (tested against a mock X; not deployed) |
| `deploy/` | The API host: Envoy + attestor + relayer in locked containers, and the runbook for both halves |
| `tests/` | Regtest chain tests (Zebra), live testnet checks and the daily smoke |

Docs: `docs/FORMAT-v1.md` (the link and envelope formats every part shares), `docs/SHORT-LINKS.md`, `docs/KEEP.md`,
`docs/NEAR.md` (the gate and the key network), `docs/TRY.md` (a guide for trying it), `docs/design.html` (design), `docs/BACKLOG.md` (what is left),
`STATUS.md` (what works, and how it was tested), `CLAUDE.md` (rules and current Zcash facts for coding agents).
