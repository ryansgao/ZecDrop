# Where ZecDrop should meet people next — platforms, December 2026

Researched 2026-12-12 from live sources (URLs inline and in "Sources"). Feeds BACKLOG I1 (rank the platforms) and
I2 (build the first one). Nothing here was built or installed.

Premise, from testing on 2026-12-12: on an iPhone, "Sign in with X" opens x.com in Safari and asks for an X login
(no hand-off to the X app); a link tapped in an X DM opens the default browser, not X's in-app viewer; few people will
install a wallet app only to claim a card. So **the no-app claim in the browser is the main path**, and a platform is
worth building only if it puts that path in front of more people or makes it shorter.

## 1. Ranking

| # | Platform | Verdict | One-line reason |
|---|---|---|---|
| 1 | **X itself: a richer link preview** (`summary_large_image` on `/d/<id>`) | **do now (with the UI pass)** | Every recipient meets ZecDrop as a link inside X, ~90% of them in the mobile app where nothing else can reach them; zero platform risk, small effort |
| 2 | **Chrome / Chromium extension on x.com** (thin: "Send ZEC" on profiles and posts, a badge on ZecDrop links) | **first new platform to build (I2)** | The only way to put a ZecDrop button inside X; one build covers ~83% of desktop browsers; but desktop only, and prior art on X shows small uptake, so keep it thin |
| 3 | Progressive Web App / Add to Home Screen | do, small | Nearly free on top of the site (iOS 26 makes any site a web app); helps returning senders and kept cards, not first contact |
| 4 | Wallet integrations: Zodl (upstream ask) | ask upstream, don't build | Zodl users are the likely senders, but the change is in Zodl's apps; the browser path stays primary |
| 5 | X reply bot `@zecdrop` | **in: designed** (owner's choice, 2026-12-12; design note `docs/research/bot-design-2026-12.md`; X announced summoned replies with a link stay $0.01, unconfirmed until one real reply) | The owner wants it as the easiest way to start a card for people on X. The research found it allowed when summoned; costs and risks to design around: a post with a link costs $0.20, except a summoned reply ($0.01 announced), a bot account risks suspension, and the sender's own post already notifies the recipient (details below) |
| 6 | Firefox extension (port of #2) | after #2 | Same codebase with WXT; 5.6% of desktop; AMO asks for buildable source for bundled code and WASM |
| 7 | Telegram bot (no Mini App) | later | 1B users, but Mini Apps with crypto must be TON-only; a plain bot adds little over pasting a link, and sealing to a Telegram user needs a new identity type |
| 8 | Zillions / Zconnect (Zcash browser wallet) | watch | Would let a desktop sender fund a card in one click, but Zconnect is a draft and the Keychain has 2 Firefox users |
| 9 | Safari extension | no | Needs a Mac app wrapper and App Store review; does not reach the X iPhone app, where iPhone users read X |
| 10 | Discord bot | ~~no~~ first slice live on testnet (2026-12-25) | Section 3.6: policy read, replies are free and can be private, OAuth proves a numeric id |
| 11 | Farcaster mini app | no | ~100–250k monthly users, operator looking for a new owner since Aug 2026, Base left the mini-app spec; EVM-first |
| 12 | Solana-Blinks-like surface on X | **reject** | The pattern is dead: Phantom discontinued Blinks, Dialect's extension left the Chrome Web Store in Apr 2026 with 2,000 users |

## 2. Recommendation

**Top pick: make the X link preview carry the card.** Recipients meet ZecDrop as a link in a post, reply or DM; on a
phone that link renders as an X card before anyone taps it. Today `/d/<id>` serves `twitter:card` `summary` with no
image, so X shows a small text card.

**Plan (top pick).** Switch `/d/<id>` to `twitter:card` `summary_large_image` with a 1200×628 PNG (2:1, JPG/PNG/WEBP,
no SVG) that says what the post is: "Claim ZEC · ZecDrop", the amount the link states ("says", as the title does),
and a clear "Open the card" call to action — designed in the UI pass (H1) so it matches the pages. Start with one
static image (no per-card rendering, no new server code beyond the meta tag and a file under the site's own origin;
the image carries no secret). If the design wants the amount in the picture, render per-card on the API host with
`resvg` (Apache-2.0, maintained) from an SVG template, cached by card id — never a third-party image service, so no
outside server sees which card is viewed. Check: fetch `/d/<id>` as `Twitterbot/1.0` (the existing e2e test), then one
real post from an X account in the final review, on an iPhone (X app) and a Mac (x.com). About two hours of agent work
plus design review.

**First new platform (I2): a thin Chrome extension.** v1 does three things on x.com only: (a) a "Send ZEC" button on
a profile and in a post's action row that opens `https://zecdrop.ships.sh/s` in a new tab with the handle filled in;
(b) a ZecDrop badge on posts that carry a ZecDrop link, opening the claim page in a new tab; (c) nothing else. **No
key, link fragment or claim ever runs inside the extension or the x.com page**: the extension only opens our pages,
which keep their strict CSP (`script-src 'self'`, no third-party script). That keeps it reviewable in one sitting and
honest about its single purpose. Build it with **WXT** (MIT, 10.8k★, pushed 2026-12-12) so the Firefox and Edge
builds come from the same code; take x.com DOM handling cues from **Control Panel for Twitter** (2.7k★, pushed
2026-12-12, ~57k Firefox users), which has tracked X's markup for years. Permissions: host `https://x.com/*` only, no
`tabs`, no `<all_urls>`, no remote code. Check: unpacked install, a profile button opening a prefilled send page, a
badge on a test post, then a Web Store listing. About a day of agent work, plus Web Store review time (days).
An inline claim card inside the timeline (v2) is possible only in an extension-owned frame or the side panel, never
in x.com's DOM (see 4.2); build it only if v1 shows people use the extension.

## 3. Platform by platform

### 3.1 X itself

**Reach.** 550M monthly active users for X and Grok combined as of March 2026 (SpaceX S-1, the first filed figure
since 2022; [digitalapplied summary](https://digitalapplied.com/blog/twitter-x-statistics-2026-marketing-data-points)).
About 90% of X use is mobile ([vidpros](https://vidpros.com/x-com-statistics/), secondary); of x.com *web* visits in
the US, 43% are desktop and 57% mobile web (Semrush data, Aug 2026, via
[spyessentials mirror](https://sem1.spyessentials.ai/website/x.com/overview/)).

**Link preview — what it adds.** The card renders inside the X app before any tap, so it is the one surface every
recipient sees, on every device. `summary_large_image` is the documented, reliable card type; `player` and `app`
cards are niche or gated ([patrickstox guide](https://patrickstox.com/technical-seo/on-page/meta-tags/twitter-cards/),
[seology 2026 guide](https://seology.ai/blog/twitter-card-meta-tags-guide-2026)). Risk: none beyond X changing card
rendering. Since late 2025 X's iOS app opens links in its own WebView (v11.42 moved off SFSafariViewController;
[X dev forum](https://devcommunity.x.com/t/issue-regarding-deep-links-failing-due-to-in-app-browser-changes-in-x-for-ios/252070),
[PhoneArena](https://www.phonearena.com/news/x-doesnt-want-you-leaving-anymore-even-when-you-click-away_id175020)),
which is why the claim page must work there without passkeys.

**Reply bot — what it adds and costs.** Since 2026-02-23 self-serve API apps may reply only when the post's author
mentions or quotes the bot ([piunikaweb](https://piunikaweb.com/2026/02/24/x-api-blocks-automated-spam-replies/),
[fireply](https://fireply.ai/blog/x-api-reply-restriction-2026)). X's April 2026 automation rules require prior written
approval for *AI* reply bots and bar keyword-triggered replies (secondary:
[soloop](https://www.soloop.io/blog/x-automation-rules-for-ai-agents); X's own help page refused automated reads). A
deterministic summoned bot that never reads reply text is outside the AI clause. Price, from
[X's pricing page](https://docs.x.com/x-api/getting-started/pricing): post $0.015, **post with a URL $0.200**,
summoned post $0.010 (the page does not say whether a summoned post with a URL pays the URL rate; X's own announcement says it does not: "API Posting URL will be $0.20 except for summoned replies. This will remain at $0.01", [@XDevelopers](https://x.com/XDevelopers/status/2044919377544261979), and changelog 2026-04-16. Unconfirmed until one real reply, see `bot-design-2026-12.md`). What it adds over
the website: discovery in the thread. What it does not add: notifying the recipient, because the sender's post
already @mentions them. Research verdict was to keep it off; the owner chose to build it (2026-12-12) as the easiest way
for people on X, so these rules and prices are constraints for its design, not a reason to skip it.

**X Money** (Visa Direct P2P inside X, US Premium users since mid-2026) is fiat only, no crypto announced
([crypto.news](https://crypto.news/x-money-launches-us-payments-with-yields-up-to-6/)). Not a channel, but it sets
the expectation that "pay a handle" is one tap.

### 3.2 Chrome and other Chromium browsers (extension on x.com)

**Reach.** Desktop browser share, Nov 2026: Chrome 67.65%, Edge 12.61%, Opera 1.88% (StatCounter,
[desktop](https://gs.statcounter.com/browser-market-share/desktop/worldwide)); Brave ~1% (Oct). One Chromium build
covers ~83% of desktop. It reaches no phone user of the X app.

**What it lets people do that the site cannot.** Start a card from the recipient's profile or post (no copying the
handle); notice a ZecDrop link in the timeline. It cannot prove the user's X identity from their x.com session
without zkTLS-style machinery that an earlier note rejected (see `x-proof-and-walletless-2026-12.md`), so "Sign in
with X" stays on the claim page.

**Prior art — the uptake numbers are the main finding.**

| Project | What it did on X | Outcome |
|---|---|---|
| Dialect Blinks extension | Rendered Solana "blinks" inline on x.com | 2,000 users at removal from the Chrome Web Store, 2026-04-09; last update 2024-11-11 ([chrome-stats](https://chrome-stats.com/d/mhklkgpihchphohoiopkidjnbhdoilof)) |
| Phantom wallet | Rendered blinks on X behind an experimental toggle | "Phantom has discontinued support for Blinks" ([Phantom docs mirror](https://phantom-e50e2e68.mintlify.app/developer-powertools/solana-actions-and-blinks)) |
| Dialect's founder, mid-2025 | — | "99%+" of blink interactions happened in sites and apps, not on Twitter via the extension ([post](https://x.com/aliquotchris/status/1948802003720630670)); see also [Blockworks on discoverability](https://blockworks.com/news/lightspeed-newsletter-solana-blinks-twitter) |
| Alby (Lightning wallet extension) | Tipping button on Twitter profiles | 40,000 Chrome users, 1,451 Firefox ([chrome-stats](https://chrome-stats.com/d/iokeahhehimjnekafflcihljlcjccdbe), AMO API); its site-specific "batteries", Twitter included, were **removed 2025-04-28** ("fix: remove battries from extension", [repo](https://github.com/getAlby/lightning-browser-extension)) |
| Primus Pay (Dec 2026) | Send to an X handle; recipient proves the account with the Primus extension (zkTLS) | Live, EVM chains; recipient must install an extension ([KuCoin repost](https://www.kucoin.com/news/insight/BTC/6ad716d47866080007024584)) |
| handles.link (Dec 2026) | Pay an X/Google/GitHub handle; escrow until the owner links a wallet | Website + agents, **no extension** ([handles.link](https://handles.link)) |
| Control Panel for Twitter | General x.com UI extension | ~57k Firefox users (AMO API), maintained since 2021: x.com-modifying extensions survive store review |

Reading: an X extension is a *sender convenience* for people already on desktop, not a growth channel. Teams with far
more reach (Solana Foundation + Dialect, Phantom, Alby) shipped one and pulled back; newer "pay a handle" products
(handles.link) skip the extension entirely.

**Store policy (Chrome Web Store program policies, read 2026-12-12,
[link](https://developer.chrome.com/docs/webstore/program-policies/policies)).** No ban on crypto wallets or payment
extensions; prohibited are crypto *mining* and, since 2026-08-01, real-money gambling and prediction markets
([CryptoBriefing](https://cryptobriefing.com/google-bans-prediction-market-chrome-extensions/)). Crypto items are not
featured. Rules that bind us: a single, narrow purpose; the narrowest permissions; no remote code (MV3: full
functionality discernible from submitted code, no `eval` of fetched strings); no obfuscation; don't mimic browser or
OS UI; user data only for the stated purpose. Modifying a third-party site is allowed (the ad and affiliate rules are
the ones that restrict injection). Risk: **low–medium** — crypto plus x.com host access draws manual review.

**X's side.** X has no published rule against client-side extensions; it can break selectors any day (the reason to
lean on maintained DOM handling and keep the extension thin).

**Effort.** v1 thin: ~1 day of agent work with WXT. v2 inline claim: several days plus a security review.

### 3.3 Firefox and Safari extensions

- **Firefox**: 5.64% of desktop (StatCounter, Nov 2026). WXT builds it from the same code. AMO requires the buildable
  source of any bundled, minified or compiled code ([source submission](https://extensionworkshop.com/documentation/publish/source-code-submission/)),
  which matters only if v2 bundles the card WASM. Do after Chrome.
- **Safari**: 7.63% of desktop. A Safari Web Extension ships inside a Mac/iOS app through App Store review; App Store
  guideline 3.1.5(i): "Wallets: Apps may facilitate virtual currency storage, provided they are offered by developers
  enrolled as an organization" ([guidelines](https://developer.apple.com/app-store/review/guidelines/)). Safari on
  iOS runs extensions, but iPhone users read X in the X app, whose WebView runs none (content blockers don't work
  there either, per the forum post in 3.1). Not worth it.

### 3.4 Progressive Web App / Add to Home Screen

Since Safari 26 (iOS 26, Sept 2025) "every website added to the Home Screen opens as a web app", with no manifest
requirement; Web Push works only for Home Screen web apps; passkeys work in both
([WebKit, Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/),
[openpwa](https://openpwa.net/news/pwas-on-iphone-what-works-and-what-does-not-october-2026/)). Install stays manual
(no prompt on iPhone). Gains: a ZecDrop icon for returning senders and for kept cards; optional push ("your card was
opened") later. Limits: links tapped in X never open the installed web app; a Home Screen web app on iOS keeps its own
storage, apart from Safari. Risk none; effort ~2 hours (manifest, icons, start URL). No service worker is needed for
v1; if one is added it must not cache any page that can hold a key.

### 3.5 Telegram

Telegram passed 1B monthly users (Mar 2025); Web3 Mini Apps report 100M+ monthly users (TON Foundation, Sept 2026;
[report](https://cryptocurrencey.com/ton-mini-apps-pass-100m-monthly-active-users-on-telegram/)). **Mini Apps with
crypto functionality must use TON exclusively and connect wallets only through TON Connect; "regular Telegram bots
that do not have a Mini App component are exempt"**
([Telegram blockchain guidelines](https://core.telegram.org/bots/blockchain-guidelines)). So a Zcash Mini App is out;
a plain bot could hand out links, which people can already paste. Sending *to a Telegram user* (sealed like the X
cards) would need a new identity type checked from Telegram's signed login data — new attestation and gate work, a
week or more. Later, if demand shows up there.

### 3.6 Discord

**Read 2026-12-25 (replaces the text below):** the [developer policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy)
never mentions crypto, so tipping is neither banned nor approved; the
[monetization policy](https://support.discord.com/hc/en-us/articles/10575066024983-Monetization-Policy) bars charging for
"Facilitation of financial asset transfers" (no bot fee). A user-installed app works in servers, DMs and group DMs without
the bot being added, replies cost nothing, and OAuth `identify` gives a stable numeric id, so a card could be sealed to a
Discord id with a new identity type. Unsolicited bot DMs are not allowed. **Tested 2026-12-25:** in a server that never added the app, a
follow-up to the sender's command is a normal public message with a button and a real @mention, unless the server took "Use
External Apps" from its members (then only the sender sees it; the bot says so before anyone pays). Not tested: whether the
@mention pings the recipient (it needs a second account).

~200M monthly users. Discord's developer policy page refused automated readers (also reported in
[NapkinStack/flet#15](https://github.com/NapkinStack/flet/pull/15)); its gambling rules count virtual currency with
real-world value. No identity we seal to, and nothing a bot adds over pasting a link. No.

### 3.7 Farcaster mini apps

Farcaster was sold to Neynar on 2026-01-21; on 2026-08-17 Neynar started looking for a new owner; Base stopped
honouring the Farcaster mini-app spec on 2026-04-09; last solid usage figures are ~100k daily (Oct 2025) and ~250k
monthly (Dec 2025) ([cherry.fun timeline](https://cherry.fun/learn/blog/what-happened-to-farcaster/),
[paragraph](https://paragraph.com/@arcabot/base-and-farcaster-split-the-mini-app-stack)). Small, EVM-first, unstable
ownership. No.

### 3.8 A Blinks-like surface on X

See 3.2: the extension-rendered "actions on X" model has been abandoned by its own authors. `@solana/actions`
(npm 1.6.6) last changed 2025-06-02; `@dialectlabs/blinks` 0.22.5 last changed 2025-04-11 and its GitHub repo no longer
resolves. Reject.

### 3.9 Wallet integrations

- **Zodl** (iOS/Android): redeems pasted `gift.zodl.com` links; tapping a link does not redeem and iOS refuses incoming
  `zcash:` links (see `wallets-2026-12.md`). The useful upstream asks: open the redeem screen from a tapped
  `gift.zodl.com` universal link, and accept a link copied from any host whose fragment has the `v=1` form. This
  helps people who already hold Zodl — the likely *senders* — and costs us only an issue or PR. Reach: largest
  dedicated Zcash wallet audience found (~22k X followers, same note).
- **Zillions** (Anoma, browser wallet + Keychain extension, launched 2026-10-27): the **Zconnect** draft
  (`window.zconnect`: `requestAccounts`, `signPczt`, `trialDecrypt`; [forum, 2026-07-23](https://forum.anoma.net/t/zconnect-as-a-standard-web-wallet-interface-for-zcash/2734))
  would let our send page ask a desktop wallet to fund a card without a QR scan. It has no payment-request method yet,
  and the Keychain shows **2 users** on Firefox (AMO API, 2026-12-12). Watch.
- **Zingo** (mobile and desktop): receives to a unified address (the "send to my address" path); no gift-link
  redemption found. Nothing to integrate.

### 3.10 Other Zcash-on-X projects (for positioning)

- **TIPZ** ([tipz.cash docs](https://www.tipz.cash/docs)): tip pages per X handle; creators sign in with X and set a
  Zcash address; other tokens via NEAR Intents. No extension, no bot.
- **zec-tip-bot** ([farad00/zec-tip-bot](https://github.com/farad00/zec-tip-bot)): testnet reply-bot tipping, both
  sides link wallets first.
- **LiveZEC** ([forum](https://forum.zcashcommunity.com/t/livezec-zec-shielded-tipping-for-streamers/56747)):
  QR tipping for streamers.

None lets a recipient with no wallet claim in the browser; that remains ZecDrop's difference, and it lives on the
website — which is why the platforms worth building first are the ones that point at it (the preview, a thin
extension, a Home Screen icon).

## 4. Security notes for any extension

1. **Permissions**: `host_permissions: ["https://x.com/*"]` and `storage` only (v1 needs not even `storage`). No
   `tabs`, `scripting` on demand only if needed, no `<all_urls>`. For contrast, Alby asks for all sites, `tabs`,
   `nativeMessaging` ([chrome-stats](https://chrome-stats.com/d/iokeahhehimjnekafflcihljlcjccdbe)).
2. **Never put an unsealed key into x.com's DOM.** A content script's JavaScript runs in an isolated world, but the
   DOM is shared: anything it renders there is readable by x.com's scripts and by every other extension with x.com
   access. The ZIP 324 rule that a page seeing an unsealed key loads no third-party script cannot hold inside x.com.
   v1 therefore only opens our own pages; a v2 inline claim must live in the extension's side panel or an
   extension-origin frame, both under the extension's own CSP.
3. **No remote code**: MV3 forbids it; any WASM (the card library) is bundled and allowed through `'wasm-unsafe-eval'`
   in the extension pages' CSP; nothing is fetched and executed.
4. **Links in posts are `t.co`-wrapped**: detect ZecDrop links from the link card's domain and the displayed URL, never
   by following `t.co` (that would leak browsing to a server).
5. **Phishing look-alikes**: a ZecDrop badge on a post is a claim about a link the extension did not create; label it
   by the destination host, and open only `https://zecdrop.ships.sh` (and the later production domain).

## 5. Repos evaluated

| Repo | Stars, last push (2026-12-12) | Verdict |
|---|---|---|
| [wxt-dev/wxt](https://github.com/wxt-dev/wxt) | 10,851★, 2026-12-12, MIT | **adopt** for the extension (one codebase → Chrome, Edge, Firefox, Safari) |
| [PlasmoHQ/plasmo](https://github.com/PlasmoHQ/plasmo) | 13,360★, 2026-12-12, MIT | alternative; WXT preferred (framework-agnostic, Vite) |
| [insin/control-panel-for-twitter](https://github.com/insin/control-panel-for-twitter) | 2,727★, 2026-12-12 | reference for x.com DOM handling |
| [getAlby/lightning-browser-extension](https://github.com/getAlby/lightning-browser-extension) | 585★, 2026-12-04, MIT | reference: removed its Twitter tipping in 2025 |
| [solana-developers/solana-actions](https://github.com/solana-developers/solana-actions) | 145★, 2024-11-11, Apache-2.0 | reject (idle; pattern abandoned) |
| [Slynoscode/SolTip-](https://github.com/Slynoscode/SolTip-) | 1★, 2026-05-09, MIT | reject (toy) |
| [farad00/zec-tip-bot](https://github.com/farad00/zec-tip-bot) | 0★, 2026-10-31, MIT | reference (Zcash testnet tip bot) |
| [primus-labs/zktls-js-sdk](https://github.com/primus-labs/zktls-js-sdk) | 32★, 2026-12-04 | reference (handle payments via an extension proof) |
| [anoma/zillions](https://github.com/anoma/zillions) | 11★, 2026-12-11, GPL-3.0 | watch (Zconnect) |
| [ChainSafe/WebZjs](https://github.com/ChainSafe/WebZjs) | 45★, 2026-04-16, Apache-2.0 | reject (idle; its MetaMask Snap not NU7-ready) |
| [vercel/satori](https://github.com/vercel/satori) | 14,282★, 2026-12-11, MPL-2.0 | option for per-card preview images |
| [linebender/resvg](https://github.com/linebender/resvg) | 4,263★, 2026-12-12, Apache-2.0 | **adopt if** preview images are rendered per card |
| [kvnang/workers-og](https://github.com/kvnang/workers-og) | 356★, 2025-06-12, MIT | reject (idle) |

## 6. Gaps

- No official X-only MAU; no official desktop/mobile split for X (only third-party web-traffic estimates).
- Zillions Keychain's Chrome Web Store user count was not retrievable; Firefox shows 2.
- ~~Discord's developer policy text could not be read.~~ Read 2026-12-25, section 3.6.
- Whether X charges the $0.20 URL rate on a *summoned* reply is not stated on the pricing page.
- Chrome Web Store review time for a crypto + x.com extension is not published; plan for days.

## Sources

- X: [pricing](https://docs.x.com/x-api/getting-started/pricing) · [reply restriction, Feb 2026](https://piunikaweb.com/2026/02/24/x-api-blocks-automated-spam-replies/) · [automation rules summary](https://www.soloop.io/blog/x-automation-rules-for-ai-agents) · [in-app browser change](https://devcommunity.x.com/t/issue-regarding-deep-links-failing-due-to-in-app-browser-changes-in-x-for-ios/252070) · [link view](https://www.phonearena.com/news/x-doesnt-want-you-leaving-anymore-even-when-you-click-away_id175020) · [card types](https://patrickstox.com/technical-seo/on-page/meta-tags/twitter-cards/) · [users, S-1](https://digitalapplied.com/blog/twitter-x-statistics-2026-marketing-data-points) · [x.com traffic split](https://sem1.spyessentials.ai/website/x.com/overview/) · [X Money](https://crypto.news/x-money-launches-us-payments-with-yields-up-to-6/)
- Browsers and stores: [StatCounter desktop](https://gs.statcounter.com/browser-market-share/desktop/worldwide) · [Chrome Web Store policies](https://developer.chrome.com/docs/webstore/program-policies/policies) · [prediction-market ban](https://cryptobriefing.com/google-bans-prediction-market-chrome-extensions/) · [AMO source submission](https://extensionworkshop.com/documentation/publish/source-code-submission/) · [App Store guidelines](https://developer.apple.com/app-store/review/guidelines/) · [Safari 26 web apps](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/) · [PWAs on iPhone, Oct 2026](https://openpwa.net/news/pwas-on-iphone-what-works-and-what-does-not-october-2026/)
- Prior art: [Dialect Blinks extension stats](https://chrome-stats.com/d/mhklkgpihchphohoiopkidjnbhdoilof) · [Phantom: Blinks discontinued](https://phantom-e50e2e68.mintlify.app/developer-powertools/solana-actions-and-blinks) · [Dialect founder](https://x.com/aliquotchris/status/1948802003720630670) · [Blockworks](https://blockworks.com/news/lightspeed-newsletter-solana-blinks-twitter) · [Alby stats](https://chrome-stats.com/d/iokeahhehimjnekafflcihljlcjccdbe) · [handles.link](https://handles.link) · [Primus Pay](https://www.kucoin.com/news/insight/BTC/6ad716d47866080007024584) · [TipLink blinks](https://twitter.com/TipLinkOfficial/status/1806729870610710534) · [Peanut links](https://docs.peanut.to/how-to-use-peanut-links) · [TIPZ](https://www.tipz.cash/docs) · [LiveZEC](https://forum.zcashcommunity.com/t/livezec-zec-shielded-tipping-for-streamers/56747)
- Other platforms: [Telegram blockchain guidelines](https://core.telegram.org/bots/blockchain-guidelines) · [TON mini apps 100M](https://cryptocurrencey.com/ton-mini-apps-pass-100m-monthly-active-users-on-telegram/) · [Farcaster timeline](https://cherry.fun/learn/blog/what-happened-to-farcaster/) · [Base / Farcaster split](https://paragraph.com/@arcabot/base-and-farcaster-split-the-mini-app-stack) · [Discord policy note](https://github.com/NapkinStack/flet/pull/15) · [Zconnect](https://forum.anoma.net/t/zconnect-as-a-standard-web-wallet-interface-for-zcash/2734) · [Zillions launch](https://crypto.news/zcash-zillions-browser-wallet-ledger-support/)
- User counts for Firefox add-ons: `https://addons.mozilla.org/api/v5/addons/addon/<slug>/` (`average_daily_users`), read 2026-12-12.
