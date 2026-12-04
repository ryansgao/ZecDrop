# services/bot — summoned @zecdrop reply bot

FORMAT-v1 §6. A sender replies under someone's post with `@zecdrop <amount> [@handle]`; the bot replies once to the
sender's post with `https://<host>/s#to=<recipient id>&a=<amount>&from=<sender id>` and
`exclude_reply_user_ids=[recipient id]`. It holds no money and no card secrets, and never acts on free text. No
dependencies (Node 24 ESM).

```
npm test              # 17 tests: grammar, prompt injection, no-secret output, limits, poll loop, real-client wire shape
npm start             # mock mode: scripted timeline, prints the replies it would post
X_MODE=real X_BOT_USER_ID=<id> X_BOT_USER_TOKEN=<user token> SEND_HOST=zec.to npm start     # poll loop, 60 s
```

## Grammar (src/grammar.js)

Only the visible text counts (X's `display_text_range`, so auto-prefixed reply mentions are not a summons).

1. exactly one `@zecdrop` mention token — none or two+ → ignore the post;
2. next token = amount: `0|[1-9]\d{0,7}` with optional `.` and 1–8 digits, ASCII only; bounds 0.001–1 ZEC by default;
3. if the token after that starts with `@`, it must be a whole handle (`[A-Za-z0-9_]{1,15}`) → explicit recipient,
   resolved to a numeric id by user lookup; a malformed `@…` token rejects the post rather than falling back.
4. everything else is ignored. Otherwise recipient = `in_reply_to_user_id`. Self-sends, the bot itself and the bot's
   own posts are ignored. Rejections are silent (no error replies: they cost money and are spam).

The reply is a fixed template filled only with the canonical amount and two numeric ids.

## Limits (src/limits.js, persisted in the state file)

Per sender: 3 replies per hour, 1 ZEC advertised per UTC day. Global: 20 ZEC per day, and an X API budget of $5/day
(reply with a URL $0.20, each post/user read $0.001; all config). Budget exhausted → no replies, then no polling.

## State and safety

- State file (`.dev-data/bot-state.json`): newest mention id, last 5,000 answered post ids, limit counters. No secrets.
- At most once per mention: marked answered and counted before the API call.
- First run with no state records the newest mention and answers nothing (no replies to history).
- The user token lives in a private class field; it never appears in replies, logs or state (tested).

## Mocked / not done

- Only the mock client and a fake-`fetch` test exercise the real client; no live X account yet.
- X's docs now name the field list `post.fields` and move `author_id`/`in_reply_to_user_id` to `expansions`; the client
  sends that and accepts both `referenced_posts`/`referenced_tweets`. `X_FIELDS_PARAM=tweet.fields` switches back if
  the live API wants the old name. Unverified live.
- `reply_settings: "mentionedUsers"` on the bot's reply is unverified live (set `BOT_REPLY_SETTINGS=` to omit).
- OAuth 2.0 token refresh for the bot account is not implemented (user tokens last 2 h without `offline.access`).
- Prove-by-posting (`@zecdrop claim K7Q2`, design.html) is not implemented.
