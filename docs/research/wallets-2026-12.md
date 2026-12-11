# Wallets for ZecDrop claims — December 2026

Researched 2026-12-11 (live sources; dates per row). Agent-facing research note feeding BACKLOG D1–D4.
Terms: **gift link** = ZIP 324 payment link (PR #1460 `v=1` form); **Orchard-protocol receiver** = the
receiver type (UA typecode 0x03) that pays into the Ironwood pool after NU6.3 (ZIP 326: "A receiver … is
scoped to the Orchard protocol, not to a pool"). There is no separate Ironwood receiver type.

## 1. Recommendation

### 1.1 Wallet list the claim page should show

**Tier A — paste the gift link (no address needed):**

| Wallet | Platforms | Why listed | Caveat |
|---|---|---|---|
| **Zodl** | iOS, Android (also F-Droid) | "More → Redeem Gift Card, scan the QR code or paste the link" since 3.16.0 (2026-10-07); "You can also redeem gift cards created in other wallets." NU7 support 3.19.0 (2026-10-29); latest Android 3.23.0 (2026-12-08) | Accepts only hosts `gift.zodl.com` and `link.vizor.cash` (repo CLAUDE.md); tapping the link does not redeem — copy → paste |

That is the only mainstream wallet with confirmed `v=1` gift-link redemption today. Do **not** list Vizor
or Zipher for paste-the-link yet (see 1.4).

**Tier B — "Send to my Zcash address" (paste a unified address):** any wallet that is NU7-current and
whose receive address is a unified address with an Orchard-protocol receiver. Verified on-chain to
transact in Ironwood (Can I Shield?, 2026-12-08) and NU7-ready per release notes:

| Wallet | Platforms | Evidence |
|---|---|---|
| Zodl | iOS, Android | above |
| Vizor | iOS, Android, desktop | v0.0.67 (2026-12-02); Ironwood ZIP 318 migration since 0.0.26 (2026-08-19) |
| Zingo! | iOS, Android, desktop (Zingo-PC) | zingo-3.0.0-324 (2026-10-31): "Full compatibility … NU7" |
| Zkool (YWallet successor) | iOS, Android, desktop | v6.39.0 (2026-12-06); old pre-NU7 builds fail with "incorrect consensus branch id" |
| Cake Wallet | iOS, Android, desktop | release notes Oct–Nov 2026: "Ready for Zcash NU7"; auto-migrates Orchard → Ironwood |
| Edge | iOS, Android | Ironwood on-chain verified 2026-12-08; ZecHub: NU7 "Compatible" |
| Unstoppable | iOS, Android | ZecHub: Ironwood, NU7 "Compatible"; not independently tested; release notes never say Ironwood/NU7 (0.53.2, 2026-12-03) |
| Keystone (hardware) | via Zodl / Vizor / Zkool | firmware ≥ 3.0.2 for Ironwood (3.0.4, 2026-08-12) |
| Gemini (exchange) | custodial | shielded UA deposits since 2026-11-24; "the shielded part of a Unified Address is an Orchard receiver … new payments to that receiver land in Ironwood"; credited ~5 min (Can I Shield?) |

Show A first, then B as "any of these also works", then a single line for the rest ("Exchanges and
transparent-only wallets cannot take a card directly — claim into Zodl first").

**Do not list:** Trust Wallet, Exodus, Coinbase, Kraken, Binance, OKX, KuCoin, MEXC, Bitget, Gate (all
transparent-only; unified addresses rejected where tested), Brave (NU7 "Not Ready"), Ledger (desktop only,
mobile "coming soon"; untested), YWallet (deprecated, no Ironwood), Nighthawk (no maintenance evidence),
Zipher (beta; Ironwood status conflicting).

### 1.2 Onboarding pick for a first-time X user with no wallet: **Zodl**

1. Only mobile wallet with confirmed paste-a-gift-link redemption → the user never handles an address.
2. iOS + Android from the official stores; single-coin, so no "choose a chain" step.
3. Same team that maintains the ZIP 324 rewrite format we emit (`gift.zodl.com` host), so link-format
   drift hits them first and they fix it.
4. Ships every 1–2 weeks (Android 3.17.2 → 3.23.0 between 2026-10-20 and 2026-12-08); largest
   dedicated-Zcash-wallet social reach found (@zodl_app ~22.4k X followers).
5. From 3.23.0 new shielded addresses carry only an Orchard receiver ("ZEC sent to it lands in the
   Ironwood pool"), so a Zodl address pasted into Tier B is always accepted by our check.

Runner-up: **Vizor** (native "Gift Cards", polished onboarding "from Welcome to Home" for gift-card
recipients, Android share target since 2026-12-07) — becomes the co-pick if it confirms it redeems
`gift.zodl.com` `v=1` links. Flow to build (D3): store badge links → "after install: Zodl → ⋯ → Redeem
Gift Card → paste" → our page keeps the card link one tap away (copy button) → user returns to the same card.

### 1.3 Address rules for "Send to my Zcash address"

ZIP 324 (PR #1460, Claiming): the claim "has exactly one non-dummy output, to a shielded receiver … MUST
NOT send to a transparent receiver … from NU6.3 activation onward it MUST send to an Orchard-protocol
receiver in the *Ironwood pool*."

| Input | Verdict | Message gist |
|---|---|---|
| Mainnet UA `u1…` containing an Orchard receiver (any other receivers alongside) | **Accept**; pay the Orchard receiver only | — |
| UA without an Orchard receiver (Sapling and/or transparent only) | Refuse | "This address can't receive this card. Use an up-to-date wallet (Zodl, …)" |
| Sapling `zs1…` | Refuse | same — ZIP 324 requires the Orchard-protocol receiver after NU6.3 |
| Transparent `t1…`/`t3…` | Refuse | "Cards only go to private (shielded) addresses. Claim into Zodl, then send from there." |
| TEX `tex1…` (Binance-style exchange deposit) | Refuse | same; ZIP 320 TEX also requires transparent-only inputs, which a sweep from a card can never satisfy |
| Testnet/regtest forms (`utest1`, `ztestsapling`, `tm…`, `uregtest`) on mainnet, or the reverse | Refuse | wrong network |
| Sprout `zc…` | Refuse | obsolete |
| UA whose ZIP 316 r1 expiry metadata has passed | Refuse | expired address |

Also show (cannot be detected from the address): "Make sure your wallet is updated after Nov 2026. Older
wallets (YWallet, pre-NU7 builds) won't show this money until you restore the same seed in an updated
wallet — it is not lost." And, when the user says it is an exchange: only Gemini is known to credit
shielded deposits.

### 1.4 Transparent receivers after NU7 — answer

- **Consensus allows it.** NU7 (ZIP 259) adds no rule against transparent outputs; v5/v6 transactions keep
  their transparent component ("Version 5 and version 6 transactions remain structurally unchanged").
- **Our spec forbids it.** ZIP 324 claim "MUST NOT send to a transparent receiver" (reason: a transparent
  output would publish the claimant's address and amount next to a known payment wallet).
- **TEX makes it impossible anyway for most exchanges:** TEX addresses require funds from transparent
  inputs only; a card sweep spends shielded notes.
- **Workaround to show:** claim into Zodl/Vizor, then "Unshield and send" (Vizor v0.0.67, 2026-12-02) or a
  TEX send from Zodl (Android PR #2534 "Keep retryable TEX sends pending", 2026-10-06).

## 2. Wallet table

Pools: T transparent, S Sapling, O Orchard-protocol (receives into Ironwood). "Ironwood verified" = Can I
Shield? saw a payment from that wallet land in Ironwood (proves it builds NU7 Ironwood tx; receiving is
implied by the same keys). Stars = GitHub, 2026-12-11.

| Wallet | Platforms | Maintained | NU7 / Ironwood (version, date) | Receive address | Gift links (`v=1`) | Size signal |
|---|---|---|---|---|---|---|
| Zodl (ex-Zashi) | iOS, Android, F-Droid | Yes (Android pushed 2026-12-09) | Ironwood 3.8.0 (2026-07-25), NU7 3.19.0 (2026-10-29); Ironwood verified 2026-12-08 | UA; from 3.23.0 (2026-12-08) Orchard-only | **Yes**, paste/scan, 3.16.0 (2026-10-07); hosts gift.zodl.com, link.vizor.cash | 95★ iOS / 108★ Android; 22.4k X followers |
| Vizor (Chainapsis) | iOS, Android, desktop | Yes (pushed 2026-12-10) | Ironwood 0.0.26 (2026-08-19); v0.0.67 (2026-12-02); Ironwood verified 2026-12-08 | UA (T,S,O) | Own "Gift Cards" (`/payment-links/open#v1/v2/v3`, `vizor://`); Zodl `v=1` intake PR #891 closed unmerged (2026-10) — **unconfirmed** | 51★; 3.4k X followers |
| Zipher (Atmosphere Labs) | iOS TestFlight beta; CLI | Yes, beta | CLI v0.3.1-rc.1 NU7 (2026-11-04); ZecHub: Ironwood No, NU7 "Not Ready (Beta)" | ZecHub: T,S | Gift ZEC merged 2026-11-24: writes `zipher.to/gift#v=1…`, reads any host + Vizor forms; round-trip with Zodl links "unverified" in PR | 8★ |
| Zkool (YWallet successor) | iOS, Android, desktop | Yes (pushed 2026-12-11) | v6.39.0 (2026-12-06), NU7 voting fix; Ironwood verified 2026-12-08 | UA (T,S,O) | No evidence | 66★ |
| YWallet | — | **No** (deprecated) | Stops at NU6.2; "will not be updated for Ironwood" | — | No | — |
| Zingo! | iOS, Android, desktop | Yes (beta 3.0.0-357, 2026-12-11) | NU7 in 3.0.0-324 (2026-10-31); Ironwood verified 2026-12-08 | UA | No evidence | 29★ (mobile) |
| Nighthawk | Android/iOS | **No evidence** of 2026 releases | Untested | — | No | — |
| Edge | iOS, Android | Yes | ZecHub NU7 "Compatible"; Ironwood verified 2026-12-08 | UA (T,S,O) | No evidence | 519★ |
| Cake Wallet | iOS, Android, desktop | Yes | 6.4.1 Ironwood (2026-08-12); "Ready for Zcash NU7" (Oct–Nov notes); verified 2026-12-08 | UA (T,S,O) | No evidence (Cake Pay is retail gift cards, unrelated) | 2.1k★ |
| Unstoppable | iOS, Android | Yes (0.53.2, 2026-12-03) | ZecHub "Compatible"; not on-chain tested | UA (T,S,O) | No evidence | 1.3k★ (Android) |
| Trust Wallet | iOS, Android, ext. | Yes | ZecHub "Not Ready"; UA addresses rejected (2026-10-02, 2026-11-12) | **T only** | No | very large (non-Zcash) |
| Exodus | mobile, desktop | Yes | ZecHub "Not Ready" | **T only** | No | large |
| Ledger Wallet | desktop (mobile "coming soon") | Yes | Shielded ZEC 2026-09-23, Ironwood-only; secondary source: Desktop ≥ 4.21, Zcash app ≥ 3.9.4; untested | not stated | No | large |
| Keystone | hardware + companion app | Yes | firmware 3.0.4 (2026-08-12), Ironwood needs ≥ 3.0.2 | UA via Zodl/Vizor/Zkool | via companion | — |
| Brave Wallet | desktop (mobile later) | Yes | Ironwood from 1.97.56 (2026-10-07, secondary); ZecHub NU7 "Not Ready" | ZecHub: T | No | 3.9k★ (brave-core) |
| Gem Wallet | mobile | Yes | transparent only | T | No | — |
| Zucchini | web | Yes | ZecHub NU7 "Compatible"; NU7 hotfix 0.5.6; not yet tested | UA (T,S,O); has "X Tipping" | No evidence | — |
| Coinbase | custodial | — | transparent only (ZecHub, Can I Shield? listing 2026-11-23) | T | — | — |
| Kraken, KuCoin, OKX, MEXC, Bitget, Gate, HTX, Bitfinex | custodial | — | transparent only; UA rejected where tested (2026-10-05 → 11-17) | T | — | — |
| Binance | custodial | — | UA rejected; deposits to **TEX** | TEX | — | — |
| Gemini | custodial | — | shielded withdrawals (Ironwood verified 2026-11-25); shielded UA deposits 2026-11-24 | UA with Orchard receiver + T | — | — |

**Exchanges accepting shielded deposits (Dec 2026):** Gemini only among major venues. BitcoinVN (swap)
lists z-address deposits, pool unstated, untested. Everyone else in the table is transparent or TEX.

## 3. Sources (read 2026-12-11)

- ZIP 324 rewrite, zcash/zips PR #1460 diff (Claiming; Hosts and landing pages; Known Uses) — https://github.com/zcash/zips/pull/1460
- ZIP 326 NU6.3 consequences for wallets — https://zips.z.cash/zip-0326
- ZIP 259 NU7 deployment — https://zips.z.cash/zip-0259
- Zodl Android CHANGELOG (3.8.0 → 3.23.0, 2026-07-25 → 2026-12-08) — https://github.com/zodl-inc/zodl-android/blob/main/CHANGELOG.md ; releases via GitHub API
- gift.zodl.com landing page ("Claim it with the Zodl wallet … Redeem") — https://gift.zodl.com/
- Vizor releases v0.0.64–v0.0.67 (to 2026-12-02), PR #891 (closed unmerged), PR #1243 — https://github.com/chainapsis/vizor-wallet/releases
- Zipher PR #18 Gift ZEC (merged 2026-11-24) — https://github.com/atmospherelabs-dev/zipher-app/pull/18
- Zingo mobile releases (3.0.0-324, 2026-10-31; beta 357, 2026-12-11) — https://github.com/zingolabs/zingo-mobile/releases
- Zkool releases (v6.39.0, 2026-12-06) — https://github.com/hhanh00/zkool2/releases
- Unstoppable Android releases (0.53.2, 2026-12-03) — https://github.com/horizontalsystems/unstoppable-wallet-android/releases
- "Ironwood is Here! Updated Wallets, Libraries" forum thread (top post updated 2026-08-20) — https://forum.zcashcommunity.com/t/ironwood-is-here-updated-wallets-libraries-aug-1/56557
- ZecHub wallets page (undated) — https://zechub.wiki/wallets ; custodial exchanges — https://zechub.wiki/using-zcash/custodial-exchanges
- Can I Shield? board + JSON API (generated 2026-12-11T06:48Z) — https://canishield.vercel.app , https://canishield.vercel.app/api/results.json ; announcement https://x.com/0xdavee_/status/2130308431974146338 (2026-12-08)
- Gemini shielded deposits (2026-11-24) — https://gemini.com/blog/shielded-zcash-deposits-are-now-available-on-gemini
- Ledger native shielded Zcash (2026-09-23) — https://www.ledger.com/blog-native-shielded-zcash-support
- Cake Wallet Ironwood migration docs / release notes — https://docs.cakewallet.com/cryptos/zcash/ironwood-migration , https://docs.cakewallet.com/release-notes
- Zodl 3.21.0 coverage (2026-11-18) — https://crypto.news/zodl-crosspay-qr-zcash-nu7-1-voting-fix/
- Vizor Android share target (2026-12-07) — https://x.com/TomZarebczan/status/2130062208914882560

## 4. Uncertainties

- **Vizor and `gift.zodl.com` links:** the only PR adding Zodl `v=1` intake (#891) was closed unmerged and
  no release note mentions it; Vizor may accept them through another path. Test with a real testnet card
  before listing Vizor under paste-the-link.
- **Zodl's host whitelist** (only `gift.zodl.com`, `link.vizor.cash`) is from the repo CLAUDE.md
  (checked 2026-12-01/04), not re-verified here. ZIP 324 says wallets "MUST also accept a payment URI
  pasted … regardless of host"; Zodl may relax this later.
- **Zodl iOS** has no GitHub releases; iOS feature parity with Android 3.16.0+ is assumed from the
  landing page (which names both stores) and the forum table, not from an iOS changelog.
- **Edge, Unstoppable, Cake gift links:** "no evidence" means nothing in release notes or ZecHub tags;
  code was not searched (GitHub code search needs auth; API rate limit hit).
- **Unstoppable, Ledger, Keystone, Brave** NU7 status rests on ZecHub labels or vendor posts, not on-chain
  tests. Can I Shield? tests sending from a service; nobody has published a receive test per wallet.
- **ZecHub pool tags are truncated** ("Show all") — e.g. it lists Zingo as T,S though Zingo transacts in
  Ironwood; treat ZecHub pool columns as incomplete.
- **Zipher:** PR #18 calls gifts "Orchard-only" yet ZecHub lists the app as T,S, Ironwood No (it is built
  on YWallet's backend). Unresolved.
- **Download counts** for Zodl, Vizor, Zingo were not retrievable (Play Store page did not render);
  stars and X followers are weak proxies.
- **NU8** is on testnet (Vizor bonsai builds target "NU8 testnet reset", 2026-12-08/10; NU8 branch id
  0x42E13092 per an X reply). When NU8 activates on mainnet, every wallet's status here must be rechecked —
  pre-upgrade builds fail with "incorrect consensus branch id".
- **ZIP 316 r1 address expiry metadata:** whether our engine parses it was not checked.

Input to backlog items D1–D3.
