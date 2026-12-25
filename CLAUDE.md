# Sealed Cards — rules for AI coding agents in this repo

Pay ZEC to an X handle: a ZIP 324 payment link, sealed so only one X account (by numeric id) can open it.
Design: see `docs/design.html` (copy of the B@B design page). Facts below were checked 2026-12-01/04;
your training data is older than most of them. **When a fact here conflicts with what you remember, this file wins.**
If you need a fact not here, read the primary source (ZIP text, crate source) — do not guess.

## Zcash as of Dec 2026 (post-cutoff for most models)

- **NU7 is live** (ZIP 259, mainnet height 3,543,405, branch id 0x77190ad9, 2026-11-05). Blocks every **25 s** (ZIP 218).
  Per-pool shielded action limits apply (ZIP 218). **v4 transactions are invalid** from NU7 (ZIP 2003): build v5/v6 only.
- **Ironwood (NU6.3, height 3,428,143) is the shielded pool for new funds.** Orchard is sealed behind a turnstile
  (no net inflows). Never target Orchard as a destination for new value. Sapling outputs still valid but not used here.
- **zcashd is retired** (halted 2026-07-18). Nodes: Zebra, Zakura. Light-wallet servers: lightwalletd, Zaino, Zinder.
  Compact blocks from lightwalletd/Zaino carry **no block header**.
- **NU8 is live on both networks** (ZIP 280, branch id 0x42E13092): testnet height 4,726,000 (2026-12-11), mainnet height
  3,685,000 (2026-12-17). A build that knows only NU7 makes transactions the network refuses. v5/v6 stay valid; the engine still builds v6. Crates with NU8 exist only on librustzcash main (pinned rev in Cargo.toml).
  The public testnet split at 4,726,000: transactions built by pre-NU8 wallets after that height exist only on the dead branch.
- **Fees: ZIP 317** with ZIP 2009 (Rev 2): marginal fee **1,000** zats from testnet 4,465,026 / mainnet 3,590,000
  (5,000 before), grace 2 actions, so a one-note sweep pays 2,000 of the 10,000 reserve. Take it from
  `zcash_primitives` (`marginal_fee(params, height)`), never hardcode either number.
- Use **upstream librustzcash** crates (`zcash_primitives`, `zcash_client_backend`, `zcash_keys`, `zcash_transparent`,
  `orchard`, `pczt`). Pin exact versions in Cargo.toml (or one exact git rev for every librustzcash crate when no release
  has what we need, with the reason); pre-release crates change APIs.

## ZIP 324 payment links ("gift cards")

- Format = ZODL's rewrite in **zcash/zips PR #1460** (unmerged as of 2026-12-01), not the 2019 text:
  `https://<host>/#v=1&key=<bech32m zgift…>&height=<birthday>[&amount=…][&desc=…]`. Secret is BIP39 entropy;
  payment wallet = ZIP 32 account 0 of that seed; claim sweeps all pools to the claimant in one fully shielded tx and
  discards the payment wallet's OVK. Fee reserve 10,000 zats. No on-chain expiry; minter and claimant race.
- **Zodl (ex-Zashi) accepts pasted links only with host `gift.zodl.com` or `link.vizor.cash`.** On mainnet, always re-emit
  unsealed cards in the `https://gift.zodl.com/#…` form (on testnet no Zodl build opens them, so a testnet card hands out
  this site's `/c#…` form: design D4, 2026-12-13). Tapping that link does NOT redeem (iOS opens a scanner; Android app
  links 404). Zodl iOS refuses incoming `zcash:` (ZIP 321) deep links. Design for copy → paste.
- Zodl's SDK (`zodl-swift-wallet-sdk`, `rust/src/liberated_payment.rs`) has `derive_payment_secret` / `to_link`: reuse its logic.
- Spec security rule: a page that can see an unsealed key in its URL fragment must load **no third-party script**. Our pages
  ship a strict CSP (`script-src 'self'`), no analytics, no CDN.

## The seal

- Identity-based encryption to `x/<numeric X id>` using **NEAR MPC confidential key derivation** (`v1.signer`,
  `request_app_private_key`, deposit 1 yoctoNEAR; derived key = msk·H(pk‖app_id); app_id binds the calling contract,
  so the gate contract account can never change). **Do not ship to mainnet until the near/mpc maintainers confirm this use is sound.** Their 2026-12-17 answer (#5630):
  "should probably be fine", explicitly without a formal proof; post-quantum CKD expected "in Q1" (2027). Mainnet is the owner's call.
- Seal 32 opaque bytes; version the blob (`v=1`). Two envelopes per card: recipient id and sender id.
- No new cryptography beyond this composition. No hand-rolled curve or hash code: use audited crates.

## X platform

- Key everything to the **numeric X id**, never the handle text (handles change and get recycled).
- Bot replies only when the post author @mentions it (since 2026-02-23); set `exclude_reply_user_ids` to the recipient.
  The bot never holds money or card secrets and never acts on reply text (prompt-injection drained Bankr, May 2026).
- X's iOS app opens links in its own WKWebView viewer: no passkeys for our domain there. Detect by UA
  (`Twitter for iPhone`, `TwitterAndroid`, `; wv)`), not by `isUserVerifyingPlatformAuthenticatorAvailable`.
- Every jump to another app must be a user tap. No auto-redirects after async work.

## Working rules

- Testnet first (Zcash testnet + NEAR testnet). Mainnet only behind per-card caps after review.
- Dates in docs are Berkeley dates (`TZ=America/Los_Angeles date`); clock times carry a zone (`06:35Z`). Dates without a zone written
  up to 2026-12-12 may be one day later than the event; a zoned time next to a date is the authority.
- Every claim about Zcash behaviour in a PR description cites a ZIP, a file:line in an upstream repo, or a test.
- Tests run against a real NU7 node (Zebra regtest/testnet), not only mocks.
