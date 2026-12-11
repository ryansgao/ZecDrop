# Proving an X account with fewer taps, and holding a card with no wallet (research, 2026-12-11)

Two questions from the 2026-12-11 feedback round:

1. Is there a way to prove "this visitor controls X account #id" that is smoother than X OAuth 2.0, ideally with
   zero taps for someone already signed in to X?
2. Can a recipient with no Zcash wallet receive the money and keep it?

Builds on `x-signin-2026-12.md` (OAuth 1.0a closed to new apps, X never skips consent, our own session for returning
recipients) and `wallets-2026-12.md` (which wallets redeem or receive). All sources were read on 2026-12-11 unless a
row says otherwise. Repo numbers are from the GitHub API that day.

## Verdicts

| # | Candidate | What it would give us | Verdict |
|---|---|---|---|
| 1 | zkTLS: Reclaim, TLSNotary, zkPass, Opacity, Primus (also vlayer, Pluto) | a proof made from the user's own x.com session | **reject**: every one needs an extension, an app or App Clip, or a remote browser where the user signs in to X again. That means more taps than OAuth, on phones too, and a new party to trust |
| 2 | Embedded wallets with X login: Privy, Dynamic, Web3Auth (also Turnkey, Para) | a wallet tied to an X login | **reject**: their X login *is* X OAuth 2.0, with the same consent screen. None can hold shielded ZEC. Web3Auth paused its service after a key-exposure incident on 2026-11-06 |
| 3 | X opening its own app for OAuth (X's iOS link file) | true one-tap "authorize in the X app" | **watch**: re-checked 2026-12-11. Only X's internal dogfood build claims `/i/oauth2/authorize`; production still excludes it. Check it automatically |
| 4 | FedCM, a "One Tap" for X, an OpenID id_token | silent sign-in | **does not exist** for X (no docs, no announcement found) |
| 5 | zk-email "proof of twitter" | a proof from an X email, using its DKIM signature | **reject**: the user must trigger and upload an email; it proves a handle, not the numeric id; repo idle since 2025-02 |
| 6 | Our own session (B2) plus a recipient hint in the link | one tap now; zero taps possible later | **keep**: this is the floor. No outside mechanism beats it |
| 7 | "Keep it with my X account": sweep the card into a new card sealed only to the recipient | no wallet, no passkey, works in X's in-app viewer, and the sender can no longer take it back | **adopt for D4**: no new cryptography, only pieces we already run |
| 8 | Keep the card in browser storage only | no wallet | **cache only**: storage can be wiped, and a lost device loses the money |
| 9 | A passkey-encrypted card in the browser | no wallet | **reject as the main path**: X's iOS viewer has no passkeys for our domain (project rule) |
| 10 | Embedded-wallet key export used as a Zcash seed | a wallet behind X login | **reject**: the same X OAuth, plus a key custodian with a recent breach. Our seal already *is* "a key network behind X login" |
| 11 | One long-lived Zcash wallet per X id, derived from the key network | one address per person | **reject for now**: one key forever, and it cannot be rotated once the gate is locked |
| 12 | Browser wallets: Zillions, Zucchini, WebZjs | a wallet without an app store | **watch Zillions**: active, audited 2026-11, ZIP 324 payment links *planned*. It needs a desktop browser extension, so it is not for X's viewer |

The short answer to question 1: **no.** A web page cannot read another site's login. Anything that proves an X
account either asks X (OAuth: one consent tap when already signed in) or makes the user sign in to X again somewhere
else (zkTLS, zk-email). One tap, plus our own session for returning recipients, is the floor.

The short answer to question 2: **yes, with what we already run.** "Keep" moves the money into a fresh card sealed
only to the recipient's X id. The X account is the wallet login, and the key network holds the key.

## 1. Proving an X account

### 1.1 The constraint every candidate hits

- The browser keeps x.com's cookies to x.com. No page on our domain can read them or send a credentialed request to
  x.com and see the answer (same-origin policy; X sends no CORS headers that would allow it).
- So proving "this visitor is signed in to X as N" has exactly three routes:
  - X tells us: OAuth.
  - Software with access to x.com's cookies makes the request: a browser extension, X's own app.
  - The user signs in to X again inside something we control or trust: an app, an App Clip, or a remote browser.
- Only X can make the first route silent, and X has said it will not skip consent (staff, 2026-04-20, see
  `x-signin-2026-12.md` §2).
- X's in-app viewer makes the second route worse. On iOS it does not share the X app's session, and it runs no
  extensions.

### 1.2 zkTLS (web proofs)

zkTLS lets a user prove "server S sent me response R over TLS" to a third party without revealing the session. The
third party is a notary, attestor or verifier that takes part in the TLS session through MPC or a proxy, then signs
what it saw. For X, R would be the answer from an x.com endpoint that names the signed-in account.

| Project | Maturity (2026-12-11) | How a user makes a proof | Phone / X's in-app viewer | Cost | Trust |
|---|---|---|---|---|---|
| **Reclaim Protocol** ([docs](https://docs.reclaimprotocol.org/), [JS SDK](https://github.com/reclaimprotocol/reclaim-js-sdk)) | `reclaim-js-sdk` 38★, pushed 2026-11-25; `attestor-core` 86★, pushed 2026-12-07; X providers listed on its developer portal ("Verify X Username", "Verify X com Screen Name", a profile provider with user ID) | `triggerReclaimFlow()`: (1) the extension if installed; (2) default **"portal" mode, a remote browser** (TEE "Popcorn", streamed over VNC, [blog 2026-08-05](https://blog.reclaimprotocol.org/posts/why-we-built-popcorn)) where the user **signs in to X again**; (3) "app" mode: the verifier app or an iOS App Clip | Portal mode runs in any browser, but the user types X credentials into a streamed remote browser. Each proof takes "2 to 30 seconds" (docs) | Not published on its site; third-party listings say 25 free a month, then $0.50–$1.00 per verification (not verified) | Reclaim's attestor (a signature) plus a Google Confidential Computing TEE attestation. `verifyProof` is stateless; the README says preventing replay is the caller's job |
| **TLSNotary** ([tlsn](https://github.com/tlsnotary/tlsn), [clients](https://github.com/tlsnotary/tlsn-extension)) | `tlsn` 458★, first beta `v0.1.0-beta.1` 2026-11-14; clients 37★, pushed 2026-11-22. Maintained by the Ethereum Foundation's PSE | Chrome extension (MV3), or a native iOS/Android app where the user "log[s] in via an embedded WebView" (README). The stock X plugin, [`twitter.plugin.ts`](https://github.com/tlsnotary/tlsn-extension/blob/main/packages/plugins/src/twitter.plugin.ts), replays the x.com web session's cookie, csrf token and bearer token against `api.x.com/1.1/account/settings.json` and **reveals only `screen_name`** | Desktop Chrome with the extension, or their app. Neither runs in X's viewer | Free (open source); we would run the verifier server | Whoever runs the verifier/notary. It saw the session through MPC and signs the revealed parts |
| **zkPass** ([docs](https://docs.zkpass.org/developer-guides/js-sdk/quick-start.md), [TransGate SDK](https://github.com/zkPassOfficial/Transgate-JS-SDK)) | SDK 40★, pushed 2026-11-08; the docs say "currently undergoing updates" | TransGate Chrome extension; on mobile the TransGate app or an iOS **App Clip** that must be opened from **Safari** or a QR code ([user guide](https://docs.zkpass.org/user-guidelines.md)). The guide also has the user connect a wallet (MetaMask) | Not in X's viewer: App Clips are not offered from another app's web view (Apple's documented ways to open one are Safari, Messages, Maps, NFC and QR codes; not tested here) | Not published | zkPass's 3-party protocol (VOLE-based ZK) plus its node |
| **Opacity** | Org repos 0–4★ (`react-native-opacity` pushed 2026-11-18); the docs host (docs.opacity.network) did not resolve on 2026-12-11; opacity.network now leads with "Tokenized Securities & TSV Technology" | Native mobile SDK only: an `InAppBrowserActivity` where the user signs in to the site ([README](https://github.com/OpacityLabs/react-native-opacity)) | Needs our own native app | Not published | TEE plus a notary network |
| **Primus** (ex-PADO) ([SDK](https://github.com/primus-labs/zktls-js-sdk)) | 32★, pushed 2026-12-04; busy on X (many sponsored posts) | Extension on desktop, app SDK on mobile (same shape as the others) | Not in X's viewer | Not checked | Primus attestor (MPC-TLS or proxy mode) |
| vlayer ([repo](https://github.com/vlayer-xyz/vlayer)), Pluto ([web-prover](https://github.com/pluto/web-prover)) | vlayer 179★, last nightly 2025-10-20; Pluto 41★, idle since 2025-03-18 | Extension-based web proofs | — | — | — |

Breadth check: a sweep of GitHub (by stars), Hacker News, arXiv, Reddit and X on "zkTLS", "web proof X account",
"TLSNotary", "MPC-TLS" and "prove twitter account ownership". It found nothing that proves an X login without an
extension, an app or a fresh sign-in. The awesome list
([bl4ck5un/awesome-zkTLS](https://github.com/bl4ck5un/awesome-zkTLS)) lists the same families.

**Why it loses to OAuth for us:**

- **Taps:** OAuth costs one consent tap for someone already signed in to X in that browser. Every zkTLS route
  costs an install, or a new sign-in to X, plus a proof wait of 2–30 s.
- **Trust signal:** "type your X password into this streamed browser" or "install this extension" looks more
  like the phishing the feedback round describes, not less. X's own consent screen is at least an x.com page.
- **Brittleness:** the X plugins replay the **web client's private session** (cookies, csrf token, the web app's
  bearer token, `x-client-transaction-id`) against internal endpoints. X does not support this, and it breaks
  whenever the web client changes. A sign-in from a datacenter remote browser is also the kind of event X's
  anti-automation reacts to.
- **Numeric id:** the stock TLSNotary plugin reveals the **handle**, not the numeric id (below).

### 1.3 Where a zkTLS proof would sit in our trust chain (if we ever add one)

Today the chain is: X (OAuth, `/2/users/me` → id) → **attestor** (signs `zcard-attest-v1:real`, identity, `app_pk`,
expiry; FORMAT §4) → **gate contract** (checks that one Ed25519 key and the expiry) → key network (CKD for
`app_id(GATE, identity)`).

- **The attestor is the right verifier; the gate is not.**
  - The attestor would take the zkTLS proof in place of the OAuth code.
  - It would check it: Reclaim's `verifyProof` with `teeAttestation`, or a TLSNotary attestation from a notary key
    we pin.
  - It would check freshness and replay itself. The SDK is stateless, so a proof must be used once and be recent.
  - Then it signs the same attestation as now. Nothing after the attestor changes: no gate change, no FORMAT bump.
- **The gate could check one in principle, but should not.**
  - Reclaim's attestor signs with secp256k1, NEAR contracts can call `ecrecover`, and Reclaim lists a NEAR verifier
    (marked legacy in its docs).
  - But the gate's checks are frozen once it is locked for mainnet (FORMAT §3.1). Pinning a third party's attestor
    set into a contract that can never change ties every future card to that company's keys staying honest and alive.
  - The attestor can rotate (`set_attestor_public_key` before the lock); a locked gate cannot.
- **Binding to the claim:** the proof must carry this claim's `app_pk` and expiry. Otherwise a proof seen once
  could be replayed for another claim within its life. Reclaim has a `context` field for this; with TLSNotary we
  would have to put the value into the request and reveal it.
- **The numeric id must stay the key.**
  - Any adopted proof must reveal the account's numeric id (`id_str` / `rest_id`) from an x.com response, not only
    `screen_name`.
  - Handles change and are recycled. A handle-only proof would need a handle → id lookup at claim time, so whoever
    holds a recycled handle could open cards sealed to its former owner.
  - The stock TLSNotary X plugin reveals `screen_name` only, so it would need a custom plugin against an endpoint
    that returns the id.
  - Reclaim's portal lists a provider with "user ID", which would have to be confirmed against the actual proof.
- **Trust added:** X → (notary or attestor TEE operator) → our attestor. OAuth trusts only X and our attestor.
  zkTLS adds a party and gains no taps.

### 1.4 Embedded-wallet providers with X login

| Provider | X login is… | Consent screen | Zcash | Cost (live, 2026-12-11) | Notes |
|---|---|---|---|---|---|
| **Privy** ([OAuth docs](https://docs.privy.io/authentication/user-authentication/login-methods/oauth)) | "delegated" OAuth; `'twitter'` is a native provider | X's, for Privy's app or ours | No. [Chains page](https://docs.privy.io/wallets/overview/chains) tiers cover EVM, Solana, Tempo, Tron, XRPL, Sui, Stellar, Aptos, NEAR, and "other chains on Ed25519 or secp256k1" | Free 0–499 MAU; $299/mo to 2,499; $499/mo to 9,999 ([pricing](https://www.privy.io/pricing)) | Can pregenerate wallets for an X account (the "Bankr Twitter bot" recipe), but only on the chains above |
| **Dynamic** (now sold as part of Fireblocks) ([X doc](https://www.dynamic.xyz/docs/platform/social-providers/twitter.md)) | OAuth 2.0 with **our own** X app ("you need an X Developer account") | X's, for our app: identical to what we have | Not listed; "+100 EVM chains", Solana | Growth $249/mo up to 5,000 MAU, no free production tier ([pricing](https://www.fireblocks.com/dynamic-pricing)) | Adds nothing over our own OAuth |
| **Web3Auth by MetaMask** ([X doc](https://docs.metamask.io/embedded-wallets/authentication/social-logins/x.md)) | OAuth 2.0. The default connection uses "the OAuth application managed by Embedded Wallets, not your dapp"; custom uses Auth0, Firebase or our own backend issuing a JWT | X's, naming Web3Auth's app (default) | Key export gives a secp256k1/Ed25519 key "to interact with any blockchain" ([doc](https://docs.metamask.io/embedded-wallets/connect-blockchain/other.md)) | Free to 1,000 monthly active wallets, then $0.05 each ([pricing](https://web3auth.io/pricing.html)) | **2026-11-06: paused wallet logins after a flaw exposed keys of Keplr's Google/Apple-login users; about $5.6M moved to recovery addresses** ([The Block, 2026-11-08](https://theblock.co/news/defi/2026-11-08-web3auth-says-it-frontran-hackers-by-moving-5-6-million-out-of-exposed-keplr-wallets-436029)). Status page all green on 2026-12-11 |
| Turnkey, Para (same class) | bring your own auth | — | Turnkey supports "Secp256k1, Ed25519, and P256" only ([docs](https://docs.turnkey.com/llms.txt)) | — | — |

**Why none fits:**

- **Same X step.** Each provider runs the same X OAuth 2.0 consent we already run, sometimes under *their* app's
  name, which is worse for trust.
- **No shielded keys.** Shielded ZEC is spent with Orchard-protocol keys on the Pallas curve (RedPallas
  signatures, plus a Halo 2 proof that needs the full viewing key). No provider signs on Pallas, so none can hold a
  card's money as a wallet. The only bridge would be exporting their key as seed entropy, and then the wallet lives
  in our page anyway.
- **We already have that architecture.** Our seal is "a key network releases your key after X login": the NEAR key
  network plays the role of Web3Auth's nodes, and the attestor plays the role of its login check.
- **Their recent record.** The November incident is the risk this model carries: CZ warned social-login users
  publicly on 2026-11-08.

### 1.5 Other routes checked

- **X opening its own app for OAuth.** If X's iOS app claimed `/i/oauth2/authorize`, "Sign in with X" from Safari
  would open the signed-in X app: a one-tap authorize with no password.
  - Re-fetched `https://x.com/.well-known/apple-app-site-association` on 2026-12-11.
  - The production app (`8248RGMF2D.com.atebits.Tweetie2`), TestFlight and others still list `/i/oauth2/*` with
    `exclude: true`.
  - Only `YV88822DH9.com.twitter.dogfood.internal` claims `/i/oauth2/authorize`.
  - It costs us nothing to notice the day it ships (BACKLOG B4).
- **FedCM / One Tap / OpenID id_token.**
  - X documents none of these; the authorize endpoint has no `prompt` parameter (`x-signin-2026-12.md` §2).
  - A search of X's docs found nothing new in 2026, only third parties (Supabase 2026-02, Appwrite 2026-04) adding
    X OAuth 2.0.
- **zk-email "proof of twitter"** ([repo](https://github.com/zkemail/proof-of-twitter), 54★, last push 2025-02-14).
  - It proves a handle from the DKIM-signed password-reset email X sends.
  - The user must request a reset and upload the email, and it gives a handle, not the id.
  - Reject.
- **Sending to a handle, as others do it.**
  - [handles.link](https://handles.link) (seen on X 2026-12-08) links a handle to an existing EVM wallet through
    libID, and holds unclaimed sends in an on-chain escrow the sender can reclaim.
  - Same shape as ZecDrop, on EVM, with no privacy and no wallet for newcomers.
  - Its X proof is unstated on its site ("OAuth or OIDC providers … through libID").
  - Nothing to adopt; useful as a comparison.
- **Post a code** (recipient replies with a code bound to the session). This stays the fallback, as in
  `x-signin-2026-12.md` §5.

### 1.6 What we can still do about taps and trust

1. **Zero taps for a returning recipient** is possible only if the page knows, before opening, that this session's
   id is the card's recipient. That needs a recipient hint in the link (B2's note: a v=3 format change, weighed with
   A3).
   - The hint would be, for example, a keyed hash of the id. A plain id would let anyone holding the link learn who
     it is for, which the salted identity hides today.
   - This is the only zero-tap route found.
2. **First-time recipients:** one consent tap on X's page is the floor. Trust work is in A2 (verified sender), A5
   (own domain), B1 (app profile), B3 (explain the screen first).
3. **Do not add a third party to the sign-in.** Every provider above shows either X's consent screen under another
   app's name, or a non-X login page. Both look less like X, not more.

## 2. Recipients with no wallet

### 2.1 What "holding" needs

- A ZIP 324 card is a 32-byte secret whose ZIP 32 account holds the money (FORMAT §1).
- Holding it without a wallet means keeping that secret, or something that can recover it, somewhere the recipient
  can reach later, on any device. That includes inside X's iOS viewer, which has no passkeys.
- The sealed link already has this property: the secret is recoverable by whoever signs in to X as the recipient.
  What it lacks: the **sender can reclaim** while the card sits unopened (the reclaim envelope `s`), and the posted
  link is the only copy.

### 2.2 Options

| Option | Works in X's viewer | Survives a lost or wiped device | Sender can still take it back | New parts | Verdict |
|---|---|---|---|---|---|
| A. Leave the original card sealed | yes | yes, if the link post survives | **yes** (race) | none | not "keeping" |
| B. Store the opened card in browser storage | yes | **no**; Safari wipes script-writable storage after 7 days without a visit ([WebKit, 2020](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/)); whether X's web view does the same is undocumented | yes, until swept | none | cache only |
| C. Encrypt it with a passkey (WebAuthn PRF) | **no** (no passkeys there) | synced passkeys only | yes, until swept | PRF support per browser | reject as main path |
| D. Embedded-wallet key as seed (Privy/Web3Auth export) | depends on their X OAuth in the web view | yes | no after sweep | a vendor and a custodian | reject (§1.4) |
| **E. "Keep it with my X account": sweep into a new card sealed only to my id; we store the sealed envelope** | **yes** | **yes**: any device, sign in with X | **no** after the sweep | a small store of sealed envelopes per recipient | **adopt** |
| F. One long-lived wallet per X id: key = CKD of a fixed identity | yes | yes | no | a new identity kind, so a FORMAT bump | reject for now |
| G. A browser wallet (Zillions; Zucchini; WebZjs) | no (desktop extension) | seed backup | no after claim | the user installs it | list as a destination only |

**E in detail (the design for D4):**

1. After the card opens, the page offers "Keep it with my X account" beside "Send to my Zcash address" and
   "Pass it on".
2. The page creates a fresh card (new 32-byte secret), seals it **only** to the signed-in id. It has no sender
   envelope `s`, so nobody can take it back. It sweeps the old card into it: one fully shielded transaction, as a
   claim does today.
3. The page sends the sealed link fields (`n`, `h`, `r`; no secret) to the attestor under the session. The attestor
   stores them under an HMAC of the id with a server key. Only a session of that same id can list them.
   - A leak of this store reveals how many cards an unknown id keeps and when, never the money. The envelopes open
     only through the key network for that id.
   - The page also keeps a local copy and shows "copy your keep link" for anyone who wants their own backup.
4. **Later, on any device:** "Your kept cards" asks for sign-in with X, or uses the B2 session. It lists the
   envelopes and opens one through the usual key release (one tap each, the B2 rule). From there the recipient can
   send to an address (any D1 wallet) or pass it on.
5. **Costs:** one Zcash transaction per keep (ZIP 317 fee; it comes out of the card), and one key-network claim per
   later open (relayer gas, inside the existing caps).
6. **What it trusts:**
   - The same parts as a sealed card today: the attestor key, the key network, and our relayer for availability.
   - Plus our envelope store for availability only. If it is lost, the recipient falls back to the local copy or
     the keep link.

Why not F, the long-lived per-account wallet? It would give each X account one Zcash address whose key the key
network releases on sign-in. But:

- that key is fixed forever, and it cannot be rotated once the gate is locked (FORMAT §3.1);
- one leaked key drains every future payment, where per-card keys limit a leak to one card;
- senders still cannot pay it without the key, so it needs the seal anyway.

E gets the same experience with per-card keys.

Browser wallets as destinations (D1):

- **Zillions** ([anoma/zillions](https://github.com/anoma/zillions)): web app plus a Keychain extension. App
  v1.22.0 2026-12-08, audited by Taylor Hornby 2026-11-06/11-12, Ironwood, NU7 "Compatible" on ZecHub. Its
  [product doc](https://github.com/anoma/zillions/blob/main/docs/product.md) plans ZIP 324 payment links "adapted so
  the money waits in Ironwood" (§2.10, "Planned").
- **Zucchini** ([z-interface](https://github.com/zucchini-wallet/z-interface)): 5★, last push 2025-12-04, listed on
  ZecHub with an "X Tipping" feature and Ironwood support. No primary source on how its tipping works.
- **WebZjs** ([ChainSafe](https://github.com/ChainSafe/WebZjs)): 45★, idle since 2026-04-16; ZecHub lists its
  MetaMask Snap as NU7 "Not Ready".

## What changes in docs/BACKLOG.md

Made in `docs/BACKLOG.md` with this note:

- **B2** (edit): appended that this research found no outside mechanism that removes the tap. The only zero-tap
  route is a recipient hint (v=3, keyed hash of the id, never the plain id), weighed with A3.
- **B4** (new): the daily smoke (G1) re-fetches X's iOS link file and reports when a production app id claims
  `/i/oauth2/authorize` without `exclude`. That is the day "Sign in with X" opens the signed-in X app.
- **B5** (new, deferred): zkTLS and embedded-wallet logins rejected, with the reasons from §1.2 and §1.4. Re-open
  only if X ships a proof-friendly endpoint, or a provider proves the numeric id with no new sign-in on a phone.
- **D1** (edit): Zillions noted as a candidate for "send to my address" (unverified for our address check) and as a
  future paste-the-link wallet once its planned ZIP 324 links ship.
- **D4** (rewrite): "Keep it with my X account" as designed in §2.2 E, replacing the undecided "Keep it in this
  browser". Browser storage becomes a cache, not the store.

## Uncertainties (each with the cheapest test)

1. **Reclaim's X provider output:** whether its "user ID" field is the numeric `rest_id`. Read a sample proof from
   its portal (no account needed for the public provider page, but a proof needs one). Moot while rejected.
2. **Pricing for Reclaim, zkPass, Primus:** not published on their sites; third-party figures only.
3. **App Clips from X's in-app viewer:** inferred from Apple's list of launch points, not tested on a device. Fold
   into E3 (the phone probe).
4. **Storage lifetime in X's web view** (Option B): WebKit documents the 7-day rule for Safari only. Test with E3:
   write a value, come back after 8 days.
5. **Web3Auth incident root cause:** no first-party post-mortem found; figures are from press (The Block,
   2026-11-08). It does not change the verdict.
6. **X's dogfood link entry** may never ship; B4 makes the check automatic.

## Sources (read 2026-12-11)

- Reclaim: docs https://docs.reclaimprotocol.org/ ; docs repo (how-works, legacy on-chain NEAR page, CHANGELOG)
  https://github.com/reclaimprotocol/docs ; JS SDK README https://github.com/reclaimprotocol/reclaim-js-sdk ;
  Popcorn post https://blog.reclaimprotocol.org/posts/why-we-built-popcorn ; X provider listings
  https://dev.reclaimprotocol.org/provider/details/e94e776d-f040-431b-a834-8f5bed297ec3
- TLSNotary: https://github.com/tlsnotary/tlsn (release v0.1.0-beta.1, 2026-11-14) ;
  https://github.com/tlsnotary/tlsn-extension (README; `packages/plugins/src/twitter.plugin.ts`)
- zkPass: https://docs.zkpass.org/developer-guides/js-sdk/quick-start.md ; https://docs.zkpass.org/user-guidelines.md
- Opacity: https://github.com/OpacityLabs/react-native-opacity ; https://opacity.network
- Primus: https://github.com/primus-labs/zktls-js-sdk ; vlayer https://github.com/vlayer-xyz/vlayer ; Pluto
  https://github.com/pluto/web-prover ; list https://github.com/bl4ck5un/awesome-zkTLS
- zk-email: https://github.com/zkemail/proof-of-twitter
- Privy: https://docs.privy.io/authentication/user-authentication/login-methods/oauth ;
  https://docs.privy.io/wallets/overview/chains ; https://www.privy.io/pricing
- Dynamic: https://www.dynamic.xyz/docs/platform/social-providers/twitter.md ; https://www.fireblocks.com/dynamic-pricing
- Web3Auth by MetaMask: https://docs.metamask.io/embedded-wallets/authentication/social-logins/x.md ;
  https://docs.metamask.io/embedded-wallets/connect-blockchain/other.md ; https://web3auth.io/pricing.html ;
  https://status.web3auth.io ; incident:
  https://theblock.co/news/defi/2026-11-08-web3auth-says-it-frontran-hackers-by-moving-5-6-million-out-of-exposed-keplr-wallets-436029 ,
  https://forklog.com/en/keplr-suspends-google-and-apple-logins-following-reports-of-unauthorized-transactions/
- Turnkey: https://docs.turnkey.com/llms.txt (curve support)
- X: https://x.com/.well-known/apple-app-site-association (fetched 2026-12-11) ;
  https://docs.x.com/fundamentals/authentication/guides/log-in-with-x
- handles.link: https://handles.link
- WebKit storage: https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/
- Zcash browser wallets: https://github.com/anoma/zillions (README, docs/product.md, releases) ;
  https://zechub.wiki/using-zcash/wallets ; https://github.com/zucchini-wallet/z-interface ;
  https://github.com/ChainSafe/WebZjs
