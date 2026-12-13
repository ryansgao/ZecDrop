# services/bot — summoned @zecdrop reply bot

FORMAT-v1 §6 and §6.1. A sender mentions the bot with a command (`@zecdrop send @bob $10`, or `@zecdrop 0.01` under
Bob's post); the bot replies once to the sender's post, with `exclude_reply_user_ids=[recipient id]`:

- **with a request key** (`BOT_REQUEST_KEY_PATH`, the one-tap flow, design §1.3) and the recipient's numeric id:
  `Tap to confirm. Only you can approve it. https://zecdrop.ships.sh/r/<post id>#<signed request>`;
- **otherwise** (no key, the default until the `/r` page is deployed; or no recipient id): today's
  `https://zecdrop.ships.sh/s#to=<recipient id>&a=<amount>&from=<sender id>` link, ZEC only (step 1, the fallback).

It holds no money and no card secrets, has no language model, and never acts on free text. Testnet only. No
dependencies (Node 24 ESM; `package-lock.json` exists only so the shared `Dockerfile.service` can `npm ci`).

```
npm test                  # 62 tests: grammar (every reject, USD), injection, no-secret output, prices, limits, poll
                          # loop, recipient ids, 429 backoff, OAuth refresh/rotation, authorize helper, config refusals,
                          # dry run, live check, empty first poll, token save/reload/dead, per-poll read cap; signed
                          # requests (shared vector, WebCrypto check, strictness), help reply, stop, open-request limits
npm start                 # mock mode: scripted timeline, prints the replies it would post, no network
X_MODE=dry  … npm start   # real X reads with the bot's token; prints each reply instead of posting
X_MODE=real … npm start   # posts. Refuses to start without every key (Configuration)
node bin/authorize.mjs    # one-time: sign the bot account in, write its tokens (Going live, step 2)
node bin/live-check.mjs   # read-only: users/me, one mention page, X usage; prints billed fields (Going live, step 3)
node bin/request-keygen.mjs [path]   # one-time: the request key (0600, never replaced); prints BOT_REQUEST_PUBKEY
BOT_REQUEST_KEY_PATH=… npm start     # mock mode with signed requests: prints the /r replies it would post
```

## Grammar (src/grammar.js; design `docs/research/bot-design-2026-12.md` §1.2)

Only the visible text counts (X's `display_text_range`, so auto-prefixed reply mentions are not a summons).

```
post      := … MENTION command [anything ignored]
MENTION   := exactly one "@zecdrop" in the visible text      (none -> not_summoned, two+ -> ambiguous_multiple_commands)
command   := [verb] part part?        each part at most once, parts in either order
verb      := send | give | tip | pay                         (any case; only as the first token)
part      := amount | recipient | "to" recipient
recipient := "@" [A-Za-z0-9_]{1,15}                          (whole token, not the bot)
amount    := zec | usd
zec       := NUM | NUM unit | NUMunit | unit NUM              unit := zec | zcash | taz (any case)
usd       := "$"NUM | NUM"$" | NUM usd | NUMusd | NUM dollar(s)    (with a request key only; at most 2 decimals)
NUM       := (0|[1-9][0-9]{0,7})(\.[0-9]{1,8})?   bounds 0.001–1 ZEC, $1–$500
```

- Accepted: `@zecdrop send @bob 0.01`, `@zecdrop 0.01 @bob`, `@zecdrop give @bob 0.5 zec`, `@zecdrop pay 0.2 ZEC to @bob`,
  `@zecdrop @bob 0.5ZEC`, `@zecdrop send ZEC 0.5 @bob`, `@zecdrop tip 0.05` (pays the author of the post replied to).
- Only the first 5 tokens after the mention are read. The first token that is not part of the command ends it; if a
  recipient- or amount-like token is still left in those 5 (`@zecdrop 0.05 for @carol`), the post is refused
  (`ambiguous_trailing`) rather than paying someone the sender may not mean.
- **USD** (`$10`, `10$`, `10 usd`, `10USD`, `10 dollars`): with a request key it is read as cents and passed through
  **unconverted** in the signed request (`u=usd`); the confirm page prices it from the site's `GET /price/zec-usd`
  (design §3.4). A currency sign fixes the unit: `$10 zcash` is $10, `$10 zec` / `$10 taz` is a conflict (`bad_amount`).
  Without a key USD is refused (`usd_not_supported`): the `/s` link carries ZEC only, and the bot never guesses a price.
- Other rejects: `no_amount`, `bad_amount` (commas, exponents, signs, leading dots/zeros, `k`/`m`, non-ASCII digits,
  unknown word before the amount), `two_amounts`, `two_recipients`, `bad_handle` (malformed `@…` in the command),
  `amount_out_of_bounds`. Every reason has a test (`test/grammar.test.mjs`, USD in `test/request.test.mjs`).
- **Help reply** (design §1.2): the first refused command of a sender's UTC day gets one fixed reply,
  `I didn't understand that. Try: @zecdrop send @<name> $5` (`0.01` instead of `$5` without a request key): no link,
  nothing from the post, and `exclude_reply_user_ids` holds everyone else the post named. Every other refusal is silent,
  and so are posts that are not commands (`not_summoned`: the bot only in the hidden reply prefix). `@<name>` is not a
  valid handle on purpose: `@name` would mention whoever owns that account (X restricts programmatic @mentions).
- **Stop** (X developer rules; design §4.4): a post whose visible text, @mentions taken out, is only `stop`,
  `unsubscribe` or `opt out` (any case, a trailing `.`/`!`) silences the bot for that sender for good, including help
  replies; no confirmation reply. Kept in the state file, never trimmed. There is no "start".
- Then: self-sends, the bot as recipient and the bot's own posts are ignored. Recipient = the explicit handle, else
  `in_reply_to_user_id` (a quote post without a handle is ignored: the quoted author would need another expansion).

The `/s` reply is a fixed template filled only with the canonical amount and numeric ids, worded like the send page
(`Send ZEC · ZecDrop: 0.05 testnet ZEC. Only the X account you pick can open it. …`). The signed reply's words are fixed
and name no one and no amount; its link's fragment does (signed, not hidden: FORMAT-v1 §6.1).

## Signed requests (src/request.js; FORMAT-v1 §6.1; design §1.3)

`fields = v=1&n=t&p=<post id>&from=<sender id>&to=<recipient id>[&h=<handle>]&a=<amount>&u=<zec|usd>&e=<now + 24 h>`,
`fragment = fields&sig=<base64url Ed25519 over "zecdrop-request-v1" 0x00 fields>`. Ed25519 from Node's built-in
`node:crypto` (OpenSSL), so the bot still has no dependencies; signatures are deterministic, so @noble/curves in the
attestor and WebCrypto in a browser check the same bytes (one shared vector in both test suites). `h` is the command's
handle, or for a reply-target recipient the handle X includes with the mention page; it only labels the page.

The key is the bot's own (`bin/request-keygen.mjs`: PKCS#8 PEM, mode 0600, refuses to replace a file; run it again to
print the public key). It is separate from the attestor key and cannot move money: a stolen one can make fake confirm
prompts, which still need the victim's own session and tap. The public key is pinned in the attestor
(`BOT_REQUEST_PUBKEY`) and on the `/r` page; the bot's start line prints the one it signs with. A configured key path
that cannot be read stops the start (exit 2), so a typo never drops the bot silently back to `/s` links.

**Recipient id** (keyed to the numeric id, never the handle): the id X puts in the post's own `entities.mentions`
(free), else one user lookup ($0.010). Only if no id can be had (the lookup fails, or the day's budget covers the reply
but not the lookup) does the link carry `h=<handle>` instead of `to=`, with no `exclude_reply_user_ids`; the send page
then looks the handle up behind its "this is who I mean" tick (FORMAT-v1 §6, rev 8). A handle X says does not exist is
ignored.

## Limits and X prices (src/limits.js, persisted in the state file)

Per sender (design §4.4): 10 replies an hour (help replies count), 1 help reply per UTC day, 1 ZEC and $500 advertised
per UTC day; signed requests not yet confirmed: **3 at once and 10 a UTC day**. A request stops counting when the site
says it was sent (`GET https://<SEND_HOST>/api/attestor/requests/<post id>?e=<expiry>`, asked only when the sender is at
a limit; any failure keeps it counted) or when it expires (24 h). Global: 20 ZEC and $10,000 per day, and an X API
budget of $5/day.
Prices from `notes/bot-x-facts-2026-12-13.md` (checked 2026-12-12), all config:

| Item | Default | Env |
|---|---|---|
| Summoned reply with a link | $0.01 (X's announcement; the pricing table says $0.20 for URL posts, unsettled) | `BOT_REPLY_COST_USD` |
| User read: a handle lookup, and each user object X includes with a mention page | $0.010 | `BOT_USER_READ_COST_USD` |
| Mention read, per post returned | $0.005; $0.001 when the bot account owns the developer app | `X_BOT_OWNS_APP=1` |
| Daily budget | $5 | `BOT_DAILY_BUDGET_USD` |

Reads bill per resource returned, so an **empty poll costs nothing**; the bot polls every **15 s** with `since_id`
(60 polls per 15 min, X allows 300). First run with no state reads one page of 5 (only `newest_id` is needed) and
answers nothing. A 429 waits until X's `x-rate-limit-reset` (at most 15 min). Budget spent → no replies, then no
polling. One poll can overshoot the budget by at most one poll's pages (up to 5 × 100 mentions); X's own spending
limit is the hard stop.

## State, tokens and safety

- State file (`BOT_STATE_PATH`): newest mention id, last 5,000 answered post ids, the stopped senders, limit counters
  and open requests (post id, expiry). No secrets.
- Tokens file (`BOT_X_TOKENS_PATH`, separate from the state, mode 0600): OAuth 2.0 access + refresh token of the bot
  account, written by `bin/authorize.mjs`. The bot refreshes 5 minutes before expiry and once after any 401. X's docs
  do not say whether refresh tokens rotate, so every refresh's new refresh token replaces the old one on disk (tmp,
  fsync, rename) before the new access token is used. Tokens live only in private fields; errors carry HTTP statuses,
  never token text or X's bodies (tested).
- When the token handling goes wrong (all tested against a fake X; `src/auth.js` header):
  - the save fails (permissions, full disk): the bot keeps working from memory, logs `tokens_not_saved` every poll
    and saves as soon as it can (`tokens_saved`). A restart before then needs a new sign-in.
  - X rejects the refresh token because another process rotated it (the live check, `authorize.mjs --force`, run
    while the service is up): the bot reads the file again and uses the newer token (`tokens_reloaded`).
  - X rejects it and the file has nothing newer: the bot logs `fatal` and exits 3; Docker restarts it with growing
    delays, and the first restart after a new `authorize.mjs --force` sign-in runs normally.
- First run: the first poll records where the timeline stands and answers nothing older, also when it finds no mentions
  at all (a new account); every mention after it is answered.
- Reads per poll are capped at the worst-case price (post + 2 user objects), at most a tenth of the day's budget per
  poll and never past the budget. In a burst bigger than that, the newest are read and the older ones skipped
  (`mentions_capped`). A sender over a limit costs no handle lookup; a handle that is the sender's own is refused.
- At most once per mention: marked answered and counted before the API call.

## Configuration

| Env | Mode | Meaning |
|---|---|---|
| `X_MODE` | all | `mock` (default), `dry` (real reads, prints replies), `real` (posts) |
| `X_BOT_USER_ID` | dry, real | numeric id of the bot account (printed by `bin/authorize.mjs`) |
| `BOT_X_CLIENT_ID`, `BOT_X_CLIENT_SECRET` | dry, real | the bot's X app (secret only for a confidential client) |
| `BOT_X_TOKENS_PATH` | dry, real | tokens file; must hold a refresh token for `X_BOT_USER_ID` |
| `BOT_STATE_PATH` | dry, real | state file |
| `SEND_HOST` | all | default `zecdrop.ships.sh` |
| `BOT_HANDLE` | all | default `zecdrop` |
| `POLL_INTERVAL_MS` | all | default 15000 |
| `BOT_REPLY_SETTINGS` | all | default `mentionedUsers`; empty = omit |
| `X_FIELDS_PARAM` | all | `post.fields` (default, current docs) or `tweet.fields` |
| `BOT_REPLY_COST_USD`, `BOT_USER_READ_COST_USD`, `X_BOT_OWNS_APP`, `BOT_DAILY_BUDGET_USD` | all | prices, above |
| `BOT_REQUEST_KEY_PATH` | all | the request key (PEM); set = signed `/r` replies and USD; unset or empty = `/s` links |
| `BOT_NETWORK` | all | `t` (default) or `r`; signed into each request (mainnet refused) |
| `BOT_REQUEST_STATUS_URL` | dry, real | default `https://<SEND_HOST>/api/attestor/requests`; `off` = never ask (open requests then count until they expire). Mock: off |

`dry` and `real` refuse to start (exit 2, one line naming what is missing) without the user id, client id, a tokens
file with a refresh token for that id, and a state path. In `dry` the reply cost is not counted (nothing is posted);
reads and lookups are real and billed. A dry run keeps its own state file next to the real one (`bot-state.json` ->
`bot-state.dry.json`), so its test mentions and sender counters never reach real mode; real mode's first start skips
everything posted before it, so the first real test is a new mention made after `BOT_X_MODE=real` is up.

## Going live (once the owner has made @zecdrop and its developer app)

1. **X app** (developer console, signed in as @zecdrop so mention reads bill at $0.001): OAuth 2.0 on, app type
   "Automated App or bot" (confidential) or native (public), permissions read and write, callback
   `http://127.0.0.1:8977/callback` (or any URL with `--paste`). The account: "Automated" label on, bio says it is a
   bot run by the owner and links his account (X developer guidelines).
2. **Tokens**, once, signed in as @zecdrop in the browser that opens the link:
   `BOT_X_CLIENT_ID=… [BOT_X_CLIENT_SECRET=…] BOT_X_TOKENS_PATH=deploy/secrets/bot/x-tokens.json node services/bot/bin/authorize.mjs`
   It refuses to save tokens for any other account and prints `X_BOT_USER_ID`.
3. **Live check** (reads only, ~$0.03): `node bin/live-check.mjs` with the same env, or in the container (deploy/README).
   Prints the account, one mention page's billed fields (posts, included users, field names, entity ids, rate-limit
   headers) and X's usage line; exit 0 when the account and query look right.
4. **Start** in `dry` (deploy: `COMPOSE_PROFILES=bot`), mention the bot from a test post, read the would-be reply in
   the logs; then `BOT_X_MODE=real`. This is step 1 (the `/s` link) and works on its own.
5. **One-tap** (once the `/r` page is deployed): `node bin/request-keygen.mjs deploy/secrets/bot/request-key.pem`; put
   the printed `BOT_REQUEST_PUBKEY` in `deploy/.env` (attestor) and the `/r` page's pinned constant (`web/js/bot-constants.js`,
   `BOT_REQUEST_KEYS.t`, then a pages build and deploy), and
   `BOT_REQUEST_KEY_PATH=/run/bot-secrets/request-key.pem` (bot); restart the attestor, then the bot
   (deploy/README.md, "The reply bot"). Check: the bot's start line and `GET /api/attestor/pubkey`'s
   `bot_request_pubkey` show the same key; `GET /api/attestor/price/zec-usd` answers; in `dry`, a `@zecdrop send @bob $1`
   mention logs a `Tap to confirm` reply whose link opens the `/r` page. To go back to step 1, empty
   `BOT_REQUEST_KEY_PATH` and restart the bot.

**On the first real mention, check** (design §8; also printed by the live check):

1. The reply's price on the console usage line: $0.01 or $0.20. If $0.20, set `BOT_REPLY_COST_USD=0.20` (Q1).
2. The mention read price: $0.001 per post (bot owns the app → `X_BOT_OWNS_APP=1`) or $0.005 (Q2).
3. Whether the included author / reply-to user objects bill as $0.010 user reads (Q5).
4. That a `@zecdrop send @bob 0.01` mention carries `entities.mentions[].id` for @bob, so the log shows
   `id_source: "mention_entity"` and no lookup is billed (Q5).
5. That empty polls add nothing to the usage line over an hour (Q6).
6. The reply itself: under the sender's post, `reply_settings: mentionedUsers` and `exclude_reply_user_ids` accepted
   (else `BOT_REPLY_SETTINGS=`), the link opens the send page with the right recipient and amount, and a reply-prefix
   `@zecdrop` outside `display_text_range` does not summon the bot.

## Not done

- Live on X: no account yet; every X call is tested against fakes only. Field names (`post.fields`, `expansions`,
  `entities.mentions[].id`) follow docs.x.com as read 2026-12-13 and are unverified live (the live check settles them).
- The `/r` confirm page, kept-balance funding and the engine's partial spend (design §3.1, §6) are other parts of the
  one-tap build; this service only signs the request. The value limit per sender per day with step-up (design §2.2)
  lives on that page.
- "start" after "stop" (a stopped sender is never answered again; undoing it is a manual state edit).
- Prove-by-posting (`@zecdrop claim K7Q2`, design.html) is not implemented.
