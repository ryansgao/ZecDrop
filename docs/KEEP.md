# "Keep it with my X account" (BACKLOG D4)

Design note, 2026-12-12. Research and the options weighed: `docs/research/x-proof-and-walletless-2026-12.md` §2.2
(option E). This note says what was built and where each rule lives.

## What it does

A recipient with no Zcash wallet opens a sealed card and taps **Keep it with my X account** (claim page, beside "Send
to my Zcash address" and "Pass it on"). The page:

1. checks that this browser's sign-in session is the account that opened the card (`POST /api/attestor/session`);
2. makes a fresh card in the claim engine (`passOnCard`: new 32-byte secret, birthday = the scanned tip), and checks
   with the card module that the address the money will go to is the address of that secret;
3. seals the secret **only** to the signed-in X id (`sealCard` with `linkMeta({ network, height })`, the same v=2
   envelope as any card; no sender envelope `s`), and builds the link fields `v=2&n=<n>&h=<birthday>&r=<envelope>`;
4. keeps those fields in the page and saves them in this browser under the old card's address (`localStorage`, so a
   retry reuses them, and a reload too where this browser's storage works) and sends them to the site (`POST /api/attestor/keeps { link }`), which keeps them for that account; the page
   checks the answer (`x_id` is the account, `id` is its own hash of the fields) and only then marks the saved copy
   `stored`;
5. only then sweeps the old card into the new card's address: one fully shielded transaction, as "Pass it on" does.
   Once the transaction is handed to the network, the card joins this browser's backup list (shown on `/k` beside
   the site's list), so a keep the site refused never leaves an empty card there.

The old card is then empty, so the sender's reclaim copy opens a card with nothing on it ("It was already claimed, so
there is nothing left to take back"). The new card has no reclaim copy, so nobody but that X account can ever open it.

Later, on any device: **Your kept cards** (`/k`) asks for an X sign-in (or uses the 30-day session already on the
browser), lists the account's kept cards, and one tap on a card opens it on the claim page through the usual key
release. From there it is sent to an address or passed on like any card.

No new cryptography, no change to the link format: a kept card is an ordinary v=2 sealed link with only the recipient
envelope (FORMAT-v1 §2 already allows `s` to be absent), and it opens through the same claim page.

## Why the money moves only after the site has the card

A kept card's key exists only sealed. If the money moved first and the site's write then failed, the money would sit in
a card whose only copy is in one browser's storage. So the write comes first; any failure there (signed out, the store
full, a limit, a wrong answer) moves nothing and says so. A retry reuses the same kept card (held by the page, and saved
in this browser under the old card's address), and the site's write is idempotent, so a retry never makes a second kept
card, even where this browser's storage is blocked or full. Only a reload in a browser that cannot store anything can
make a second one: it holds no copy of the first. The site still holds the first, empty (nothing moved into it), and
it is listed under Your kept cards; the money moves into the card of the tap that succeeds.

The copy in this browser is not proof that the site holds the card. Every Keep tap sends it to the site again unless
this browser already holds the site's checked answer for that exact card (`stored`), and a reload shows a card as kept
only then. A card made on a try whose write failed (the store full, the site unreachable) is reused, unshown, on the
next tap, which writes it first like a new one.

## What the site keeps, and who can read it

`services/attestor/src/keeps.js`, file `keeps.jsonl` next to the attestor key (same persistent volume).

| Question | Answer |
|---|---|
| What is stored | The canonical fragment `v=2&n=<t\|r>&h=<height>&r=<envelope>`, its id, an owner tag, the time, and since when the owner's pages call it empty. Nothing else: the parser takes exactly these four keys, so a `key=` (a card secret), an `s=`, an amount, a sender, a proof or any other key is refused (400 `bad_keep`), and so is a request body with any field besides `link` |
| Id | base64url(SHA-256(`"zecdrop-keep-v1"` ‖ 0x00 ‖ fragment)[0..12]), 16 characters; write-once: the same fragment again for the same account returns the same id, any other reuse is 409 `keep_id_taken` |
| Owner tag | hex HMAC-SHA256(keep key, `"zecdrop-keep-owner-v1"` ‖ 0x00 ‖ numeric X id). The keep key is its own file, `keeps-key.json` (0600, created on first start), not derived from the attestor's signing key, so a new attestor key does not make every kept card unlistable. If the key file is missing while `keeps.jsonl` holds cards (a partial restore, a file deleted by hand), the attestor refuses to start and says to restore the key file: a new key would make every card in the store unlistable for its owner while they still count toward the caps |
| Who may write | A request from the pages' own origin (as for `/session*`), carrying a **full** sign-in session; it is filed under the session's id, never one from the request. A sender session (the send page's one-hour sign-in) is refused (401 `sender_only_session`) |
| Who may list | `POST /keeps/list` with a full session of that id: it returns that id's cards only, newest first |
| What a leak shows | The file alone: how many cards some unknown ids keep, since when, and when they were emptied. File and key file: which ids keep cards. Neither opens a card: each envelope opens only through the key network for its X id (FORMAT-v1 §3). **The whole volume does**: it also holds the attestor's signing key, and with that key anyone can sign an attestation for any X id, have every kept card's key released and take the money. Short links in the same volume already carried this risk; kept cards are new in that they are never posted anywhere, so this store is the one list of them. The `attestor-data` volume and every backup of it need the same protection as the attestor key |
| Empty label | When a page of the owner spends a kept card, or opens it and the chain says it was spent, it tells the site (`POST /keeps/empty`), so the owner's other devices list it as "Empty now" instead of the amount they remember, and do not open it for a balance. The site takes the owner's word and shows the label to nobody else; it learns roughly when a card was spent. A page that finds money on a card listed as empty clears the label, after its first hour |
| Lifetime | No expiry: a kept card has no on-chain expiry and this is its store. Append-only, **never rewritten**: a line that does not parse or no longer matches its id is skipped on load (and logged as `keeps_skipped_on_load`), and stays in the file. A file whose last line has no newline (a crash during an append) gets one before the next line, and so does the file after an append that failed in a running attestor (a full disk, an I/O error: that request is refused, and nothing moves), so a torn line is the only one lost, never the next, acknowledged card. Nothing deletes a kept card |
| Availability | If the store is lost, the recipient falls back to the copy in the browser that kept it (listed on `/k` as "this browser only") or a keep link they copied. Losing both loses the way to the card: the reason the page offers "Copy your keep link" |

## Bounds

| Bound | Value | Where |
|---|---|---|
| Size per entry | fragment ≤ 300 characters (a kept fragment is ~280); JSON body ≤ 16 KB | `src/keeps.js`, `src/http.js` |
| Entries per account | 200, then 507 `keeps_full_for_account` | `KEEPS_PER_ACCOUNT` |
| Entries in all | 50,000 (~20 MB), then 507 `store_full` | `KEEPS_MAX` |
| Writes per address, changes of the empty label included | 60 an hour (429 `keep_rate_limited`) | `src/keeps.js` |
| Writes per account | 50 a day (429 `keep_account_daily_limit`) | `src/keeps.js` |
| Writes for the whole site | 2,000 a day (429 `keep_daily_limit`) | `src/keeps.js` |

The two day limits count stored cards only, as the short-link store's site day does (F10): a repeat of a card the
account already keeps, a 409 or a 507 costs them nothing, and a repeat is answered even when the day is used up, so the
claim page's second POST of a card whose first answer it could not check still gets its answer.
`KEEPS_MAX` and `KEEPS_PER_ACCOUNT` must be positive whole numbers or the attestor does not start. When a bound is hit
the claim page says so and moves nothing; the card can still be sent to an address or passed on. Each write is logged as
`keep_put` with an `ip_tag` (no X id, no fragment); a full store as `keep_store_full`. Since nothing expires, the store
also logs `keeps_high_water` (count and cap) once when a write reaches 80% of `KEEPS_MAX`, and on every start while it
is past that, so an operator can raise the cap before keeps are refused.

Known limit (not built): the caps count every kept card, funded or not, and nothing can be hidden or deleted. About 250
accounts at 200 cards each fill the store for good, and 40 accounts at 50 a day use the site's daily writes. Either
refuses keeps safely (nothing moves). Counting only funded cards needs a chain read in the store, and a hide record
needs its own design; both are left for after the first live run.

Unlike the short-link store, a write needs a full X sign-in session, so filling the store takes signed-in X accounts:
50 a day each, 200 at most each.

## Separate from the short-link store

Both stores share a design (content-addressed ids, write-once, bounded, append-only JSONL next to the key), but they
are two files with two parsers: short links are public (anyone with the id reads them), expire, and their file is
rewritten when a full store prunes expired entries (never on load, since F10); kept cards are private to one account,
never expire and are never rewritten.

## Sign-in for the kept-cards page

`GET /api/attestor/oauth/start?return_to=<site>/k&signin=full`: the same X sign-in as the send page's `signin=1`, with no
card parameters, but its callback sets a **full** 30-day session (the one a claim's sign-in sets), because the page
must then open cards. It returns to `/k#signed_in=1`; the page removes the fragment at once. In X's in-app viewer this is
the same redirect sign-in as on the claim page: no passkey is involved anywhere in keeping or opening.

## One tap from the list

The list's "Open this card" button writes `{ f: <fragment>, t: now }` to `sessionStorage` (this tab, this origin) and
goes to `/c#<fragment>`. The claim page reads and removes it at load; if it names this very card and is under two
minutes old, and a full session exists, it opens the card at once instead of showing "Open the card as …". Another site
cannot write this tab's storage, so a page elsewhere still cannot make a signed-in browser spend key releases.
