# The @zecdrop reply bot — design, December 2026

Written 2026-12-13. Feeds BACKLOG E1 (the bot, being designed) and I1 (platforms). Nothing here is built yet.
X prices and rules come from X's own pages, checked 2026-12-13 (sources in section 9). The current code was read
the same day. Where a fact is uncertain, the text says so, and section 8 lists what has to be checked live.

## 0. Short version

- **What the sender does.** They post `@zecdrop send @bob $10` anywhere on X. Within seconds the bot replies with
  one link. They tap it, and a ZecDrop page opens inside the X app, already signed in. It says *"Send $10
  (0.0138 ZEC) to @bob from your ZecDrop balance"*. They tap **Send**. About 30-80 s later the money is in a card
  sealed to @bob. **That is one tap after the post.**
- **What the recipient does.** @bob was notified by the sender's post. In the thread he taps the bot's link, which
  is now his card. He signs in with X (one tap if he has before) and sees the money about 11-14 s later.
- **Confirmation: the tap on the page.** It is the only option where the money moves only from the user's own
  browser after the user says yes, and it works in X's in-app browser, which has no passkeys. A no-tap option would
  make the operator spend on the user's behalf as an everyday code path. A DM yes/no cannot move money by itself,
  and a whispered reply does not exist on X. **Honest limit:** the operator's attestor key can release any kept
  card's key without the user, today and after the planned mainnet fixes (3.1). The bot holds no money; the kept
  balance is only as safe as the operator.
- **Funding: the sender's kept balance**, a card sealed only to their X account. The page opens it in the sender's
  own browser, builds the payment there, and sends any change back to a fresh kept card. When the balance is short,
  the page shows a QR / ZIP 321 request for the gap, paid **straight into @bob's card**.
- **Cost: about $0.011 a send** if X bills a summoned reply that has a link at $0.01, which is what X has announced.
  If it bills $0.20, the cost is about $0.20-0.215. One real reply settles which. The user can pay it back as a small,
  visible ZEC fee output in the same transaction. X bills the operator in USD by card, so the ZEC has to be sold.
  Above about 290,000 sends a month, X's posting limit for one account stops the reply path whatever the money.
- **Privacy, plainly:** the sender's post makes the sender, the recipient and the amount **public on X**, even
  though the payment on Zcash is shielded. The bot's reply text repeats none of them, but its link carries all three
  (signed, readable by anyone), and it stays up if the sender deletes the post. The private ways in are the website,
  the browser extension, and a DM to the bot (private from the public, not from the operator or X).

## 1. The recommended flow

### 1.1 Step by step on iPhone (X app)

| # | Who | What they see / do | Time | Notes |
|---|---|---|---|---|
| 1 | Sender | Posts `@zecdrop send @bob $10`: in any thread, as a new post, or as a reply under @bob's post (`@zecdrop $10`) | ~10 s typing | X notifies @bob, because the sender mentioned him |
| 2 | Bot | Sees the mention, parses it with the strict grammar (1.2), looks up @bob's numeric id, and signs a request | ~1-3 s with the webhook; up to the poll interval with polling (15 s polling, about 8 s on average) | Never reads anything past the command; no language model |
| 3 | Bot | Posts one reply under the sender's post: *"Tap to confirm. Only you can approve it."* + `https://zecdrop.ships.sh/r/<id>#<signed request>` | ~1 s | The text leaves out the amount and @bob, and does not type @alice either: she is named only by X's automatic "Replying to" line (X restricts programmatic @mentions, 2026-02-23). **The link's fragment does carry sender, recipient and amount** (1.3, 7). Sets `exclude_reply_user_ids=[bob]` and `reply_settings: mentionedUsers` as today |
| 4 | Sender | Gets the reply notification and taps the link. X opens it in its in-app viewer | ~1-2 s page load | One tap, the user's own |
| 5 | Page | Checks the bot's signature and the 30-day session. Requires that the signed sender is the signed-in account and that the request is still open. Quotes the price. Starts opening the kept balance in the background | ~1.5 s session check; ~7-10 s to open the balance (key release measured 9.4-10.5 s through the relayer, NEAR.md; runs while the sender reads) | The key release happens **before** the tap (2.2). If there is no session in this viewer, the page shows **Sign in with X** (see 2.3) |
| 6 | Sender | Sees *"Send $10 (0.0138 ZEC at $725) to @bob · from your balance 0.05 ZEC · network fee 0.00003 ZEC ($0.02) · service fee $0.02"* and taps **Send $10 to @bob** | one tap | **This tap is the confirmation** |
| 7 | Page | Scans the kept card, then builds and proves one transaction in the browser with up to three outputs: @bob's new card, change to a fresh kept card, and the service fee. Broadcasts it | scan ~2-5 s, prove 25-70 s | A progress line keeps the sender on the page. The fresh kept card is saved on the site before any money moves, as Keep does today |
| 8 | Page | *"Sent. @bob can open it now."* Two optional buttons: **Tell @bob in this thread** (a compose intent, so the sender posts it at no API cost) and **Done** | — | The request link from step 3 now leads @bob to his card |
| 9 | Recipient | Opens the thread from his notification and taps the bot's link. Sees *"@alice sent you $10 in Zcash. Sign in with X to open it, no app needed"*, or one tap if he already has a session | first sign-in: X login, ~20-60 s; after that, one tap | Same page, three faces: the sender sees confirm/status, the recipient sees the card, anyone else sees "a ZecDrop request" |
| 10 | Recipient | The money shows | 10.7-13.9 s measured (STATUS) + up to 1 block (~25 s) if it is not mined yet | Then **Keep it with my X account** / Zodl / Send to my address. Moving the money needs 10 confirmations, about 4 min |

**Sender total: about 1-2 minutes from posting to sent, with one tap after the post.** For comparison, today the
sender has to open the send page, fill it in and pay from an outside wallet. With a warm kept balance, most of the
time is browser proving (step 7). Section 6 covers how to make it faster.

**A first-time sender with no balance** gets the same page, but step 6 reads *"Pay 0.0139 ZEC from any Zcash
wallet"*. It shows the existing ZIP 321 QR, a copy-address button and the funding watch (E2), all paying straight into
@bob's card. There is no browser proving, so this path is quicker once the wallet has paid. Zodl on iOS refuses
`zcash:` links, so on the same phone it is copy and paste.

**On desktop X** the same link opens in a normal browser tab, where passkeys and the session work as usual.

### 1.2 Command grammar

It stays a strict grammar. "Lenient" means it accepts more ways to write the same few things, never that it guesses.

```
post      := … MENTION command [anything ignored]
MENTION   := exactly one "@zecdrop" in the visible text (display_text_range), as today
command   := [verb] part part?        (each part used at most once; parts in either order)
verb      := send | give | tip | pay              (case-insensitive)
part      := amount | recipient | "to" recipient
recipient := "@" [A-Za-z0-9_]{1,15}               (whole token; not @zecdrop; not the sender)
amount    := usd | zec
usd       := "$" NUM | NUM "$" | NUM ("usd" | "dollars" | "dollar")     e.g. $10  $10.50  10 usd  10USD
zec       := NUM ("zec" | "zcash" | "taz") | "zec" NUM | NUM          e.g. 0.5 zec  0.5ZEC  ZEC 0.5  0.05
NUM       := (0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?   (USD: at most 2 decimals)
```

- **Tokens.** The text is split on whitespace after NFKC normalisation. Only the first 5 tokens after the mention are
  looked at, and every one of them must be ASCII. A unit glued to the number (`0.5ZEC`, `$10`) is split off.
- **Recipient.** An explicit `@handle` wins. With none, the recipient is the author of the post being replied to, as
  today. A quote post that summons the bot without a handle pays the quoted post's author. The handle is resolved to a
  numeric id once, by the bot, and only the id is used after that. The handle text goes into the signed request only
  so the page can show it.
- **A bare number means ZEC.** That keeps today's format working, and the confirm page always shows both units, so
  `send @bob 10` shows "10 ZEC (≈ $7,250)" before anyone taps. A bare number is accepted only if it is under the
  per-send cap. At ZEC ≈ $725 a person who types `10` meaning dollars is asking for 10 ZEC, so the cap must stay
  low (the bot's 1 ZEC a day is already ≈ $725) and the page must show the dollar figure large.
- **Accepted:** `@zecdrop send @bob $10`, `@zecdrop send @carol $10 zcash` (`$` beats the trailing `zcash`,
  because a currency sign fixes the unit), `@zecdrop @bob 0.5 zec`, `@zecdrop tip $2` (under Bob's post), `@zecdrop 0.05`.
- **Rejected:**
  - two amounts, or two recipients (group sends are a later idea, 5.6);
  - `$10 zec` style conflicts, except the `$… zcash` case above, which reads as USD;
  - commas (`1,000`, `0,05`), exponents, signs, leading dots or zeros, and non-ASCII digits;
  - `k`/`m` suffixes;
  - a malformed `@…` in the command slot;
  - anything over the cap or under the minimum ($1 / 0.001 ZEC; 0.001 ZEC ≈ $0.73. A $0.10 card would be worth
    less than its own 10,000-zat reserve, about $0.07);
  - any word other than the ones listed, in the first tokens.
- **Answer to a rejected command.** At most one help reply per sender per UTC day, from a fixed template with no link
  and nothing copied from the post: *"I didn't understand that. Try: @zecdrop send @name $5"*. Every other rejection
  stays silent. At $0.01 each, help replies cost a little but save the confused first-timer.

### 1.3 The signed request

The bot's link carries the request in the URL fragment, which our server never sees:
`v`, sender id, recipient id, recipient handle, amount + unit, the mention's post id, an expiry (24 h), and an
Ed25519 signature by the bot's key. **The fragment is signed, not hidden.** The link sits in a public reply, so
anyone who reads the thread can decode who pays whom and how much, and X stores the full URL behind its t.co link.
It adds nothing the sender's post does not already show, but it stays readable after the sender deletes that post. The path part `/r/<id>` is the post id. The site uses it only to find the request's
status: open, sent (and to which card), or expired.

- **Why sign it.** A plain prefilled link, which is what the bot makes today, can be forged by anyone. That is why the
  send page asks for a "this is the person I mean" tick. A valid bot signature proves that the sender typed this
  recipient and amount in their own post, so the confirm page can drop the tick. An unsigned or invalid link falls back
  to today's send page, tick included.
- **What a stolen bot key allows.** It can make fake confirm prompts. It cannot move money: the victim's own session
  and tap are still needed, and the page shows the recipient and amount. The key lives with the bot, separate from the
  attestor key.
- **One use only.** The site records "sent" against the post id, so a second tap shows the status instead of sending
  again.

## 2. Confirmation

### 2.1 The options compared

| Option | Taps after the post | Works in X's in-app viewer? | Non-custodial? | Phishing / mistake guard | Verdict |
|---|---|---|---|---|---|
| **None** (the bot sends as soon as it reads the command) | 0 | n/a | **No.** It is technically possible with the parts that exist: the attestor could vouch for a server-held app key, the NEAR key network would release the kept card's key to it, and the server would build the spend. That is exactly the operator spending for the user, as an everyday code path, so one server break-in takes every balance. (NEAR MPC cannot sign a Zcash spend itself, and a FROST 2-of-2 still needs the user's share online.) This is what Bankr does (custodial), and prompt injection drained it in May 2026 | None: a typo or a hijacked account pays out at once | Rejected by choice, not by impossibility |
| **Spending limit, pre-approved** ("up to $20 a day with no confirm") | 0 below the limit | n/a | **No**, for the same reason: the limit is enforced by whoever holds the key | Limit only | Rejected as zero-tap. Kept as a *step-up threshold*: above the user's own limit, the page asks for more (2.2) |
| **DM yes/no** (X Chat quick replies) | 1-2, in the DM | Yes (native buttons) | A "Yes" in a DM reaches the bot, and the bot cannot spend. So Yes would still have to send the user to a page, which makes it two taps instead of one | Good | Rejected as the confirmation. It also needs the user to follow the bot or have messaged it first (self-serve bots cannot open a DM), and it is free only while X's promotion lasts. Kept as the private way in (5.4) |
| **Passkey / Face ID** | 1 tap + Face ID | **No.** X's in-app viewer has no passkeys for our domain | Yes | Strongest | Not the default. Offered only as a step-up in Safari or on desktop (2.2) |
| **One-tap link page** (30-day session) | **1** | **Yes**, once the viewer has a session (not for X accounts that sign in with Google or Apple, 2.3) | **Yes for the bot and the site's code**: the key is released to this browser and the proof is built here. Not against the operator: the attestor key can release the same key elsewhere (3.1) | Signed request + sender = signed-in account + amount and handle shown on the button | **Chosen** |
| Whispered / ephemeral reply | — | — | — | — | Does not exist: every X reply is public, and `reply_settings` only limits who may reply |

### 2.2 Why the one-tap page, and its guards

- It is the only option where no server spends and that also works where most X users are (the iPhone app). The
  tap is the user saying yes and starts the build and proof. It is not a browser requirement: nothing here needs a
  user gesture, and step 5 already releases the kept card's key on page load, before the tap.
- **The prefetch needs its own guard.** Release on load only for a request that is bot-signed, still open, names the
  signed-in account as sender, and has not been released in this tab already. Otherwise any page that redirects a
  signed-in sender to an old request link can burn their 6 key releases an hour (the key still goes only to their
  own browser, so this is a nuisance, not a theft). The kept-cards page holds the same line today: it opens a card
  without a tap only from its own list (KEEP.md).
- **Guards:**
  - The signed request's sender must equal the signed-in account, or nothing can be sent.
  - The button names the amount in both units and the handle.
  - The page refuses to load inside another site's frame (`frame-ancestors 'none'`).
  - Requests expire after 24 h and can be used once.
  - The price is shown as a quote held for 60 s, then refreshed (3.4).
- **Step-up above the user's own limit** (default $50 a day, set on the kept-cards page): the page asks the sender to
  type the recipient's handle. Typing works in X's viewer. In Safari or on desktop, Face ID / passkey can replace it
  once passkeys exist on the site. That is a second tap or a few keystrokes, only for large amounts.

### 2.3 The in-app viewer, sessions and app jumps

- **In-app viewer.** X's iOS app opens post links in its own viewer, which has no passkeys, so nothing in the flow
  needs them. The first time, **Sign in with X** inside the viewer asks for the X login once. That is the existing
  `signin=full` path, and it gives a 30-day full session.
- **Every jump is a user tap.** The link in the reply is the user's tap. **Tell @bob** opens X's compose screen only
  on a tap. The page never redirects on its own after async work.
- **Google and Apple sign-ins fail in the viewer.** X staff (2026-11-20, forum thread 281487) say "Continue with
  Google" and "Continue with Apple" on x.com fail inside embedded WebViews. An X account with no password, made through
  one of those, cannot do the first sign-in inside X's viewer at all; it needs **Open in Safari** or the DM way in.
  The page should say so next to **Sign in with X** in the viewer.
- **Whether X's viewer keeps our cookie between app launches: probably, not proven** (section 8, Q4). Our session is
  a server-set HttpOnly cookie (`SameSite=Strict`, 30 days), so Safari's 7-day cap on script-written storage does not
  touch it, and `Strict` does not matter because the page reads the session with its own same-origin calls. A forum
  report (2025-11-06, cited in x-signin-2026-12.md) says X's viewer keeps cookies between visits. Against that:
  Apple forum reports (iOS 18.5-26.0) of first-party persistent cookies in WKWebView apps deleted after 1-4 weeks,
  so "30 days" is an upper bound there. The viewer's cookies are also separate from Safari's, so a sender signs in
  once in each. Script-written storage (the page's `localStorage` copies, KEEP.md) is less safe than the cookie. If
  the cookie does not last, every send from the X app means an X sign-in, and the flow is no longer swift. The
  fallbacks:
  - an **Open in Safari** tap, from the viewer's menu;
  - the DM way in, because links in X DMs open the default browser (the owner saw this on 2026-12-13);
  - the home-screen app (5.3).

## 3. Funding

### 3.1 From the sender's kept balance

The **kept balance** is the sender's kept cards: cards sealed only to their numeric X id. The site stores them only
in sealed form, under a keyed tag of the id (Keep, D4).

1. At the tap, the page asks for the kept card's key: session attestation, then relayer, then NEAR gate, then MPC,
   as on `/k` today. The browser unmasks the key with its own app key and checks it against the pinned master key.
   **The key exists only in this browser tab.**
2. The engine (new, see 6) builds one shielded v6 transaction that spends the kept card's notes to:
   - (a) the address of a **new card sealed to @bob** (face value + 10,000-zat reserve), with the sender envelope,
     so the sender can take it back if @bob never opens it;
   - (b) **change** to a fresh kept card. The page makes it, seals it only to the sender, and saves it on the site
     before any money moves, exactly as Keep does;
   - (c) the **service fee** to the operator's shielded address (3.5). This output is left out when the fee is 0
     (testnet).
3. Proving and broadcast happen in the browser's worker. No server ever sees a key, a seed or an unsealed card.
   The bot sees only the public post.

**How this stays non-custodial, and where the honest limit is.** No code path lets a server spend: the secret
exists only sealed, and the proof is made in the browser. But until the mainnet fixes in BACKLOG land:

- whoever holds the **attestor's signing key** (and its data volume) could have every kept card's key released
  (KEEP.md);
- the **testnet NEAR gate is not locked** (NEAR.md).

So today the kept balance is "the operator has no button to spend it, but the operator's keys could". **That stays
true after the mainnet fixes.** Binding the attestation to the gate and making the attestor key revocable protect
against a *stolen or leaked* key. They do not stop whoever *runs* the attestor: it is the only thing that tells the
NEAR gate "this browser is X account N", so its operator can always attest for any account, get any kept card's key
released to a key of their own, read the card from the kept-cards store, and sweep it, with no user involved. Two
more paths reach a kept card only when the user next opens the page: whoever can change the pages' code (the static
host, the deploy key) can make the tab send the key away at the tap, and a threshold of NEAR MPC nodes acting together
could derive any key. The bot adds no new hole: it holds only its own request-signing key, which cannot spend. **Call
the kept balance "held in trust by the operator", not non-custodial. Do not put real money in kept balances on
mainnet until the mainnet fixes land, and even then only behind per-account caps.**

**The trade-off, side by side (added after review, 2026-12-13).** The same operator trust already applies to every
sealed card until its recipient claims it; a kept balance only makes money sit sealed for longer.

| Way to pay a bot send | Who could move the money before it reaches @bob | Taps and apps for the sender | Fits |
|---|---|---|---|
| **Kept balance** (recommended default) | the attestor operator (as above), for as long as the balance sits there | one tap on the signed-in page, no other app | small, frequent tips; cap the balance per account |
| **Pay each send from your own wallet** (QR / ZIP 321 for face value plus reserve, straight into @bob's card) | nobody before the payment; after it, the same operator trust as any sealed card until @bob claims | one tap, then a jump to a Zcash wallet app and its own confirm (about 20-40 s more) | larger amounts, people who keep money in their own wallet |

Offer both on the same page: the kept balance when it covers the amount, the QR path always available, and the QR
path chosen by default above the per-account cap. Neither is trustless in v1; the difference is only how much money
sits sealed, and for how long.

**Why change goes to a fresh kept card.** It keeps the balance young, which matters because opening scans every
block since the card's birthday (C4: a week-old card waits over a minute). A balance that is spent from often stays
fast. Within the same page visit, the page already holds the fresh card's key, so a second send needs no new key
release. That keeps a busy sender under the relayer's limit of 6 releases an hour.

**The 4-minute gap.** New notes need 10 confirmations (about 4 min) before they can be spent. A second send within 4
minutes of the first, when all of the balance came back as change, has to wait or use the outside-wallet path. The
page says so: *"Your balance is settling, about 3 min"*.

**More than one kept card.** Keep makes one card per kept card. The page spends the youngest card that covers the
amount. If none does alone, a later engine change can spend several cards' notes in one transaction (each spend has
its own key, which shielded transactions allow). The first version merges them: the first send from `/k` sweeps the
small cards together, with the same build and change.

### 3.2 When the balance is short

The page shows the gap: *"You have $4.20. Pay the other $5.80 (0.0080 ZEC) from any Zcash wallet."*

- It uses the kept balance for its part (one tap). The **gap is paid straight into @bob's card** by ZIP 321 QR or by
  copy address + amount, and the existing funding watch waits for the card to reach face value + reserve.
- Paying the gap into the kept balance first and then sending would need a second proof and a 4-minute wait.
  **Two-source funding needs neither.** A card funded from two sources holds two notes. Its claim is still 2 actions,
  so the recipient's fee stays 2,000 zats.
- If the outside payment never arrives, @bob's card holds only part of the money. The sender's page shows "waiting
  for the rest", and the sender can take the part back with the existing reclaim copy.
- **Top up.** "Add to my ZecDrop balance" on `/k` shows a QR to a fresh kept card. It is the same flow without a
  recipient, and it is how a sender prepares for one-tap sends.

### 3.3 Who pays the Zcash fee

The sender pays both network fees: the send's transaction fee (ZIP 317, read from the crates at the current height;
about 2,000-3,000 zats for 2-3 outputs) and @bob's 10,000-zat claim reserve, which is added to the card. Whatever the
claim does not spend goes to @bob. Together that is about 0.00013 ZEC, **about $0.09 at ZEC ≈ $725, not "under one
cent"**. Of that, about $0.03-0.04 is burnt as network fees (the send's 2,000-3,000 zats and the claim's 2,000); the
rest of the reserve reaches @bob.

### 3.4 USD → ZEC price

- **Where the price is used.** Only on the confirm page, never in the bot. The bot passes `$10` through unchanged
  in the signed request.
- **Source.** The site's API returns the median of three public spot prices (for example Kraken, Coinbase, and a
  CoinGecko-style aggregator). It refuses to quote if fewer than two agree within 2%, or if any is older than 60 s.
  The page keeps its `script-src 'self'` / `connect-src 'self'` policy, because it calls only our own API.
- **When the amount is fixed.** At the tap, in ZEC. The card's value is ZEC from then on, so there is no slippage after
  the tap. Before the tap, a quote older than 60 s refreshes and the button text changes. If the price moved by more
  than 1% from the first quote the sender saw, the page shows the change before allowing the tap.
- **Manipulation.** Moving a median of three exchanges needs moving two markets. The person who would lose is the
  sender, who sees the ZEC figure before tapping. A ZEC amount in the command skips the price completely.
- **Testnet.** TAZ has no price. The page uses the mainnet ZEC price and labels it *"testnet coins, priced as if they
  were ZEC; they are worth nothing"*.

### 3.5 Service fee (if any)

This is a third output in the send transaction, shown on the confirm page as its own line (*"Service fee $0.02"*).
It goes to the operator's shielded address.

- **No extra transaction.** The operator never holds anyone's money beyond the fee.
- **The cost.** The extra output adds 1,000 zats of network fee, about $0.007 at ZEC ≈ $725: a third of a $0.02
  fee. A fee much under $0.02 is not worth collecting this way.
- **When it is charged.** Only on confirmed sends, so it never pays for requests that were never confirmed (4.4).
- **Testnet.** The fee is 0.

## 4. Cost and sustainability

### 4.1 X API cost per send

Prices are from X's pricing page and changelog (section 9).

| Item | Price |
|---|---|
| Read a mention by polling, when the bot account owns the developer app | $0.001 per post |
| Same, when another account owns the app | $0.005 |
| Mention by webhook (Activity API) | $0.005 per event. Since 2026-11-19 it also fires, and bills, for every **repost** of a post that mentions the bot; the bot must ignore reposts (the reposter did not write the command) |
| User lookup for `@bob` | $0.010 (likely $0: the mention entity in X's post object carries the user's id, as the Activity API sample shows; section 8, Q5) |
| Expanded user objects on a mention read (`expansions=author_id,in_reply_to_user_id`, which the current bot asks for) | Unpriced in the docs. Reads bill "per resource returned", so each included user may bill as a $0.010 user read: up to +$0.020 per mention. Ask for `author_id` and `in_reply_to_user_id` as post fields instead (the data dictionary lists both as fields) |
| Summoned reply, no link | $0.010 |
| Summoned reply with a link | **$0.01 according to X's announcement; $0.20 if billed at the URL rate** (section 8, Q1) |
| DM (X Chat) | Sending is free for a limited time, up to 500 a day. Each incoming message is $0.010 |

| Variant | Per send | 100 / month | 10,000 / month | 1,000,000 / month |
|---|---|---|---|---|
| **A. Recommended**: poll as app owner, id from the mention, one summoned reply with a link at $0.01 | **$0.011** | $1.10 | $110 | $11,000* |
| A, with a user lookup | $0.021 | $2.10 | $210 | $21,000* |
| A, if the link is billed at $0.20 | $0.201 | $20.10 | $2,010 | $201,000* |
| A, worst case: not the app owner, lookup, $0.20 link | $0.215 | $21.50 | $2,150 | $215,000* |
| B. Webhook instead of polling (A otherwise) | $0.015 | $1.50 | $150 | $15,000* |
| C. Reply with no link: *"Confirm on zecdrop"*; the sender opens the home-screen app (5.3), which lists open requests | $0.011 | $1.10 | $110 | $11,000* |
| D. No reply: the bot only records the request, and the sender's home-screen app shows it | $0.001-0.005 | $0.10-0.50 | $10-50 | $1,000-5,000 |
| E. Two replies (confirm, then "sent") | $0.021+ | $2.10 | $210 | $21,000* (and against X's guidelines: "Max 1 reply per interaction") |
| F. DM way in (incoming DM $0.010; a user lookup $0.010, because a DM's `@bob` is plain text; reply by X Chat, free during the promotion) | $0.020 | $2 | $200 | not possible: 500 DMs a day is about 15,000 a month |
| G. Browser extension, or the website directly | **$0** | $0 | $0 | $0 |

\* **At about 290,000 sends a month the reply path stops, whatever the price.** X allows 100 posts per 15 minutes per
user, and the bot is one user: at most 9,600 replies a day, about 290,000 a month, under the app's 10,000 per 24 h.
Bursts above 100 replies in 15 minutes queue. Past that, the bot needs Enterprise access, or most sends have to come through D or G. X's
monthly cap of 3M post reads is not the limit.

**About help replies and spam.** Each help reply (1.2) adds $0.01, at most one per sender per day. Spam mentions cost
the read only, because the bot does not reply to them (4.4).

**Starting credit.** The $20 first-purchase credit plus X's match of the first auto-recharge (up to $50) covers about
1,800-6,400 sends at variant A. The free credits expire after 3 months (changelog 2026-10-02), so they cover the
testnet phase only if it starts within 3 months of the first purchase.

### 4.2 Ways to cut it, ranked by saving

1. **Settle the $0.01-or-$0.20 question first** (section 8, Q1). It is a 20x difference, and the rest is detail.
   If X bills $0.20, the linkless reply (C) or no reply (D) becomes the default for senders who have the home-screen
   app, and new senders still get the link.
2. **Create the developer app under the @zecdrop account itself.** Reading mentions then costs $0.001, not $0.005.
3. **Poll instead of a webhook.** Poll every 15 s with `since_id`, so an empty poll returns nothing. Reads bill "per
   resource returned", so an empty poll should cost nothing (confirm on the console, section 8, Q6; the bot's code
   today charges at least one read per poll). 60 polls per 15 minutes is well under the mentions limit of 300 per
   15 minutes per user. It is 5x cheaper per mention, at the price of about 8 s of extra delay on average, and
   repost events never arrive. Move to the webhook only if that delay matters in use. Ask for ids as post fields,
   not expansions (4.1).
4. **Get the recipient's id from the mention itself** and save the $0.01 lookup (Q5). The Activity API sample's
   mention entity has `id`; check the polled post object has it too.
5. **One reply, never two.** The request link changes what it shows when the card is sent (1.1 step 9), so no
   "sent" reply is needed. The sender's optional **Tell @bob** post is made by the sender, at no API cost.
6. **Send people the free ways.** The website and the browser extension cost nothing per send. The confirm page can
   offer *"Next time: add ZecDrop to your home screen"*.

### 4.3 How users can pay for it

- **The fee.** A per-send service fee in ZEC, as a visible output in the send transaction (3.5), set to cover the
  bot's cost with some margin, e.g. $0.02 when a send costs $0.011. It is charged only on confirmed sends that started
  from the bot. The website and the extension stay free, because they cost the operator nothing at X.
- **The catch: X bills in USD, by card.** There is no way to pay X in ZEC. The operator has to sell the ZEC collected
  on an exchange that accepts it, take the USD out, and top up X's credit by card. In practice that is a monthly chore,
  and the operator carries the float and the ZEC price risk in between.
- **Keep the exposure bounded.** Set X's optional spending limit, and keep the bot's own daily budget (which exists
  already; its numbers need fixing, section 8, Q3).
- **On testnet, fees are worth nothing.** The operator pays for the testnet phase out of the starting credit.
- **Making the user's own X account pay.** X's docs mention "API Connect, where the request bills the user's own
  account" once, and explain it nowhere else (section 8, Q7). If a self-serve app can use it, every user would pay
  their own X cost and the fee would be unnecessary. Ask X before building around it.
- **Regulation.** A fee for software that never holds user funds is generally treated differently from money
  transmission, but this needs a proper check before mainnet. X's rules ask tip services to "comply with financial
  regulations".

### 4.4 Abuse limits per account

| Limit | Value | Why |
|---|---|---|
| Open (unconfirmed) requests per sender | 3 at once, 10 a day; further mentions read but not answered | Unconfirmed requests cost the operator and pay no fee |
| Help replies | 1 per sender per UTC day | Spam that triggers help replies |
| Replies from the bot per sender | 10 an hour (today: 3 an hour) | The one-tap flow makes real repeat use likely |
| Value per sender per day (mainnet) | Default $50 without step-up (2.2); hard cap set per testnet/mainnet phase | Per-card caps before mainnet (project rule) |
| Global X budget | $5/day on testnet (exists), stopping replies first, then reads (exists) | Bounds a spam wave |
| Global value advertised per day | Keep 20 ZEC on testnet (exists) | Testnet funding is finite |
| Key releases | 6 an hour per identity (relayer, exists); a page reuses keys it already holds | Bounds a hijacked session |
| Stop | A sender who replies "stop" to the bot is never answered again (X requires this) | X developer rules |

## 5. Ideas beyond the basic flow, ranked

| # | Idea | What it gives | Size | Note |
|---|---|---|---|---|
| 1 | **One link that becomes the card** (in the core flow above) | The recipient needs no second link; there is one reply, not two | in the core | Without it, a recipient needs a second post or a DM |
| 2 | **Incoming cards on the kept-cards page.** Each sealed card is also filed under a keyed tag of the *recipient's* id, so `/k` shows "@alice sent you $10" | A recipient who has never used ZecDrop, or lost the link, finds the money by signing in. A link is no longer needed for delivery | small: the same store as Keep | The operator already learns sender, recipient and amount from the bot path; for website cards this adds that link. Make it opt-in on the send page |
| 3 | **Home-screen app** (iOS 26 makes any site a web app): open requests listed, one tap each | Opens in a real browser, so the session lasts and passkeys work; with it, the cheap linkless (C) or no-reply (D) options become usable | small | Already ranked in the platforms note; turns the bot into "post, then open the app" |
| 4 | **Claim reminder + take back.** After 2 days unopened, the sender's request page offers **Remind @bob** (posted by the sender, free) and, later, **Take it back** | Money is not stranded with people who never look | small | The bot cannot DM a recipient who does not follow it, so the reminder comes from the sender |
| 5 | **Link preview showing the request.** The card's X preview says "@alice sent @bob a ZecDrop" | The recipient sees it in the timeline before tapping | small (F10 made the title) | X's preview crawler never sees the fragment, so the server would have to store sender, recipient (and amount) against the post id, which 7 rules out. F10 also changed the preview from "@bob sent you a ZecDrop" to "made a ZecDrop" because everyone in the thread reads it. A generic title only |
| 6 | **Group sends:** `@zecdrop send $1 each @a @b @c` (up to 5) | Airdrops and thank-yous in one tap | medium: N outputs in the same engine change | Each extra output adds 1,000 zats of network fee; spam risk, so cap at 5 recipients and count each against the limits |
| 7 | **Private way in by DM:** DM `send @bob $10` to @zecdrop; it answers with a link button | No public post at all; DM links open the default browser, so passkeys and Face ID work there | medium: X Chat keys for the bot, an incoming-DM handler | Works only after the user follows or messages the bot; 500 DMs a day; free only during X's promotion. The recipient learns from the sender or from idea 2 |
| 8 | **Browser extension button** (I2): "Send ZEC" on profiles and posts opens the confirm page directly | $0 per send, no public post, desktop only | already planned (I2) | Same confirm page and kept balance, no bot |
| 9 | **Faster proving:** multi-threaded WASM proving (needs cross-origin isolation headers) | Step 7 could drop from 25-70 s to roughly a third of that (estimate, to measure) | medium | Needs `COOP`/`COEP`; check that nothing on the page breaks |
| 10 | **Quote-post tipping**, already covered by the grammar's "pay the quoted author" | Tip a post you are quoting | tiny | — |

## 6. Built vs to build

**Build pace so far.** Each item below is sized from how long similar ZecDrop work took:

- the bot's first version with 17 tests: part of day 1, 2026-12-04;
- Keep (D4): built, reviewed and fixed within roughly half a day, 2026-12-12;
- QR funding (E2) and the NU8 engine rebuild (G4): one round each;
- every round found real bugs in review, so each estimate includes a review-and-fix pass.

| Part | Today | To build | Size (agent time) |
|---|---|---|---|
| Strict grammar, one command | built (`@zecdrop <ZEC> [@handle]`, 5 grammar tests) | `send`/`give`/`tip`/`pay`, `$`/usd/zec/zcash units, either order, the help reply, tests for every reject | ~1-2 h |
| Bot loop, limits, budget, mock X | built (12 tests), not live | Signed requests (Ed25519), new limits (4.4), corrected prices, "stop" handling | ~2-3 h |
| Bot live on X | not started | The owner creates the @zecdrop account and the developer app under it; OAuth refresh; deploy as a service; check field names and billing live (section 8) | ~3-4 h once the account exists |
| Confirm page `/r` (sender / recipient / other) | the prefilled `/s` link exists | Verify the signature; full-session sign-in; quote; one-tap button; status; recipient view → card | ~4-6 h |
| Request status on the site | short-link store exists | Post id → status/card, one use, 24 h expiry, nothing about the amount stored | ~1-2 h |
| Price quote endpoint | none | Median of 3, staleness and disagreement refusals, testnet label | ~1-2 h |
| Engine: partial spend | sweep only (all notes → 1 output) | Outputs to card + change + fee; WASM; regtest proof on a real node | ~4-6 h + a review round (engine changes have needed one) |
| Kept balance on the confirm page | open on `/c`, list on `/k` | Pick a card, prefetch the release, fresh change card saved first, two-source funding, the settling wait | ~3-5 h |
| Top up / Tell @bob / reminders | compose intent and QR funding exist | Wire them to the request | ~1-2 h |

**Total: about 2-3 build-and-review rounds, roughly 1.5-2.5 days of agent time.** Only the parts that need the live
account wait for the owner. The engine change and the live X checks are the two places where it could slip.

## 7. Risks

| Risk | What could happen | Mitigation |
|---|---|---|
| **Suspension of @zecdrop** | X removes the account or cuts API access. X banned apps that reward posting (2026-01-15) and removed 42,000 reply-bot accounts (2026-07-24); Bankr was suspended for a few hours in Oct 2025 | X's developer rules list "tip service that sends crypto when user requests" as allowed. The bot replies only when summoned, has the Automated label, a bio saying it is a bot and who runs it, a link to a human account, honours "stop", and never rewards posting. **A suspension removes the shortcut, not anyone's money:** cards and kept balances are opened on the site, not through the bot |
| **Impersonation** (@zecdr0p, @zec_drop) | A fake bot answers faster with a link to a look-alike site that phishes an X login | The real bot links only to the one domain; the site never asks for a seed or password; the bio says so. Register the obvious look-alike handles; report impersonators. Money can only leave from our domain's page with the user's own session and tap |
| **Prompt injection** | Text in a post tries to steer the bot | No language model; strict token grammar over at most 5 tokens; the reply is a fixed template built from ids; nothing from the post is echoed (the existing injection tests stay) |
| **Mention spam** | Floods of mentions run up read costs | Reads are $0.001 each; no reply after 3 open requests; global budget stops replies first, then reads; X's spending limit as the last stop |
| **A forged or replayed confirm link** | Someone sends the sender a link that pays a different recipient | The bot's signature over sender, recipient and amount; sender must equal the signed-in account; one use; 24 h expiry; an unsigned link falls back to the tick-required send page |
| **Price manipulation** | A skewed price makes the sender pay too much | Median of 3, refusals on staleness or disagreement, ZEC shown before the tap, amount fixed at the tap; a ZEC command skips the price |
| **Front-running a bearer link** | Anyone who sees a bearer link can sweep it | The bot path never makes bearer links: @bob's card is sealed to his id, so posting its link publicly is safe. Pass-it-on bearer links stay out of public posts, as today |
| **Hijacked X account or session** | The attacker posts commands and taps confirm | Same exposure as any X-linked balance. Bounded by the daily value limit and step-up (2.2), 6 key releases an hour, and sign-out ending every session. Passkeys help only outside X's viewer |
| **Trust in the operator's keys (pre-mainnet)** | The attestor key or the unlocked testnet gate could release every kept card | Stated in 3.1; mainnet waits for the BACKLOG fixes |
| **Privacy: public post** | **The sender's post puts the sender, the recipient and the amount on X in public, for good, searchable, even though the Zcash payment is shielded.** The chain does not reveal the amount; X does. The bot's link repeats all three in its fragment, signed but not hidden, and outlives a deleted post. The light-wallet server that relays the send sees a transaction arrive from the sender's browser seconds after a public post, which ties that post to that transaction (the amount stays hidden on chain) | Say it on the confirm page the first time. The bot's reply text names none of them; do not claim more than that. The request page *shows* outsiders only "a ZecDrop request", but anyone can decode the link. The site stores status, not the amount. The private ways in are the website, the extension, or a DM to the bot |
| **Privacy: the operator's view** | The operator's records link sender and recipient (and see the public amount) | Keep request records to post id → status, delete them after expiry plus 7 days, no amount stored. This limits what a leak of the records shows, not what the operator knows: the post id leads to the public post and the bot's own link |
| **X changes prices or rules** | The reply path gets more expensive or is restricted further ("additional restrictions on programmatic @mentions" are unspecified) | The bot is a thin layer over the confirm page; the extension and the website keep working at $0 |

## 8. Open questions to settle live (before or during the build)

1. **Is a summoned reply with a link billed at $0.01 or $0.20?** One real reply, then read the console's usage line.
   This decides between 4.1 A and C/D.
2. **Who owns the developer app?** It must be the @zecdrop account, for $0.001 mention reads.
3. **The bot's budget numbers** (`services/bot/src/limits.js`) assume $0.20 per reply and $0.001 per read. Fix them
   after Q1: a user lookup is $0.010, and a read is $0.005 if the bot is not the app's owner.
4. **Does X's iOS viewer keep our session cookie between app launches, and for how long?** A 2025-11-06 forum report
   says it keeps cookies; Apple forum reports say WKWebView apps can lose first-party cookies after 1-4 weeks. Test on
   a device: sign in, close X, reopen after a day and after a week. If it does not last, the X-app flow needs a sign-in
   every time, and the home-screen app or DM way in becomes the main path for repeat senders. Also check that the
   viewer's menu has **Open in Safari** (2.3 relies on it).
5. **Does the mention's data give the mentioned user's numeric id for free?** The Activity API's `post.mention.create`
   sample (checked 2026-12-13) has `"username": …, "id": …` in each mention entity; the older data-dictionary samples
   show only `username`. Check one polled mention. Separately: are expanded user objects (`includes.users`) billed as
   $0.010 user reads? The current bot asks for two per mention.
6. **Are empty mention polls free**, i.e. billed only per post returned? The pricing page says reads bill "per
   resource returned", so probably; confirm on the console. The mentions limit is 300 per 15 minutes per user, 450
   per app (rate-limits page, 2026-12-13).
7. **What is "API Connect"**, and can a self-serve app use it so users pay their own X cost?
8. **Where do X Chat link buttons open on iPhone**, in X's viewer or the default browser? This matters for the DM way
   in (5.7).
9. **Have X Money crypto or X Tips changed** since October 2026? Either could replace part of this.

## 9. Sources

- X API pricing: https://docs.x.com/x-api/getting-started/pricing ("Post: Create (with URL) | $0.200 per request",
  "Post: Create (summoned) | $0.010", "User: Read | $0.010 per resource", owner-of-app rate for mention reads)
- Summoned replies with a URL: https://x.com/XDevelopers/status/2044919377544261979 ("API Posting URL will be $0.20
  except for summoned replies. This will remain at $0.01."); docs.x.com/changelog 2026-04-16 ("summoned replies remain
  $0.01")
- Activity API event prices: https://docs.x.com/x-api/activity/event-pricing (`post.mention.create` $0.005/event)
- Rate limits: https://docs.x.com/x-api/fundamentals/rate-limits (100 posts / 15 min per user, 10,000 / 24 h per app)
- Summoned-reply rule: docs.x.com/changelog, 2026-02-23 ("only permitted when the original Post's author has
  "summoned" the replier")
- X Chat for bots: https://docs.x.com/xchat/migrate-from-legacy-dms/faq ("Message requests are available to
  Enterprise apps."), https://docs.x.com/xchat/bots, https://docs.x.com/xchat/chat-xdk/sending-and-receiving;
  changelog 2026-12-04 (link buttons)
- Developer guidelines: https://docs.x.com/developer-guidelines ("Tip service that sends crypto when user requests",
  automated-account requirements)
- Mention entity fields: https://docs.x.com/x-api/fundamentals/data-dictionary/reference.md (samples show `start`,
  `end`, `username`)
- Other tip bots: https://docs.bankr.bot/features/transfers ("an explicit transfer goes out right away"),
  https://github.com/farad00/zec-tip-bot
- Earlier ZecDrop notes: `docs/research/platforms-2026-12.md` (platform ranking; its secondary source on AI reply
  approval is superseded by X's developer guidelines above), `docs/research/x-signin-2026-12.md`, `docs/KEEP.md`,
  `docs/NEAR.md`, `docs/BACKLOG.md` (B2, C4, D4, E1, E2, G7)

## Checked 2026-12-13

An adversarial pass against the X facts note, the code and live sources (docs.x.com pricing, rate limits, changelog,
Activity API payloads, developer guidelines, X Chat FAQ; ZEC price from CoinGecko, $724.99, and exchange quotes
$730-745 on 2026-12-12). What changed:

1. **ZEC price was ~27x too low.** Every ZEC example assumed ~$27; ZEC is ~$725. Fixed the examples (1.1, 1.2, 3.2),
   the network fee ("well under one cent" → about $0.09 put in, $0.03-0.04 of it burnt), and the minimum ($0.10 →
   $1, because a $0.10 card is worth less than its 10,000-zat reserve). A bare `10` now reads as ≈ $7,250.
2. **Cost table:** "A, link at $0.20" is $0.201, not $0.211 (the $0.211 included a lookup A does not make). The DM
   way in (F) is $0.020, not $0.010: a DM has no mention entity, so `@bob` needs a $0.010 lookup.
3. **New cost risks:** expanded user objects on mention reads may bill $0.010 each (the current bot asks for two);
   webhook mention events also fire, and bill, on reposts since 2026-11-19; free credits expire after 3 months.
4. **Posting limit:** the binding limit is 100 posts per 15 minutes for the one bot account (~9,600 a day, ~290,000 a
   month), not the app's 10,000 per 24 h.
5. **Two replies (E) break X's guidelines** ("Max 1 reply per interaction"). The reply text no longer types @alice
   (X restricts programmatic @mentions; the "Replying to" line names her).
6. **Non-custodial claim narrowed.** The bot and the site's code never spend, but whoever runs the attestor can
   release and sweep any kept card without the user, and the BACKLOG mainnet fixes do not change that (they guard
   against a stolen key). Changing the pages' code, or a threshold of NEAR MPC nodes, are two more paths. The kept
   balance is "held in trust by the operator". The no-tap option is rejected by choice, not because it is impossible.
7. **The tap is not a browser requirement,** and the key release happens on page load, before it. Added a guard so a
   redirect to an old request link cannot burn the sender's 6 releases an hour.
8. **In-app viewer:** X accounts that sign in with Google or Apple cannot sign in inside X's viewer (X staff,
   2026-11-20). The session cookie probably lasts (server-set HttpOnly, not under the 7-day cap; a forum report says
   it persists), but WKWebView apps have lost first-party cookies after 1-4 weeks, and the viewer's cookies are
   separate from Safari's. Q4 now says how to test it.
9. **Privacy:** the bot's link fragment carries sender, recipient and amount in a public reply and outlives a
   deleted post, so "the reply repeats none of them" was false. The relaying light-wallet server can tie the post to
   the transaction by timing. A link preview naming people or amounts (idea 5) is out: the crawler never sees the
   fragment, and F10 already removed names from the preview title.
10. **Q5/Q6 partly answered:** the Activity API mention entity carries the user id; reads bill per resource returned
    (empty polls likely free); mentions limit 300 per 15 minutes per user.
11. **Fee output:** the extra output costs about $0.007, a third of a $0.02 service fee.

Held up: the $0.01 summoned-reply-with-link price (changelog 2026-04-16 and X's post; the pricing table is still
silent), $0.001 owned reads and their condition, $0.005 post reads and webhook events, $0.010 user reads, the 3M
monthly read cap, the $20 + $50 credits, Enterprise-only message requests, the crypto tip row and automated-account
rules in X's guidelines, and the 30-80 s / 10.7-13.9 s timings against STATUS.
