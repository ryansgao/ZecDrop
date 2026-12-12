# Short links and the X preview card (BACKLOG A3 + A4)

Design note, 2026-12-12. Decision: **a short path `/d/<id>`**, served by the API host, whose server copy holds only the
sealed link's public fields. It is what the send page posts; the long link stays valid and is offered beside it. The
other two options were measured and not taken.

## The problem

A first-time recipient sees "a random looking link … after a website I've never heard about" (owner's feedback,
2026-12-11). Two separate things make it look that way:

1. **Length.** The v=2 sealed link is all fragment: 312 to 682 characters (table below).
2. **No preview card.** X shows a card only for a URL whose server returns Open Graph / Twitter meta tags in its HTML.
   The fragment (`#…`) never reaches a server, so every sealed link today posts as bare text, with no title, no
   sender and no amount. X's crawler identifies as `Twitterbot/1.0`, reads only the HTML it is sent (no scripts, no
   `<meta http-equiv="refresh">`), falls back from `twitter:*` to `og:*`, and its apps show the title but not the
   description (third-party guides, 2025-2026; X's own card docs answered 402 when fetched on 2026-12-12).

So length alone is the smaller half: only a path the server can see fixes the preview.

## Measured lengths

`node packages/seal/scripts/link-lengths.ts` builds real v=2 links with this repo's seal and measures them on
`https://zecdrop.ships.sh` (amount `0.05`, `from` five characters, sender proof for a 19-digit X id):

| Link | Characters |
|---|---|
| v=2, recipient only | 312 |
| v=2, + reclaim copy (today's default) | 562 |
| v=2, + reclaim copy + sender proof (A2) | 682 |
| v=2, recipient only + sender proof | 432 |
| **short path `https://zecdrop.ships.sh/d/<16-character id>`** | **43** |

An envelope is 185 bytes = 247 base64url characters.

## Options

| Option | Length | Preview card | Cost |
|---|---|---|---|
| Drop the sender envelope unless asked | 562 → 312 (−250) | no | The sender loses reclaim by default: unclaimed money then depends on the optional backup. Still 312 characters of fragment. |
| Denser encoding | −12 per envelope (247 → 235 in the 79 symbols a fragment allows without escaping, minus `&` `=`), about −24 in all | no | Uses `'` `(` `)` `!` `*` `,` `;` `:` `@`, which auto-linkers and chat apps cut a URL at. About 4% shorter, more fragile. |
| **Short path `/d/<id>`** | 43, whatever the card | **yes** | Availability: the short link works only while the site's store has the copy. |

Only the short path makes the preview possible, and it makes the other two pointless (the posted length no longer
depends on the envelopes). So reclaim stays on by default and the encoding stays base64url.

## What the server holds, and why it cannot open a card

`POST /api/attestor/drops { link: <fragment> }` stores the link's canonical fragment: `v=2`, `n`, `h`, the envelopes
`r` and `s`, `a`, `from`, and `p` (FORMAT §2.2). That is exactly what the long link already shows to anyone who sees
the post. Opening a card needs the key network to release `d` for the recipient's identity, which needs an
attestation of the recipient's X sign-in: nothing in the store helps with that. The store accepts only v=2 links
(fields bound into the envelopes) on testnet or regtest, checks each envelope's shape and that its `U` is a valid G2
point, and refuses anything else. The page sends the fragment only when "Make card" is tapped in Post mode; Send by
message never touches it.

## Integrity: a changed server copy refuses to open, like an edited link

- **The id is the content's hash**: the first 12 bytes of SHA-256(`"zecdrop-drop-v1"` ‖ 0x00 ‖ fragment), base64url,
  16 characters. The send page computes it itself and posts the short link only if the server answers with that id
  and path; otherwise it posts the long link. Ids are write-once: the same link again returns the same id, and a
  different link with a colliding id is refused (409), never overwritten.
- **The server re-checks on load and on every read** that a stored line still hashes to its id, so a copy changed on
  disk is not served (attestor test: raise `a=` in the file, the drop is gone, the untouched one still opens).
- **If the server itself hands out changed fields anyway**, the claim page gets them in the fragment of `/c` and
  behaves exactly as for an edited long link (A1): before sign-in the amount and sender are "the link says …", and
  after the key release the envelope's AEAD fails and the page says the link was changed (e2e test: the `/d` answer
  rewritten in flight to `a=10000000`; the card refuses to open).
- Not covered by the hash: an operator who controls the server could serve a whole other card sealed to the same
  recipient. That is the same as posting a different link; the claim page shows that card's own on-chain balance once
  it opens, and its sender proof only if the attestor really signed it.

## The preview (A4)

`GET /d/<id>` (forwarded to the attestor; the pages host must forward `/d/*` like `/api/*`) returns a small HTML page:
`og:*` and `twitter:*` tags (`twitter:card` = `summary`), and a `<meta http-equiv="refresh" content="0; url=/c#…">`
plus an "Open the card" link, so a person lands on the claim page with the full link. Its CSP is
`default-src 'none'; style-src 'self'`: no script or image, only the site's own stylesheet (`/css/pages.css`, served by
the pages host, which is the page's origin through the `/d` forward; H1 fix 14); it never sees an unsealed key (the
claim page, which can, is unchanged). `Cache-Control: no-store, no-transform`: without `no-transform` Cloudflare's Web
Analytics injected its beacon script into the page, which the CSP then blocked (seen 2026-12-12; H1 fix 15). The API host's front (`deploy/envoy.yaml`) sets the same header on every answer, since its value replaces the service's. A refresh within the same site is not a jump to another app, and nothing runs before it.

| Link | Title | Description starts |
|---|---|---|
| sender proof verifies (A2), testnet | `@bob made a ZecDrop that says 0.05 testnet ZEC` | `@bob (X account #5678) was signed in with X when making this link.` |
| no proof, or it does not verify | `A ZecDrop: the link says 0.05 testnet ZEC` | `The sender is not checked.` |
| no amount in the link | `@bob made a ZecDrop` / `A ZecDrop for one X account` | as above |

Both end: "Only the X account it was sealed to can open it; the amount is read from the Zcash network when it opens."
With a reclaim copy (`s`) in the link, a second account can open it too, so that sentence reads "Only the X account it
was sealed to, and the X account the sender chose for a copy to take it back, can open it; …". ~~"…and the sender's own
account (to take it back)…"~~ (G2 review: nothing in the link binds whose the reclaim copy is; a sender proof covers the
copy's bytes, not the id it is sealed to, so the page and the preview name it as the account the sender chose).

- **Sender:** named only when the sender proof (FORMAT §2.1) verifies on the server, with the attestor's own key and
  mode, for a testnet link, which is the claim page's own rule (it pins the same key). Without that, no sender at all:
  `from=` is text anyone can write, so even "the link says from @bob" is left out of the preview. Handles are shown
  lowercased, with the account number, as on the claim page.
- **Amount:** always "says". The A2 proof does bind `a` (it signs the hash of every link key, `a` included), so with
  a verified proof the amount is the checked sender's own statement and the title attributes it to them. Neither the
  proof nor the AEAD says the card holds it: only the chain does, and the chain is read when the card opens.
- Not yet: a preview image. Without `og:image` X shows the small text card; an image needs a design choice.

## Availability, and the long link

The short link depends on the store and the API host; the long link depends on neither. So:

- The send page posts the short link and shows the long one, open, under "Long link" with its own copy button. If the
  store refuses or does not answer within 5 s, the long link is posted instead and the page says why.
- Old long links (v=1 and v=2) open on `/c` exactly as before; nothing in the claim page changed.
- **Reclaim availability.** A posted long link carries the sender's reclaim copy (`s`) itself. A posted short link
  reaches it only while the store keeps the entry: `DROPS_TTL_DAYS` (365 by default) from creation, and not at all if
  the attestor's volume is lost. Cards have no on-chain expiry, so money can outlive that. The send page therefore
  says so where it asks the sender to post first ("for 365 days the short link also leads to your sealed reclaim
  copy … copy the long link below or save the reclaim backup"; the number is the store's own `keep_days` answer), and
  shows the long link open rather than tucked away. A card made without a reclaim copy says it has none. The same
  holds for the recipient: after expiry the post's short link opens nothing, and only a long link the sender kept
  still does.
- Not chosen: keeping drops that carry `s` with no expiry. It does not cover a lost volume, and since anyone can
  write well-formed drops (below), a store filled with them would then stay full for good instead of for a year.

## Growth bound

| Bound | Value | Where |
|---|---|---|
| Size per entry | fragment ≤ 1,024 characters (a full v=2 link with proof is ~680); JSON body ≤ 16 KB | `src/drops.js`, `src/http.js` |
| Entries | at most 20,000 live entries (~16 MB of JSONL); when full, expired entries are pruned first, else 507 `store_full` and the page posts the long link | `DROPS_MAX` |
| Expiry | 365 days from creation, then `/d/<id>` answers "This short link has expired or was mistyped" (the long link still works) | `DROPS_TTL_DAYS` |
| Writes per address | 60 an hour (a room behind one NAT still gets a link per person; beyond it, long links) | `src/drops.js` |
| Writes for the whole site | 2,000 stored links a day (only a write that stores a new link counts: a malformed one, a repeat or a 507 does not; a repeat is answered when the day is used up) | `src/drops.js`, `src/server.js` |
| Reads per address | 600 `/d` reads a minute, a bucket of their own (not the sign-in routes' 240) | `src/drops.js` |
| Writes per id | once (content-addressed; a repeat is a no-op) | `src/drops.js` |
| Who may write | the pages' own origin only (`Origin`, `Sec-Fetch-Site`), as for the sign-in session routes | `src/server.js` |

Reads (`/d/<id>`) have their own per-address minute (600; about two reads per card: the send page's check of a new short
link, then the recipient's open; X's crawler reads every posted link from a few addresses) and need no origin (X's
crawler sends none). It is apart from the sign-in routes' 240, so a room behind one NAT opening its links never uses
up its sign-ins, nor the other way round. Over it, `/d/<id>` answers 429 with a small HTML page ("Too many short links were opened from this network in the last minute. Try again in a minute, or ask the sender for the longer link."), never a JSON body.

The bounds are not written from settings that could lift them by mistake: `DROPS_MAX` and `DROPS_TTL_DAYS` must be
positive whole numbers, or the attestor does not start (`20k` would otherwise be no cap at all, and a too-small expiry
would hide every older entry, and the next prune of a full store would remove them from `drops.jsonl`).

**Accepted risk: anyone can fill the store.** `Origin` and `Sec-Fetch-Site` stop other web pages, not a script, and
any well-formed v=2 link with valid G2 points is accepted. A writer with a few addresses can use the site's 2,000
writes a day and fill 20,000 entries in about ten days; the store then answers 507 until entries expire, up to a
year. Nothing becomes unsafe and nothing already stored is lost: new cards just post the long link, as when the store
is down. Each refusal is logged as `drop_store_full` (with the entry count), and each write as `drop_put` with an
`ip_tag` (an HMAC of the address under a key that lives only in the running process: buckets can be told apart, the
address is not kept). Making writes harder (a sender session, or a proof `p`, beyond a small anonymous quota) is left
until the log shows this happening.

**Per-address limits depend on the visitor's address reaching the attestor.** Envoy sets `x-forwarded-for` from
`cf-connecting-ip`, and the attestor keys every per-address limit on it with an IPv6 address cut to its /64 (one IPv6
host holds a whole /64). Requests arrive through the pages host's own forward of `/api/*` and `/d/*`; if that forward
reaches the tunnel with one shared address instead of the visitor's, every writer shares one 60-an-hour bucket and
every `/d` read one 600-a-minute bucket. Checked so far only with a local Envoy; the live check is in
`deploy/README.md`.

The store is `drops.jsonl` next to the attestor key, in the same persistent volume: ~~append-only~~ appended to, and
rewritten only by a prune (below). A last line torn by a crash or a full disk during an append is skipped alone, and the
next link starts a new line (as in `keeps.jsonl`; since the G2 review). Loading never writes
it: a line that does not match its id, fails today's checks or looks expired is only left out of memory (logged as
`drops_skipped_on_load`), so a code change or a clock that is wrong at start loses nothing. The file is rewritten
only when a full store prunes entries that have expired; lines it could not read are carried over verbatim then, and so
are lines that only looked expired at load (within the ttl of the newest line the file held), so a clock still wrong at
that prune loses nothing either.
