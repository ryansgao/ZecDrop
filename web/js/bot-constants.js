// The bot's request-signing keys the confirm page (/r) accepts, per network (FORMAT-v1 §6.1). Code, never read from a
// server: whoever holds a key listed here can make a link that skips the send page's "Yes, this is who I mean" tick
// (it still cannot move money: the sender's own session and tap are needed, and the page names the recipient and amount).
// Empty until go-live: every /r link then falls back to the send page, as an unsigned one does. At go-live, the raw
// public key printed by services/bot/bin/request-keygen.mjs goes here, in the same deploy that sets the attestor's
// BOT_REQUEST_PUBKEY to the same key (services/bot README, step 5). Never the published dev key (services/bot/src/dev-key.js,
// f777ef97…327bdd): test/unit.test.mjs refuses it here. Only the dev server can add the dev key (js/dev-flag.js).
export const BOT_REQUEST_KEYS = Object.freeze({
  t: Object.freeze([]),
});
