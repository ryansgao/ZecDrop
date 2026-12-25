# Sealed card format, version 1 (draft, 2026-12-04, rev 2), the v=2 link (rev 3, 2026-12-11), the sender proof (rev 4, 2026-12-11), the short link (rev 5, 2026-12-12), kept cards (rev 6, 2026-12-12), the G2 review (rev 7, 2026-12-12), the send link's handle hint (rev 8, 2026-12-12), the bot's signed request (rev 9, 2026-12-13) and Discord accounts (rev 10, 2026-12-25)

The one contract every part of this repo shares. Change it only by bumping `v`, or (rev 4) by an optional key that is
never needed to open a card.

**What the site uses (testnet; deployed `b005ab2`, plus the rev 7 changes once the G2 fixes are deployed):**

| Link | Made by | Form | Section |
|---|---|---|---|
| Plain card link (send by message) | send page, Send by message; claim page, Pass it on | `https://gift.zodl.com/#v=1&key=…&height=…[&amount=…]`; our claim page opens the same fragment as `/c#…` | 1, 7 |
| Sealed link | send page, Post to @handle | `https://<host>/c#v=2&n=t&h=…&r=…[&s=…][&a=…][&from=…][&p=…]` (`v=1` links still open) | 2, 2.1, 3 |
| Short link | send page, Post to @handle, when the site stores the sealed link | `https://<host>/d/<16-character id>` | 2.2 |
| Kept card | claim page, Keep it with my X account | a sealed `v=2` link with only `r`: `https://<host>/c#v=2&n=t&h=…&r=…`, also kept by the site | 2.3 |
| Signed request (rev 9) | the reply bot, with a request key; the Discord bot (rev 10) | `https://<host>/r/<post id>#v=1&n=t&p=…&from=…&to=…[&h=…]&a=…&u=…&e=…&sig=…` | 6.1 |

Testnet sealed cards are opened through the NEAR gate and the claim relayer (sections 3.1, 4); regtest cards through
the mock key service (section 4); mainnet sealed cards are refused (no gate).

Rev 10 (2026-12-25) adds **Discord accounts**; every X link, envelope and signature keeps its bytes.
- **Account id.** Wherever this document says "numeric X id" outside an envelope (sessions, attestation requests, limits,
  kept cards, proofs, signed requests), the value is an *account id*: a bare canonical decimal is an X account, `d`
  followed by a canonical decimal (at most 2^64-1) a Discord one. X id `5678` and Discord id `d5678` are different accounts.
- **Identity** (section 3): `zcard:v1:<n>:d:` + hex(SHA-256(utf8(<numeric Discord id, no d>) || salt)) for a Discord
  account; the same 77 characters, `d` where an X card has `x`. The tag is inside what the attestor signs and what the
  key network derives from, so no X sign-in opens a Discord card, whatever its number.
- **Sealed link** (section 2): one optional key `i=d`, right after `n`, only in `v=2`, bound by `meta` like the others
  (`"v=2&n=<n>&i=d&h=<h>…"`); absent means X, and `i=x` is refused. All of a card's envelopes are for one platform.
- **Sender proof** (2.1): the id in `p` is an account id and its platform must be the link's; a Discord `handle` is
  `[a-z0-9._]{2,32}`. The signed message has the account id with its `d`.
- **Sign-in** (5): `GET /oauth/discord/start` and `/oauth/discord/callback`, scope `identify`, the same parameters, state
  cookie and session as X's (`x_id` carries the account id). Discord's token is used for one `GET /users/@me` and dropped,
  not revoked: revoking ends every token of that user's authorization of the app. Errors come back as `discord_…`.
- **Signed request** (6.1, 6.2): `p`, `from` and `to` all carry `d`, `p` is the id of the `/zec` command, and the signature
  is by the Discord bot's own key (`DISCORD_REQUEST_PUBKEY`), which signs no X request, nor the X bot a Discord one.
- **Paid mark**: `POST /requests/<p>/paid {request, card}`, below in 6.1.

Rev 9 (2026-12-13) adds the bot's **signed request** (section 6.1), the link behind the one-tap flow of
`docs/research/bot-design-2026-12.md` §1.3: the bot signs sender, recipient, amount and expiry with an Ed25519 key of
its own, and the site keeps only "this post's request was sent, as this card". Cards, envelopes and every older link
are unchanged.

Rev 7 (2026-12-12, G2 security review) changes no link or envelope bytes. Section 5: the session cookie's HMAC key
tag is `zecdrop-session-key-v2` (every v1 session is refused, so everyone signs in with X once more); the per-X-id
limits count attestations (one per salt), 20 an hour and 24 a day; the attestor signs only the networks in
`ATTESTOR_NETWORKS` (the testnet deploy: `t`). Section 2: sealed links are built only for an https origin (plain http
only on localhost). Section 6: a send link's `to=` is used only after the sender ticks that it is the person meant.

Rev 6 (2026-12-12) changes no bytes on the wire. It writes down the kept card (section 2.3) and its routes and the
`signin=full` sign-in (section 5), and corrects section 4: the relayer waits for the executed outcome, not finality.

Rev 5 (2026-12-12) adds the **short link** `https://<our host>/d/<id>` (section 2.2): the site keeps a v=2 link's
public fields under the hash of its fragment and answers `/d/<id>` with link-preview tags for X and a refresh to the
long link. Nothing about the long link, the envelopes or the claim page changes; long links keep working. Design and
measurements: `docs/SHORT-LINKS.md`.

Rev 4 (2026-12-11) adds the optional link key **`p`**, the sender proof (section 2.1): the attestor's Ed25519 signature
that whoever made the link was signed in with X as the account in `p`, under the handle in `from`, over a hash of every
other key of the link. The claim page shows "@handle — checked with X" before anyone signs in when it verifies, and the
usual "the link says" otherwise. Envelopes, `meta` and every other key are unchanged; links without `p` are exactly as
before. A claim page older than rev 4 refuses a link that carries `p` (unknown key); only our own page parses these
links, and it is deployed as one piece.

Rev 3 (2026-12-11) adds sealed link **`v=2`**: the same keys and envelope layout, but the envelopes are version `0x02`
and their AEAD also binds the link's `v`, `n`, `h`, `a` and `from`, so editing any of them in a posted link makes the
card refuse to open (a tester raised the amount to 10,000,000 ZEC by editing `a=`). Identity strings, the NEAR mapping,
the attestor and the relayer are unchanged. The send page emits `v=2` from this revision on; `v=1` links still open,
with their fields shown as unchecked. Whatever the version, the claim page shows the card's **on-chain balance** as its
amount once it opens and never presents a link field as fact before that (section 2).

Rev 2 (2026-12-04) changes no bytes on the wire. It writes down what the code already does where rev 1 was silent or
wrong (section 2 birthday line; `serialize(K)`; the release blob; `expiry` and the attestation tag), pins the NEAR CKD
mapping (section 3.1), and adds the bearer-link mode (section 7).

## 1. The card (inner payment link)

A ZIP 324 payment link in the format of zcash/zips PR #1460 (ZODL, unmerged as of 2026-12-01):

```
https://gift.zodl.com/#v=1&key=<zgift bech32m>&height=<birthday>[&amount=<ZEC decimal>][&desc=<pct-encoded>]
```

- `key`: Bech32m of 32 random bytes. HRP `zgift` (mainnet), `zgifttest` (testnet), `zgiftregtest` (regtest).
- The 32 bytes are BIP39 entropy → 24-word mnemonic → BIP39 seed (empty passphrase) → ZIP 32 account 0.
- Card address: that account's unified address with an **Orchard-protocol receiver only** (lands in Ironwood after
  NU6.3). Never advertise a transparent receiver (PR #1460).
- `height`: a block height at or before funding (the scan start).
- We always emit host `gift.zodl.com`, because Zodl's paste accepts only `gift.zodl.com` and `link.vizor.cash`.
- If PR #1460 changes before merge, only `packages/card` changes. The seal wraps the 32 bytes and does not care.

## 2. The sealed link (what gets posted on X)

```
https://<our host>/c#v=<1|2>&n=<m|t|r>&h=<birthday>&r=<envelope for recipient>[&s=<envelope for sender>][&a=<ZEC>][&from=<sender display>][&p=<sender proof>]
```

- `<our host>` is an https origin (`packages/seal` refuses to build a link for plain http except on localhost,
  127.0.0.1 or [::1], rev 7): a link to an http page can be rewritten on the network path by someone who then reads the
  card from the fragment.
- `n`: network (mainnet / testnet / regtest). `h`: birthday height of the card (section 1 `height`). It lives in the
  link only: the envelope seals exactly the 32 card-secret bytes (section 3) and nothing else.
- `r`, `s`: base64url (no padding) envelopes (section 3). `s` is optional (absent = no reclaim via X).
- **`v=1`: `h`, `a` and `from` are unauthenticated advisory fields.** They sit outside the envelope's AEAD (its aad is
  `version || salt || U`), so anyone who re-posts the link can change them and nothing detects it.
- **`v=2` (rev 3): they are bound.** Both envelopes are version `0x02` and their aad is
  `0x02 || salt || U || SHA-256(utf8("zcard v2 meta") || 0x00 || utf8(meta))`, where
  `meta = "v=2&n=<n>&h=<h>[&a=<a>][&from=<from>]"`: the link's own encoding of those keys, always in this fixed order
  whatever order the link uses (the parser accepts any order), absent keys left out (`packages/seal` `linkMeta`). Editing, adding or removing any of them makes the AEAD fail, which the claim
  page reports as "sealed to a different account, or the link was changed after it was made" (one bit: the two cannot
  be told apart). `s` itself is not bound: dropping the sender envelope only drops the reclaim copy. A `v=2` link must
  carry only `0x02` envelopes and a `v=1` link only `0x01` ones; the parser refuses a mix.
  What binding proves: the fields are what the card's maker wrote. It does not prove the maker is the X account named
  in `from` (that is the sender proof `p`, section 2.1), nor that the card holds `a` (only the chain says that).
- **Display rule (both versions).** Before the card opens, the claim page shows `a` and `from` only as "the link says
  …". The one exception is a sender proof that verifies (section 2.1): then `from` shows as "@handle — checked with X".
  After it opens, it scans the card and shows the on-chain balance as the amount, with a warning if it holds less
  than `a` or nothing. Where it cannot read the chain (mainnet, or no light-wallet server) it says what the amount rests
  on, still as "the link says …" (a fresh `v=2` link can state any amount; the binding only shows it was not edited),
  and that the wallet shows the real amount.
  - `h` is used only as the wallet's scan start. A wrong `h` can make a wallet miss or slowly find the funding note
    (rescan from an earlier height fixes it); it can never move or lose money, because the key decides the address.
  - `a` and `from` are display only. The claim page shows the on-chain amount after unsealing and must not copy `a`,
    `from` or any other link field into the unsealed card link (section 1) it hands to the wallet.
  - ~~Making any of them authenticated needs a `v` bump (put them in the aad or the sealed bytes).~~ Done as `v=2`.
- Only base64url and decimal characters, the `d` of `i`, plus `&`, `=`, and `.` in `a` and `p`. Fragments pass through X's link
  shortener, which can read them; the seal, not the `#`, protects the card.
- Parser (packages/seal `parseSealedLink`) is strict: unknown or duplicate keys, a query string, a path other than `/c`,
  padded or wrong-length envelopes, `a` with more than 8 decimals, and `from` outside `[A-Za-z0-9_-]{1,64}` are
  refused. `p` is the exception: it is kept as written (at most 256 characters, not duplicated) whatever its shape,
  because it is never needed to open the card and a damaged one must only mean "not checked". Builders emit the keys
  in the order `v, n, i, h, r, s, a, from, p`, and accept only a well-formed `p`.

### 2.1 Sender proof `p` (rev 4)

```
p      = <sender X id> "." <iat> "." base64url(signature[64])          # id canonical decimal, iat unix seconds
digest = SHA-256(utf8(<the link's keys v, n, i, h, r, s, a, from, in that order, without p>))
msg    = utf8("zecdrop-sender-v1:<mode>") || 0x00 || utf8(x_id) || 0x00 || utf8(handle) || 0x00 || u64_be(iat) || digest[32]
signature = Ed25519(attestor key, msg)                                 # mode = mock | real, as in section 4
```

- `handle` is the link's `from`, which must be an X handle (`[A-Za-z0-9_]{1,15}`); otherwise there is nothing to check.
  `iat` is when X confirmed this id and handle: the attestor's sign-in session (section 5), at most 30 days before the
  card was made. The canonical key string is the builder's own encoding (packages/seal `sealedLinkFields`), so the
  digest does not depend on the order the posted link happens to use.
- **What it binds:** the sender's id and handle, the sign-in time, both envelopes (so the recipient, the reclaim copy
  and, through their `meta`, the fields twice over), `v`, `n`, `h`, `a` and `from`. Editing, adding or removing any of
  them, or moving `p` onto another card, makes it fail. Dropping `s` breaks the proof (unlike the envelope binding),
  which only costs the checked label; the card still opens.
- **Who signs:** the attestor, at `POST /session/sender` (section 5), for the id and handle of its own sign-in session,
  never values from the request. The page sends only `digest`; the attestor never sees the envelopes. The tag differs
  from the release attestation's (`zcard-attest-v1:`) at its second byte, so neither signature can stand for the other.
- **Who checks:** the claim page, before sign-in: strict Ed25519 (RFC 8032, @noble/curves, non-canonical encodings
  refused) against an attestor key **pinned in the page** next to `GATE` and `MPK` (`web/js/near-constants.js`
  `attestors`, a short list so a rotation can keep older proofs checked). The relayer is never the source of the key:
  its `GET /config` (`/api/near/config`, the gate's `config` view, re-read after `set_attestor_public_key`) is only a
  cross-check. If it answers and names another gate, or a key that is not pinned, the page and the gate are out of
  step and nothing shows as checked; if it does not answer, the pinned keys decide alone. So a hostile relayer can at
  most hide the label, never grant it. A rotation is an operator action that ships with a page deploy (new key added
  before or with the gate change; a leaked key removed at once). Mode: `real` for the pinned gate; `mock` for the dev
  server's mock gate (whose key the dev server supplies), so a mock proof (anyone can get one in dev) never shows as
  checked on a real page; regtest has no attestor key and never shows a checked sender. No proof, a malformed or
  failing one, no handle in `from`, or no pinned key: the sender is shown as "the link says", exactly as without `p`.
- **What it proves:** a browser signed in with X as that account (id, and the handle it had at `iat`) asked for this
  exact link. It does not prove the card is funded (only the chain says that), nor that the card was meant for the
  reader: a whole link can be passed on, so the page says the sender made it for one X account and only that account
  can open it. It is as strong as the attestor key and the page deploy that pins it. The page shows the handle in
  lowercase (handles are case-insensitive; `I` and `l` look alike in many fonts), and the account number and the date
  beside it, because handles change hands and the number does not.
- **Length:** `p` is 117 characters for a 19-digit X id (`&p=` makes 120): a typical sealed link with a reclaim copy
  goes from 562 to 682 characters on `https://zecdrop.ships.sh` (amount `0.05`, `from` five characters). In a short
  path (backlog A3, `/d/<id>`, section 2.2), `p` is stored with the envelopes and the digest is computed over the same
  canonical key string, so nothing in the proof changes.

### 2.2 Short link `/d/<id>` (rev 5)

```
https://<our host>/d/<id>
fragment = the long link's fragment in the builder's key order v, n, h, r, s, a, from, p   (buildSealedLink, after '#')
id       = base64url(SHA-256(utf8("zecdrop-drop-v1") || 0x00 || utf8(fragment))[0..12])    # 16 characters
```

- **Write:** the send page sends `POST /api/attestor/drops { link: fragment }` (same origin only) and gets
  `{ id, path: "/d/<id>", keep_days }` (how many days the store keeps it; the page tells the sender). It computes `id` itself and uses the short link only if the answer matches; otherwise,
  or on any error, it posts the long link. The attestor accepts only `v=2` links on `t` or `r`, strictly parsed as in
  section 2 (plus: each envelope's `U` must be a valid G2 point, and a `p` must be well formed), and stores the
  canonical fragment. Ids are write-once: the same fragment returns the same id; another fragment under a taken id is
  refused (409 `drop_id_taken`). Limits and expiry: `docs/SHORT-LINKS.md` ("Growth bound").
- **Read:** `GET /d/<id>` returns HTML with `og:*` / `twitter:*` tags and `<meta http-equiv="refresh" content="0;
  url=/c#<fragment>">`, CSP `default-src 'none'; style-src 'self'` (the site's stylesheet only). The server serves a drop only while its stored fragment still hashes
  to its id. Unknown or expired: 404 with a plain page and no refresh.
- **Preview words:** the title names the sender (`@handle`, lowercased, with the account number in the description)
  only when `p` verifies (section 2.1) with the attestor's own key and mode on a `t` link ("@bob made a ZecDrop that
  says 0.05 testnet ZEC": "made", since everyone who sees the post reads it, not only the recipient); otherwise no sender. The
  amount is always worded as what the link says ("says 0.05 testnet ZEC"): `p` binds it to the sender's sign-in, but
  only the chain says what the card holds.
- **What the store holds:** only fields a posted long link already shows. It cannot open a card (that needs the key
  release, which needs the recipient's X sign-in). A changed copy that is served anyway reaches the claim page as the
  fragment of `/c`, where it fails exactly like an edited long link (section 2, v=2 binding).

### 2.3 Kept card (rev 6; BACKLOG D4, design `docs/KEEP.md`)

A kept card is an ordinary `v=2` sealed link (section 2) with the recipient envelope only: no `s` (so nobody can take it
back), no `a`, `from` or `p`. The claim page makes it when a recipient taps **Keep it with my X account**: a fresh card
from the claim engine, sealed to the X id that opened the old card (`linkMeta` of `v=2`, `n`, `h` only), and the old
card swept into it only after the site has stored it.

```
fragment = "v=2&n=" <t|r> ["&i=d"] "&h=" <birthday> "&r=" <envelope>            # exactly these keys, in this order
id       = base64url(SHA-256(utf8("zecdrop-keep-v1") || 0x00 || utf8(fragment))[0..12])        # 16 characters
owner    = hex(HMAC-SHA256(keep key, utf8("zecdrop-keep-owner-v1") || 0x00 || utf8(<numeric X id>)))
```

- **Write:** `POST /api/attestor/keeps { link: fragment }` (same origin, a full sign-in session; section 5) →
  `{ id, x_id, count }`, filed under `owner` of the session's own X id. The page uses the answer only if `x_id` is the
  account that opened the card and `id` is its own hash of the fragment. Any other key (`key=`, `s=`, `a`, …) or body
  field is refused (400 `bad_keep`); a fragment is at most 300 characters. Write-once: the same fragment for the same
  account returns the same id; any other reuse is 409 `keep_id_taken`.
- **List:** `POST /api/attestor/keeps/list {}` → `{ x_id, keeps: [{ id, link: fragment, t, empty? }] }`, the session's own
  cards, newest first. The kept-cards page `/k` shows them and opens one at `/c#<fragment>`.
- **Empty label:** `POST /api/attestor/keeps/empty { id, empty: true|false }` → `{ id, x_id, empty }`, on the session's own
  card only (404 `keep_not_found`). The owner's page says a card was spent, so every device lists it as empty (`empty` =
  since when, unix ms) and leaves it out of the balance. A label, not a proof: the card still opens, and the page that
  opens it reads the chain. `false` is ignored for the label's first hour (the spending payment may not be mined yet).
- **Stored:** `keeps.jsonl`, one JSON line `{ id, o: owner, f: fragment, t }` per card (unix ms) and `{ id, o: owner, e }` per change of its empty label (0 = not empty), append-only, never
  rewritten, no expiry. The keep key is its own file (`keeps-key.json`, 32 random bytes), not derived from the attestor
  key. Bounds and failure codes: `docs/KEEP.md`.
- The claim page recognises a kept card by its shape (`v=2`, no `s`, `a`, `from` or `p`) and does not offer Keep on it.

## 3. Envelope (identity-based encryption, Boneh–Franklin style over BLS12-381)

```
envelope = version (0x01, or 0x02 for v=2 links) || salt[16] || U[96] (G2, compressed) || nonce[24] || ciphertext[32 + 16 tag]
```
Total 1 + 16 + 96 + 24 + 48 = 185 bytes → 247 base64url characters.

- **Identity string**: `zcard:v1:<n>:x:` + hex(SHA-256(utf8(<numeric X id>) || salt)) — 77 ASCII characters. The salt
  hides the X id from chain observers and makes identities per-card. The X id is canonical decimal (no leading zeros).
- **Identity point**: `Q = H_G1(identity)`, 48-byte compressed G1, chosen by the network `n`:
  - `n = t` and `n = m` (NEAR key service): the NEAR CKD mapping, pinned in section 3.1.
  - `n = r` (mock key service): RFC 9380 hash_to_curve on G1, DST `ZCARD-V1-BLS12381G1_XMD:SHA-256_SSWU_RO_`,
    msg = utf8(identity).
  - `packages/seal` takes the mapping as a pluggable `hashToG1(utf8(identity))` function; the sender's browser, the
    claim page and the key service must use the same one.
- **Encrypt** (sender's browser): `r` random scalar in [1, q−1] (48 random bytes reduced mod q); `U = r·G2`;
  `K = e(Q, MPK)^r`, computed as `e(r·Q, MPK)` (same GT element by bilinearity), where `MPK = msk·G2` is the key
  service's master public key (96-byte compressed G2); `k = HKDF-SHA256(ikm = serialize(K), salt = salt,
  info = "zcard v1 key", L = 32)`; ciphertext = XChaCha20-Poly1305(k, nonce, card_secret_32, aad = version||salt||U), plus `|| SHA-256(tag || meta)` for
  version `0x02` (section 2).
- **`serialize(K)`** = `bls12_381.fields.Fp12.toBytes(K)` from @noble/curves 2.4.0: 576 bytes, twelve 48-byte
  big-endian Fp limbs in tower order `c0.c0.c0, c0.c0.c1, c0.c1.c0, c0.c1.c1, c0.c2.c0, c0.c2.c1, c1.c0.c0, c1.c0.c1,
  c1.c1.c0, c1.c1.c1, c1.c2.c0, c1.c2.c1` (Fp12 = Fp6[w], Fp6 = Fp2[v], Fp2 = Fp[u]; `cX` = coefficient of the
  next-tower generator to the power X). Any other implementation must produce these bytes; the known-answer vectors in
  `packages/seal/test/vectors/envelope-v1.json` and `services/keyservice/test/vectors.json` pin them.
- **Decrypt** (claimant's browser): gets `d = msk·Q` from the key service, checks `e(d, G2) == e(Q, MPK)` (proves `d`
  belongs to this identity), then `K = e(d, U)`, same KDF, opens the AEAD.

### 3.1 NEAR CKD binding (read 2026-12-04)

Source: `github.com/near/mpc`, `main` at `40479822b889` (2026-12-03). Both deployed contracts, `v1.signer` (mainnet)
and `v1.signer-prod.testnet`, report `version` = `3.19.0` (live view call, 2026-12-04). At tag `3.19.0` the files below
are the same in substance: `kdf.rs`, crypto-types `ckd.rs` and the DST are byte-identical; `api/ckd.rs` differs only by
an import refactor. Line numbers are for `main@40479822b889`.

| Fact | Value | Source |
|---|---|---|
| Method | `request_app_private_key(request: CKDRequestArgs)`, `#[payable]` | `crates/contract/src/api/ckd.rs` L31-77 |
| Deposit | at least 1 yoctoNEAR (`MINIMUM_CKD_REQUEST_DEPOSIT`) | `crates/contract/src/api/ckd.rs` L169 |
| Gas | live config `ckd_call_gas_attachment_requirement_tera_gas` = **15** on both networks (contract README still says 10 Tgas; live wins) | `config` view, 2026-12-04; `api/ckd.rs` L41-46 |
| Args | `{ derivation_path: String, app_public_key: CKDAppPublicKey, domain_id: u64 }`; "Different paths produce different keys"; `app_public_key` "does not affect the derived key" | `crates/near-mpc-contract-interface/src/types/ckd.rs` L13-23 |
| `app_public_key` JSON | `{"AppPublicKey":"bls12381g1:<base58 48 B>"}`, or `{"AppPublicKeyPV":{"pk1":"bls12381g1:…","pk2":"bls12381g2:…"}}` (pk1 = a·G1, pk2 = a·G2), or a bare `"bls12381g1:…"` string (legacy) | `crates/near-mpc-crypto-types/src/ckd.rs` L15-18, L29-53, L71-74; encoding `crypto.rs` L283-293 |
| app_id | `CKDRequest::new` → `derive_app_id(predecessor, derivation_path)`; predecessor = the calling account (our gate contract) | crypto-types `ckd.rs` L102-114 (L108); `api/ckd.rs` L41, L58-63 |
| app_id bytes | `SHA3-256(utf8("near-mpc v0.1.0 app_id derivation:" + predecessor_account_id + "," + derivation_path))`, 32 B, no length prefixes (`,` cannot occur in a NEAR account id) | `crates/near-mpc-crypto-types/src/kdf.rs` L17-23, L25-39 (format at L34) |
| Hash to G1 | `H = hash_to_curve_G1(MPK_compressed[96] || app_id[32])`, RFC 9380 `BLS12381G1_XMD:SHA-256_SSWU_RO_`, empty aug | `crates/threshold-signatures/src/confidential_key_derivation.rs` L71-77; `.../confidential_key_derivation/ciphersuite.rs` L255-257 |
| DST | `NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_` (36 bytes ASCII) | `crates/threshold-signatures/src/crypto/constants.rs` L26; contract copy `crates/contract/src/primitives/ckd.rs` L88 |
| Master public key | G2, 96-byte compressed, domain protocol `ConfidentialKeyDerivation`; `msk` "does not change over time" (resharing keeps it) | `docs/confidential_key_derivation/confidential-key-derivation.md` L99-105 (in `crates/threshold-signatures/`) |
| Derived key | `d = msk·H`, G1 (a BLS signature on app_id) | same doc L174-194 |
| Response | `CKDResponse { big_y, big_c }`, both G1 `bls12381g1:` strings; EC-ElGamal on G1: `Y = y·G1`, `C = msk·H + y·A1`; app recovers `d = C − a·Y` | crypto-types `primitives.rs` L144-147; doc L171-183; `confidential_key_derivation.rs` L52-56 |
| Response path | returned as the promise value of the yield callback to the calling contract (so it is public on chain; only the holder of `a` can unmask) | `api/ckd.rs` L146-165 |
| Check | `e(H, MPK) == e(d, G2)`; with `AppPublicKeyPV` the contract also checks `e(C, G2) == e(H, MPK)·e(Y, A2)` before it answers | doc L184-192; `api/ckd.rs` L104-117; `primitives/ckd.rs` L51-77 |
| Duplicate requests | same caller, domain, path and app key while pending: queued, one shared response | contract `README.md` (method table, `request_app_private_key` row) |

Live CKD domains (`state` view, 2026-12-04): each network has **two** CKD domains, ids **2** and **6**, reconstruction
threshold 11. Upstream examples (contract README, `ckd-example-cli`, `docs/development/localnet/args/ckd.json`) use 2.

| Network | Domain | MPK (96-byte compressed G2, hex) |
|---|---|---|
| mainnet `v1.signer` | 2 | `b35176b6b2c088c534c54d253499a623217fc92589562ad0c3ef2886c5adb9674b6fa71bfd1ff9556ebb98cb4cb56d8a188e69307db1f43794cca8aa8f5ac7b2dd847d15707ffbb2e478fb92e189b36899769a654313e0dcd37f282e82cc1728` |
| mainnet `v1.signer` | 6 | `b24fff512e37239c8dc19a7dfc948975b42ddbefd96a13169b1960d2c05dde628477ccd7f45b767831e35e088b468e3404e7c4e0f104265251b16d919285df51cc4282c8f88b58f221ff102f3ff4886d1b2f8fc2fec14b370b0466c29e9a5bd1` |
| testnet `v1.signer-prod.testnet` | 2 | `a18ae5dd0ddb30510816de1ee82464ab02e0712355e0f4bb7b85b18be73e4aab41fedac4e8f429458689fbdddffa501e0c66c4dec1d33fc7c432797314dd8bc7bffe9ba255f13e46a080769f3302bd724cbd540906c982e7335a0583c83efb84` |
| testnet `v1.signer-prod.testnet` | 6 | `8124c345d8fbcde5d9f82fc1e62cedf14af85cc3e02d9ec4babfa7a1db8aec428b54407122a603c40b7c7b552d7921cb073810c40599f0c2dda54ca4228530eb120010d3248b68819d9ca5753634962603bd9b7adc958be2bcb3be899ac1d7c8` |

(Decoded from the `bls12381g2:` base58 strings; each is a valid prime-order G2 point under @noble/curves 2.4.0.)

**Our mapping.** For network `n ∈ {t, m}` with constants `GATE` (our gate contract account id) and `MPK` (the chosen
domain's key):

```
derivation_path = identity                      # the 77-char identity string of section 3, verbatim
app_id          = SHA3-256(utf8("near-mpc v0.1.0 app_id derivation:" + GATE + "," + identity))
Q = H_G1(identity) = hash_to_curve_G1(DST = "NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_", msg = MPK || app_id)
d = msk·Q                                       # what request_app_private_key releases, ElGamal-wrapped
```

Everything in `Q` is public, so the sender's browser computes it offline; no NEAR call at seal time. `GATE`, the domain
id and `MPK` are fixed constants of FORMAT v1 per network; changing any of them strands every card sealed before, so
it needs a `v` bump. ~~Not chosen yet: `GATE` (no gate contract deployed) and the domain (2 or 6: ask the
maintainers).~~ **Testnet, provisional (2026-12-04):** `GATE = zcard-gate-fd10ef.testnet`, domain **2** (MPK in the
table above), pinned in `web/js/near-constants.js` (its MPK checked against `packages/seal` `NEAR_CKD` by a test). The send page seals every testnet
card to them from now on, so changing either strands those cards. They stay provisional until the near/mpc
maintainers answer (domain 2 or 6, and whether this use is sound). Mainnet has no `GATE`; mainnet sealed cards are
refused.

**Per-card identities are possible.** `derivation_path` is a free string chosen per call, it goes into `app_id`, and
`app_id` goes into `H`; upstream asserts that two paths give two app ids (crypto-types `ckd.rs` test at L125-136).
So one gate contract gets a different `d` for every identity string, which is exactly what the seal needs. The seal
design holds as written.

**Checked locally (2026-12-04).** With @noble/curves 2.4.0 (the seal's pinned library) all 4 upstream vectors in
`crates/threshold-signatures/tests/vectors/ckd_test_vectors.json` reproduce: `H` from `pk || app_id`, `d = C − a·Y`,
the pairing check and the HKDF output. Our SHA3 `app_id` reproduces the first entry of upstream's
`derive_app_id__has_not_changed` snapshot (`b8177b00…`). ~~Not yet checked: a live testnet response.~~ Checked live
2026-12-04 against the testnet gate, from a script and through the relayer (`docs/NEAR.md`, transactions table); the
responses are kept as `packages/seal/test/vectors/near-testnet-e2e.json`.

**What must hold, and what the near/mpc maintainers must confirm before mainnet:**

- Only `GATE` can obtain `d` for our identities (predecessor binding). So `GATE` must be locked: no full-access key and
  no upgrade path, or whoever holds them can extract every card's `d`.
- The gate's one owner method, `set_attestor_public_key`, is `#[private]`: it runs only when the predecessor is `GATE`
  itself, which takes a transaction signed with an access key of `GATE` (a full-access key, or a function-call key on
  `GATE` that names this method; the relayer's key is limited to `claim` and lives on another account). It exists so the testnet gate can take a new attestor key
  without changing `GATE`, which would strand every card sealed to it. On a locked gate nobody can call it, so the
  attestor key set before locking is final. Every change is logged on chain (`attestor_public_key changed from … to …`).
  Signer, domain and network have no setter at all.
- Any NEAR account can obtain `d` for its own app ids. In IBE terms that is an extraction oracle on other identities,
  which Boneh–Franklin security allows (random oracle + BDH); confirm that using CKD output as an IBE private key, with
  `e(Q, MPK)^r` computed by outsiders, is a use they consider sound.
- The CKD response is public on chain; its secrecy rests on a fresh secret `a` per request. Use `AppPublicKeyPV` so the
  contract rejects a wrong response on chain; the claim page's pairing check is the second line.
- Privacy: the claim transaction carries the identity string as `derivation_path`. The envelope's salt is public in the
  posted link, so anyone who saw the post can tell that card was claimed, and when.

## 4. Key service interface (regtest cards; testnet cards use NEAR, below)

```
GET  /mpk                                          -> { mpk: hex G2 (96 B compressed) }
POST /release { identity, attestation, app_pk, expiry }
     -> { encrypted_d }   d = msk·Q, sealed to the claim page's one-time X25519 key app_pk
```

All binary values in JSON are lowercase hex.

- `app_pk`: 32-byte X25519 public key, fresh per claim.
- `expiry`: unix seconds (integer). The key service refuses it if it is not in the future or more than 600 s ahead.
  The attestor issues `now + 300`.
- `attestation`: 64-byte Ed25519 signature (attestor key; verified strictly, RFC 8032, non-canonical encodings refused)
  over
  ```
  msg = utf8("zcard-attest-v1:<mode>") || 0x00 || utf8(identity) || app_pk[32] || u64_be(expiry)
  ```
  `mode` is `mock` or `real`. A key service is configured with one mode and accepts only that mode's tag, so a mock
  attestation (any id, token `mock:<id>`) can never release `d` from a real key service even if a key were reused.
  The identity is fixed-length ASCII and the tag ends in a NUL byte, so the concatenation is unambiguous.
- **`encrypted_d`** (release blob, version 0x01), 121 bytes for a 48-byte `d`:
  ```
  eph_sk random X25519; eph_pk = X25519(eph_sk, 9)
  shared = X25519(eph_sk, app_pk)                       # all-zero (low-order app_pk) → refused
  k      = HKDF-SHA256(ikm = shared, salt = eph_pk || app_pk, info = "zcard v1 release", L = 32)
  blob   = 0x01 || eph_pk[32] || nonce[24] || XChaCha20-Poly1305(k, nonce, d, aad = 0x01 || eph_pk || app_pk)
  ```
  The claim page opens it with `app_sk`, then runs the pairing check of section 3.
- **NEAR version** (built; live on NEAR testnet, see `docs/NEAR.md`): the gate contract replaces `/release`. The claim page makes a fresh scalar
  `a` and sends `A = (a·G1, a·G2)` instead of the X25519 `app_pk`; the attestation signs those 144 bytes in the
  `app_pk` slot. The gate checks the attestation and `expiry` against block time, then calls
  `request_app_private_key({ request: { derivation_path: identity, app_public_key: { AppPublicKeyPV: { pk1, pk2 } },
  domain_id } })` on `v1.signer` (mainnet) or `v1.signer-prod.testnet` with 1 yoctoNEAR and at least 15 Tgas, and returns `{ big_y, big_c }`. The page computes
  `d = C − a·Y` and continues as above (section 3.1). The release blob is not used on that path.
- **Relayer** (`services/relayer`): the page does not hold NEAR or sign transactions. It sends
  `POST /claim { identity, expiry, attestation, app_public_key }` (the gate's `claim` arguments, `expiry` an integer,
  the rest lowercase hex) and gets `{ big_y, big_c, tx }` (`bls12381g1:` strings and the NEAR transaction hash). The
  relayer repeats the gate's checks before it spends gas, sends `claim` with 300 Tgas from a function-call key limited
  to the gate's `claim`, and waits for the executed outcome (every receipt executed, the MPC answer included; not
  finality, since 2026-12-11: the gate writes no state and the released key is the same every time, relayer README). Errors are `{ error }` with the gate's refusals as stable
  codes (`attestation_expired`, `bad_attestation`, …; list in its README). The relayer sends one
  `(identity, expiry, app_public_key)` at most once: a repeat of a body (anyone can copy one from the chain) gets the
  first reply and sends no transaction. `GATE` and `MPK` are never taken from the
  relayer or any server: they are pinned constants of the page (`web/js/near-constants.js`); only the local dev server
  can substitute its mock relayer's values.

## 5. Attestor interface

- **Real mode:** attestations come only from `GET /oauth/start` → X → `GET /oauth/callback`, using the token from the
  attestor's own PKCE code exchange (its client id and verifier). The callback calls X `GET /2/users/me`, requires the
  id to be canonical decimal and at most 2^64−1, recomputes the identity for each salt, signs the section 4 message
  with tag `real`, and returns `return_to#x_id=…&expiry=…&i0=…&a0=…`. The start sets an HttpOnly cookie
  `__Host-zcard_oauth_state = base64url(SHA-256(state))` (`Secure; Path=/`, so a sibling subdomain cannot plant one;
  `zcard_oauth_state` scoped to the callback path only for a loopback callback); a callback without it is refused (redirected to
  `return_to#error=state_not_bound_to_browser` when the state is known; a state no longer known, after its 10 minutes or
  an attestor restart, goes to `<first return origin>/c#error=signin_expired`; one pushed out by more than 100 newer
  sign-ins from the same address goes to `return_to#error=signin_crowded`). Every failure at the start or callback
  after `return_to` is checked returns as `return_to#error=<code>` rather than an HTTP error body; only a missing
  `state` or a bad or foreign `return_to` is answered with HTTP 400. `POST /attest` returns 403.
- **Sign-in session** (since 2026-12-11; X never skips its consent screen for a returning user): a callback whose
  `/2/users/me` succeeded also sets `__Host-zecdrop_session = base64url(P) "." base64url(HMAC-SHA256(K,
  "zecdrop-session-v1\0" || base64url(P)))`, `P = JSON {v:1, x:<id>, u:<handle>, iat, exp}` (unix ms), `K = SHA-256(
  "zecdrop-session-key-v2\0" || attestor Ed25519 seed)` (v2 since the G2 review, which found the light-wallet route had
  forwarded these cookies to a third-party server: every session made under the v1 key is refused); `HttpOnly; Secure; SameSite=Strict; Path=/`, 30 days (the
  name drops `__Host-` and the cookie drops `Secure` only for a loopback callback or mock mode). Then
  `POST /session` → `{signed_in, x_id, handle, expires}`, `POST /session/attest {network, salts:[≤2 hex], app_pk}` →
  `{x_id, expiry, attestations:[{identity, attestation}]}` (same checks, rate limits and signed message as the
  callback; rev 7: per X id, each attestation counts, 20 an hour (429 `xid_rate_limited`) and 24 a day (429
  `xid_daily_limited`), both checked before either is charged; on the callback they come back as `#error=`), `POST /session/end` clears it and ends every session of that id issued until then, on every browser (a
  per-id cutoff kept next to the attestor key; a session with `iat` ≤ its id's cutoff is refused). The claim page
  never opens a card by itself through a session: one tap, because each try is a key-network claim recorded on NEAR.
  **Sender (rev 4):** `GET /oauth/start?return_to=<page>/s&signin=1` (no `network`, `salts` or `app_pk`: 400
  `signin_takes_no_card` otherwise) runs the same X sign-in but attests nothing; its callback sets a **sender session**
  (`P` gains `sc: "sender"`, 1 hour) and returns `return_to#signed_in=1` (or `#error=…`). A sender session signs
  sender proofs only: `/session` reports it with `sender_only: true`, the claim page ignores it, and `/session/attest`
  refuses it (401 `sender_only_session`), so the send page's sign-in can never open a card, the sender's reclaim
  copies included. A `P` with any other `sc` is refused. `POST /session/sender {card_hash: hex 32}` → `{x_id, handle, iat,
  signature}`: the section 2.1 signature for the session's id and handle (`iat` = the session's, in seconds; 401
  `no_session`, 409 `no_handle`, 400 `bad_card_hash`); a full session signs too. Mock mode only: `POST /session/mock
  {x_access_token: "mock:<id>", handle}` sets a sender session with that handle (real mode: 403).
  **Kept cards (rev 6):** `GET /oauth/start?return_to=<page>/k&signin=full` is the same card-less sign-in, but its callback
  sets a **full** 30-day session (the one a claim's sign-in sets), since the kept-cards page lists and opens cards; it
  returns `return_to#signed_in=1`. `POST /keeps` and `POST /keeps/list` (section 2.3) take a full session only (401
  `no_session`, or `sender_only_session` for a sender session). Mock mode: `POST /session/mock {…, full: true}`.
  All the `/session*`, `/keeps*` and `/drops` routes answer only when `Origin` is one of `OAUTH_RETURN_ORIGINS` or
  `PUBLIC_ORIGIN` (mock mode: a loopback origin) and `Sec-Fetch-Site`, if sent, is `same-origin`; they send no CORS headers. What a
  session proves: this browser completed X sign-in as that id within 30 days.
- **Networks** (rev 7): the attestor signs identities only for the networks in `ATTESTOR_NETWORKS` (default `t,r`; the
  testnet deploy sets `t`); any other is 400 `bad_network` (`#error=bad_network` from `/oauth/start`), and the
  operator tool refuses it too. A mainnet gate gets a fresh attestor key (`docs/BACKLOG.md`, Deferred by rule).
- **Mock mode** (loopback only): `POST /attest { x_access_token: "mock:<id>", x_id, salts, network, app_pk }` signs with
  tag `mock`. A key service accepts only its configured mode's tag, so mock and real attestations never cross.

## 6. Bot interface (X: built and tested against a mock X, not deployed; Discord: section 6.2)

Mention `@zecdrop <amount> [@handle]` as a reply (since 2026-12-13 also `send|give|tip|pay`, `to @handle`, either order
and a `zec`/`zcash`/`taz` unit; USD only with a request key, section 6.1; grammar in `services/bot/README.md`). Recipient = the explicit handle,
otherwise the author of the replied-to post. The bot replies once to the sender's post with
`https://<host>/s#to=<recipient id>&a=<amount>&from=<sender id>`, sets `exclude_reply_user_ids=[recipient id]`, never
sees card secrets, rate-limits per sender, and caps daily spend. When it cannot learn the recipient's id it writes
`h=<handle>` in place of `to=` (below) and sets no `exclude_reply_user_ids`.
The send page (rev 7) makes a card for a `to=` id only after the sender ticks "This is the person I mean" beside a
same-tab link to `https://x.com/i/user/<id>`; editing the field clears the tick, and a recipient the sender typed needs
none, so a forged `to=` in someone else's link cannot silently pick the recipient.

**Handle hint `h=` (rev 8).** A send link may carry `h=<handle>` in place of `to=`: the Chrome extension's Send ZEC
writes `https://<host>/s#h=<handle>[&a=<amount>]` when x.com's page does not show the recipient's numeric id. The value
follows X's handle rules, `[A-Za-z0-9_]{1,15}`, written as X shows it (case kept) with no `@`; any other value is ignored
without a message. When the link has `to=` (even an invalid one), `to=` wins and `h=` is ignored. Otherwise a valid `h=`
opens the send page in the X-account mode with the To field filled as `@<handle>`, and the page looks the handle up as it
does a typed one (`/api/attestor/lookup`). The handle is a hint, never an identity: the card is sealed to the numeric id
the lookup returns, never to the handle text. Since the link chose the handle, not the sender, the same tick rule as for
`to=` applies: no card until the sender ticks "This is the person I mean" while the field still names that handle (in any
case, as X handles ignore case); editing the field clears the tick, and a different handle or id the sender typed needs
none.

### 6.1 Signed request `/r/<post id>` (rev 9)

With a request key configured (`BOT_REQUEST_KEY_PATH`) and the recipient's numeric id known, the bot's one reply is
`Tap to confirm. Only you can approve it. https://<host>/r/<post id>#<fragment>`. Without a key, or without a recipient
id, it is the section 6 `/s` link (ZEC only). The reply text names no one and no amount; the fragment does.

```
fragment = fields "&sig=" base64url(signature)                    base64url without padding, 86 characters
fields   = "v=1&n=" n "&p=" post_id "&from=" sender_id "&to=" recipient_id ["&h=" handle] "&a=" amount "&u=" unit "&e=" expiry
message  = utf8("zecdrop-request-v1") || 0x00 || utf8(fields)
signature = Ed25519(bot request key, message)                     RFC 8032, 64 bytes
```

| Key | Value |
|---|---|
| `v` | `1` |
| `n` | `t` (testnet) or `r` (regtest); mainnet waits on the near/mpc answer (`m` is refused) |
| `p` | the mention post's id (the post that carried the command); equals the path's `<post id>` |
| `from`, `to` | the sender's and the recipient's numeric X ids; never equal |
| `h` | optional: the recipient's handle as X gave it, `[A-Za-z0-9_]{1,15}`; a label for the page, never an identity |
| `a`, `u` | the amount as the sender typed it, canonical decimal with no trailing fraction zeros: `u=zec`, up to 8 decimals (`0.05`); `u=usd`, up to 2 (`10`, `10.5`). USD is passed through unconverted; the confirm page prices it (`GET /price/zec-usd`) and fixes the ZEC amount at the tap |
| `e` | expiry, unix seconds: the bot writes its clock + 24 h |

Rules for a reader (the `/r` page, the attestor): the keys in exactly this order, each once, nothing else; ids
canonical decimal at most 2^64−1; the parsed values re-serialised must give back the same `fields` text; the signature
verifies under the **pinned** bot public key (strict RFC 8032). Any other link is not a signed request (the page falls
back to the tick-required `/s` behaviour). **Signed, not hidden:** the reply is public, so anyone can read who pays
whom and how much from the fragment, and it outlives a deleted post.

Test vector (seed = bytes `01 02 … 20`, public key `79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664`;
pinned in `services/bot/test/request.test.mjs` and `services/attestor/test/requests.test.mjs`, which also check it with
WebCrypto and @noble/curves):

```
v=1&n=t&p=1867000000000000001&from=1234&to=5678&h=bob&a=10&u=usd&e=1797240000&sig=k75FfsUyNAzMztw4wj3SNDFEWvFoYyNC0Os-auGGXIQWPV0CMyGpAtsrtuyS2qqbxOmpCu7oRzo-sWn8wk1HCA
```

**Keys.** The bot's request key is its own (`services/bot/bin/request-keygen.mjs`, PKCS#8 PEM in
`deploy/secrets/bot/request-key.pem`), separate from the attestor key. A stolen one can make fake confirm prompts; it
cannot move money (the sender's own session and tap are still needed). Its public key is pinned in two places: the
attestor's `BOT_REQUEST_PUBKEY` (also shown as `bot_request_pubkey` in `GET /pubkey`) and the `/r` page's constant.
Dev: the published key in `services/bot/src/dev-key.js` (public key `f777ef97…327bdd`), which real mode refuses.

**Status on the site** (attestor, `src/requests.js`; through the pages as `/api/attestor/requests/…`):

- `GET /requests/<post id>?e=<expiry>` → `{post_id, status: "sent", card, path: "/d/<card>"}` once marked; otherwise
  `{post_id, status: "open"}` before `e`, `"expired"` from `e` on (the server keeps no copy of `e`; the caller reads it
  from the signed link). 400 `bad_post_id` / `bad_expiry`.
- `POST /requests/<post id> {request: <fragment>, card: <short-link id>}` (same origin rules as `/session*`; a session,
  full or sender, whose X id is `from`) → `{post_id, status: "sent", card, path, created}`. Refusals: 401 `no_session`,
  400 `bad_request` (any other field), `bad_request_signature`, `request_post_mismatch`, `bad_network`, `bad_card`,
  `bad_expiry` (more than 24 h + 10 min ahead), 403 `not_request_sender`, 404 `unknown_card` (not a stored short link),
  409 `card_sender_mismatch` (the card's sender proof names another account), 409 `request_already_sent`, 410
  `request_expired`, 429 `request_rate_limited` (30 marks an hour per account), 507 `store_full`. **Once:** the same
  card again answers 200 with `created: false` (a retry, also after expiry); another card is 409.
- `POST /requests/<post id>/paid {request, card}` (rev 10; the same session and signature checks, the card must be the
  marked one: else 409) → `{post_id, status: "sent", card, path, paid: true}`, and `GET` then adds `paid: true`. The
  sender's page posts it once it has seen the money in a block. It is the sender's word: nothing on the server can check
  it (the chain hides who paid what). A false one only makes the bot announce an empty card in the sender's own name.
- Stored: `{p: post id, c: card id, t: sent (unix ms), x: e[, m: paid (unix ms)]}` per line in `requests.jsonl` next to the attestor key.
  No amount, sender or recipient. Deleted 7 days after `e` (at start and hourly). Both routes answer 503
  `requests_not_configured` without `BOT_REQUEST_PUBKEY`.

### 6.2 The Discord bot (rev 10, `services/bot/src/discord`)

An app people add to their own account, so it works in servers that never added it. `/zec send to:<user> amount:<text>`:

1. The command is answered to its sender alone: a **Pay** button to `https://<host>/r/d<command id>#<signed request>` and a
   **Post it** button. Nothing is in the chat yet. Refused at once: yourself, an app, an amount outside 0.001-1 ZEC or
   $1-$500, more than 3 unpaid sends at once or 10 a day, and a server that keeps such apps' messages private.
2. The sender pays on that page, which posts the paid mark once the money is in a block.
3. The bot, asking `GET /requests/…` every 5 s for 14 minutes (Discord lets it speak for 15), then posts one message in the
   chat: it names and notifies the recipient, names the sender, states no amount, and has a button to `/d/<card>`. Money
   that takes longer is announced when the sender taps **Post it**. At most one message per request, also after a restart.

It has no message-reading permission, sends no direct message, holds no money and no card key, and takes no fee.

**Price** (`GET /price/zec-usd`, attestor `src/price.js`): `{pair: "ZEC-USD", usd_per_zec: "<4 decimals>", at, max_age_s:
60, used: [names], sources: [{name, ok, price?, age_s?, why?}], testnet?: true, label?}`; the median of the Kraken and
Coinbase order-book mids and CoinGecko, counting only sources at most 60 s old and only the largest group spanning at
most 2%, which must hold two or more (else 503 `{error: "price_unavailable", reason: "too_few_fresh_sources" |
"sources_disagree", sources}`). Cached 10 s. On a deployment without network `m` the answer carries `testnet: true` and
`label: "Testnet coins, priced as if they were ZEC. They are worth nothing."`.

## 7. Mode 1: send by message (bearer link)

The sender hands over the card itself: the plain section 1 link, with no seal, no key service, no attestor and no X
sign-in.

```
https://gift.zodl.com/#v=1&key=<zgift bech32m>&height=<birthday>[&amount=<ZEC decimal>][&desc=<pct-encoded>]
```

- It is a bearer instrument: **anyone who has the link can claim the money.** The sender and the recipient race, and
  the first claim transaction mined wins (ZIP 324 has no on-chain expiry).
- Deliver it over private channels only (an X DM, Signal, in person). Never post it in public, including X replies;
  public delivery is what the sealed link (sections 2-5) is for.
- The page that shows it states that rule on screen and tells the sender to keep their own copy of the link, which is
  their way to take the money back; like every page that can see an unsealed key, it loads no third-party script.
- Funding is the same as for a sealed card: face value plus the 10,000-zat fee reserve to the card address.
- The recipient pastes the link into Zodl (copy → paste; tapping it does not redeem), or opens the same fragment on our
  claim page, `https://<our host>/c#v=1&key=…&height=…`, which opens it with no sign-in and can send the money to an
  address or pass it on in the browser. Unknown keys are refused, so a sealed link never parses as a plain one.
