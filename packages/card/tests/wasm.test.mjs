// Tests of the browser build (pkg/), run in Node: `node --test tests/wasm.test.mjs`.
// Vectors: zodl-swift-wallet-sdk 8.0.0 rust/src/liberated_payment.rs `link_encoding_is_unchanged`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initSync, newCard, parseLink, cardAddress, makeCard } from "../pkg/zcard.js";

initSync({ module: readFileSync(new URL("../pkg/zcard_bg.wasm", import.meta.url)) });

const HRP = { mainnet: "zgift", testnet: "zgifttest", regtest: "zgiftregtest" };
const UA = { mainnet: "u1", testnet: "utest1", regtest: "uregtest1" };
const FLOOR = { mainnet: 1687104, testnet: 1842420, regtest: 1 };

test("newCard -> parseLink round trip on every network", () => {
  for (const network of ["mainnet", "testnet", "regtest"]) {
    const height = FLOOR[network] + 1000;
    const card = newCard(network, height, "0.5", "gm ☕");
    assert.match(card.link, new RegExp(`^https://gift\\.zodl\\.com/#v=1&key=${HRP[network]}1[a-z0-9]{58}&height=${height}&amount=0\\.5&desc=gm%20%E2%98%95$`));
    assert.match(card.secretHex, /^[0-9a-f]{64}$/);
    assert.ok(card.address.startsWith(UA[network]));
    assert.deepEqual(card.receivers, ["orchard"]);
    assert.equal(card.feeReserveZats, 10000);
    const parsed = parseLink(card.link);
    assert.deepEqual(parsed, card);
    assert.equal(cardAddress(card.secretHex, network), card.address);
  }
});

test("optional amount/desc are null when absent", () => {
  const card = newCard("t", 3900000);
  assert.equal(card.amount, null);
  assert.equal(card.desc, null);
  assert.equal(card.network, "testnet");
  assert.equal(card.n, "t");
  assert.ok(card.link.endsWith("&height=3900000"));
});

test("secrets are fresh", () => {
  const a = newCard("mainnet", 3600000).secretHex;
  const b = newCard("mainnet", 3600000).secretHex;
  assert.notEqual(a, b);
});

test("ZODL SDK vector: mainnet 0xA5 secret link", () => {
  const card = makeCard("a5".repeat(32), "mainnet", 3500000, "1.5", "Hi from Zcash! \u{1F6E1}\u{FE0F} 100% ~_.-+/");
  assert.equal(card.link, "https://gift.zodl.com/#v=1&key=zgift15kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kjsuax7hg&height=3500000&amount=1.5&desc=Hi%20from%20Zcash%21%20%F0%9F%9B%A1%EF%B8%8F%20100%25%20~_.-%2B%2F");
});

test("ZODL SDK vector: testnet key and Orchard-only address", () => {
  const link = "https://example.com/#v=1&key=zgifttest1xzr6q9crzm5zzl6ge2m5ym4wc74ajl96hc6qqy0sh9xhwgvxjfrqlnz3au&height=4000000&amount=0.1234&desc=Hi%20from%20Zcash%21";
  const card = parseLink(link);
  assert.equal(card.address, "utest1t2mdpt5zzhunczjk2cggyz8wt7hh09h9a3rmfmatcgntfmg5kyknca2k3d28val00rs93larmf6yp5ycxwqnrvl5h973efddjs88hggf");
  assert.equal(card.link, link.replace("https://example.com/", "https://gift.zodl.com/"));
  assert.equal(card.amountZats, 12340000);
  assert.equal(card.desc, "Hi from Zcash!");
});

test("errors throw", () => {
  assert.throws(() => newCard("signet", 3600000), /unknown network/);
  assert.throws(() => newCard("mainnet", 5), /height/);
  assert.throws(() => newCard("mainnet", 3600000, "0"), /amount/);
  assert.throws(() => newCard("mainnet", 3600000, undefined, "a\nb"), /desc/);
  assert.throws(() => cardAddress("abcd", "mainnet"), /64 hex/);
  assert.throws(() => parseLink("https://gift.zodl.com/#v=2&key=x&height=1"), /version/);
});
