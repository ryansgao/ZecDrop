# Try ZecDrop (test network)

ZecDrop sends Zcash to an X account. You make a card for someone's @handle, put money in it, and post the link on X.
Only that X account can open it: they sign in with X once, and the money is theirs to keep, pass on or send to a
wallet.

This guide is for people evaluating ZecDrop before it is public. Everything runs on Zcash's **test network**: the
money is test ZEC (TAZ), worth nothing, and the site cannot move real money. About 20 minutes; best done in pairs.

Site: **https://zecdrop.ships.sh** · Send: `/s` · Open: `/c` · Your kept cards: `/k`

On Discord instead of X? See **[ZecDrop on Discord](#zecdrop-on-discord)** at the end: it is shorter.

## What you need

- An X account. X's screen asks for read access (it lists the posts and accounts you can view); ZecDrop reads only
  your numeric account id, then gives the access back. It cannot post, follow or send messages for you.
- A phone or a computer: Safari, Chrome or Firefox. Opening a card inside the X app uses X's own viewer, which asks you
  to sign in to X again there, and Google or Apple sign-in may not work in it: tap **Open in Safari** if it gets stuck.
- A **test-money link**: ask the person who shared this guide with you. It holds about 0.02 test ZEC and starts with
  `https://zecdrop.ships.sh/c#`. Anyone who has the link can take its money, so keep it to yourself. (Got a
  `gift.zodl.com` link instead? Open `https://zecdrop.ships.sh/c#` followed by everything after its `#`.)
  Test ZEC normally comes from a public faucet ([Fauzec](https://fauzec.com)), but since the test network's 11 Dec
  2026 upgrade it pays on the old chain, so its coins never reach a card. Until it follows the upgrade, the only test
  money is what the project hands out; without a link you can still make cards, post them and open them (they show
  "nothing on the Zcash network yet").
- A friend's X @handle to send to, or your own to try both sides (see step 1.4).

## 1. Make a card for your friend

1. Open https://zecdrop.ships.sh/s.
2. Under "How will you send it?", choose **Post to @handle**.
3. Optional, recommended: **Sign in with X**. The card then shows your friend "@you — checked with X" before they open
   it, so they know it is really from you.
4. **Who gets it**: your friend's @handle. If the page says it could not look up @handles, type their numeric X id
   instead. **Sending to yourself?** Empty the field **Reclaim copy goes to: your X account** first: signing in fills it
   with your own account, and a card to yourself cannot also carry a reclaim copy for you.
5. Amount: **0.01**. Tap **Make card**.
6. The card is made. Its funding request asks for 0.0101 ZEC (0.01 plus a 0.0001 reserve for the network fee). Keep
   this tab open.

## 2. Send it

The page numbers this part itself: **1. Post it, 2. Fund it**. Post first: for a year the short link also leads to your
reclaim copy (when the card has one: signing in fills that field), so money you put in later cannot get stranded if you close the page.

Tap **Post to @friend** (it says **Post on X** when you typed a numeric id; that post names nobody, so tell your friend
yourself), or copy the link and send it in a DM. The post shows a short link with a preview. No reclaim copy (for
example, you did not sign in)? Save the reclaim backup (step 3 on the page): without it you cannot take the money back.

## 3. Put the test money in it

1. Back on the send page, tap **Copy card address**. Keep this tab open.
2. In a new tab, open your test-money link. The page reads the network and shows its amount (about 0.0201 ZEC: 0.02
   plus the fee reserve). This takes from a few seconds to a minute: the older a card, the more blocks it reads.
3. Tap **Send to my Zcash address**, paste the card address, and tap **Send the money there**.
4. On the send page, the card goes from "waiting" to "seen in a block" (often within a minute), then "funded" once it has 10
   confirmations (about 4 minutes; it may say "more than asked": the extra goes to your friend).

The test network is sometimes much slower: since an upgrade on 11 Dec 2026 it has been flooded with large test
transactions, and a block can take several minutes to include ours. The main network is not affected.

## 4. Open a card someone sent you

1. Tap the link (on X, or paste it into your browser).
2. Before you sign in, the page shows what the link claims ("the link says 0.01 ZEC") and who it is from: "— checked
   with X" when the sender signed in; otherwise "the link says it is from …", or "not given" when the link names nobody.
3. Tap **Sign in with X** and approve. The card opens and shows the real amount, read from the network.
4. Choose what to do with the money:
   - **Keep it with my X account**: the money moves into a new card only your X account can open. Find it later on any
     device at https://zecdrop.ships.sh/k after signing in with X.
   - **Pass it on**: makes a new gift link (anyone with it can claim it). The money moves only after you copy or share
     the new link, or tick "I have saved this link", and tap the move button.
   - **Send to my Zcash address**: if you have a test-network wallet.
   - **Copy link for Zodl**: for the Zodl wallet app. Zodl is a main-network wallet and does not open test cards (it shows "Wrong Network"); on testnet, claim in the browser.

The next card you open in the same browser needs one tap, with no trip to X (your sign-in lasts 30 days; "not you?"
signs you out everywhere).

## Things worth trying

- Edit a card link and open it: on the send page open **Long link**, copy it, change `a=0.01` to `a=5`. The page then
  says "the link says 5 ZEC" (it only repeats the link), and after sign-in the card refuses to open.
- Open a card sent to someone else: it refuses too.
- Open a card from inside the X app (tap it in a post or a DM).

## What we would like to hear

- The name: does "ZecDrop" work for you?
- Where you got stuck, or what you had to read twice.
- What you expected a page to say, and what it said instead. Screenshots help.
- Whether the waits felt too long, and where.

Send it to the person who shared this guide.

## Limits you might meet

- One X account can make 20 sign-in proofs an hour and 24 a day (an open uses 1 or 2). Over it, the page says so; the
  card stays sealed and safe.
- A card can be tried 6 times an hour per X account.
- A whole room on one network (one Wi-Fi) counts as one visitor for the network reads: 60 a minute, and 60 new short
  links an hour. With many send pages open at once the page may say the server is busy; wait a minute.
- These limits stop one account from using up the site's test budget; they are on purpose.

## ZecDrop on Discord

Send test ZEC to someone in any Discord chat you are both in: a server (nobody has to add ZecDrop to it), a group or a
DM. About 15 minutes, most of it waiting for the test network.

1. **Add ZecDrop to your account:**
   https://discord.com/oauth2/authorize?client_id=1585944937084616808 and choose **Add to My Apps**.
2. **Put some test money in your balance.** On https://zecdrop.ships.sh/k tap **Sign in with Discord**, then **Add to my
   ZecDrop balance**, then **Copy address**. In a second tab open your test-money link, tap **Send to my Zcash address**,
   paste the address and tap **Send it there**. Back in the first tab, wait until it says
   the money is in your balance: about 5 minutes. (Have a Zcash testnet wallet? Skip this and pay from it in step 4.)
3. **In the chat, type `/zec send`**, pick your friend from the list, and give the amount: `0.01`. ZecDrop's reply is
   visible to you alone.
4. Tap **Pay**. On the page, sign in with Discord if it asks, check who gets it, and tap **Send**. Keep the page open.
5. About a minute later a message naming your friend appears in the chat. They tap **Open it**, sign in with Discord, and
   the money is theirs: keep it, pass it on or send it to a wallet.

Good to know:

- Only the Discord account you picked can open the card. You can take the money back until they do: open the same card
  yourself, signed in as the sender.
- Some servers hide messages from apps people bring themselves. ZecDrop tells you before you pay; use a DM there.
- On a phone, stay on the payment page until it says **Paid** (up to two minutes). Nobody has tried this on a real phone inside
  Discord's app yet: if the page misbehaves there, open it in Safari or Chrome, and tell us.
- No message after a minute? Tap **Post it** in ZecDrop's reply, or send your friend the card's link from the page.
- ZecDrop cannot read or write in your chats. It sees your command and your Discord account number and name.
