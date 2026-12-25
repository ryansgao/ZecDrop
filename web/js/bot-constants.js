// The bot's request-signing keys the confirm page (/r) accepts, per network (FORMAT-v1 §6.1). Code, never read from a
// server: whoever holds a key listed here can make a link that skips the send page's "Yes, this is who I mean" tick
// (it still cannot move money: the sender's own session and tap are needed, and the page names the recipient and amount).
// Testnet key pinned 2026-12-13 (made on the API host, deploy/secrets/bot/request-key.pem). With no key, every /r link
// falls back to the send page, as an unsigned one does. A new key: the raw
// public key printed by services/bot/bin/request-keygen.mjs goes here, in the same deploy that sets the attestor's
// BOT_REQUEST_PUBKEY to the same key (services/bot README, step 5). Never the published dev key (services/bot/src/dev-key.js,
// f777ef97…327bdd): test/unit.test.mjs refuses it here. Only the dev server can add the dev key (js/dev-flag.js).
export const BOT_REQUEST_KEYS = Object.freeze({
  t: Object.freeze(['fea48f3adacd856376bd3d0a582ef90f8e52b3ad27f1f5e8290af5dd8f8a6037']),
});
// The Discord bot's own request-signing key (services/bot src/discord; the attestor's DISCORD_REQUEST_PUBKEY), so neither
// bot can sign in the other's name. The same rules as above.
export const DISCORD_REQUEST_KEYS = Object.freeze({
  t: Object.freeze(['299a145bc4a67ed34f3dd85e02fa0c15c5d79ea5bb042cb1616c2a9303c2c698']),
});
