//! Browser bindings (`wasm-pack build --target web --features wasm`).
//!
//! JS API (camelCase objects; `null` for absent fields; errors are thrown as `Error`):
//!
//! ```js
//! newCard(network, height, amount?, desc?)          // -> CardInfo, fresh random secret
//! parseLink(link)                                   // -> CardInfo
//! cardAddress(secretHex, network)                   // -> "u1…" Orchard-only UA (string)
//! makeCard(secretHex, network, height, amount?, desc?) // -> CardInfo for a known secret
//! ```
//!
//! `network` is `mainnet|testnet|regtest` or `m|t|r`. `amount` is a decimal ZEC *string*
//! (e.g. `"0.5"`), never a JS number, so no float rounding reaches a link. Randomness is
//! `crypto.getRandomValues` (getrandom `js`).

use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const CARD_INFO_TS: &str = r#"
/** A card. Contains the payment secret: treat the whole object as secret. */
export interface CardInfo {
  /** "v1", or "legacy-v1" | "legacy-v2" | "legacy-v3" (Vizor formats, read-only). */
  origin: string;
  network: "mainnet" | "testnet" | "regtest";
  /** The sealed link's n= letter. */
  n: "m" | "t" | "r";
  /** 32-byte payment secret, lower-case hex. null only for legacy phrase-only links. */
  secretHex: string | null;
  /** Bech32m zgift / zgifttest / zgiftregtest key. */
  key: string | null;
  /** Birthday height (scan start). */
  height: number;
  /** Advisory amount, decimal ZEC string. */
  amount: string | null;
  amountZats: number | null;
  /** Advisory description, sanitised per ZIP 324. */
  desc: string | null;
  /** Orchard-only Unified Address of the card wallet (fund this). */
  address: string;
  /** Always ["orchard"]. */
  receivers: string[];
  /** Canonical https://gift.zodl.com/#v=1&... link (null for legacy links that cannot be re-emitted). */
  link: string | null;
  /** Add to the face value when funding (ZIP 324 fee reserve, 10000). */
  feeReserveZats: number;
}
"#;

fn to_js<T: serde::Serialize>(value: &T) -> Result<JsValue, JsError> {
    value
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| JsError::new(&e.to_string()))
}

fn err(e: crate::Error) -> JsError {
    JsError::new(&e.to_string())
}

/// Mints a card with a fresh random secret. Returns a CardInfo object (contains the secret).
#[wasm_bindgen(js_name = newCard, unchecked_return_type = "CardInfo")]
pub fn new_card(
    network: &str,
    height: u32,
    amount: Option<String>,
    desc: Option<String>,
) -> Result<JsValue, JsError> {
    let network = crate::parse_network(network).map_err(err)?;
    let card = crate::new_card(network, height, amount.as_deref(), desc.as_deref()).map_err(err)?;
    to_js(&card)
}

/// Builds the card for a known 32-byte secret (64 hex chars).
#[wasm_bindgen(js_name = makeCard, unchecked_return_type = "CardInfo")]
pub fn make_card(
    secret_hex: &str,
    network: &str,
    height: u32,
    amount: Option<String>,
    desc: Option<String>,
) -> Result<JsValue, JsError> {
    let network = crate::parse_network(network).map_err(err)?;
    let secret = crate::secret_from_hex(secret_hex).map_err(err)?;
    let card = crate::make_card(&secret, network, height, amount.as_deref(), desc.as_deref())
        .map_err(err)?;
    to_js(&card)
}

/// Parses a ZIP 324 link (any https host). Returns a CardInfo object; `link` in it is the
/// canonical `https://gift.zodl.com/#…` form.
#[wasm_bindgen(js_name = parseLink, unchecked_return_type = "CardInfo")]
pub fn parse_link(link: &str) -> Result<JsValue, JsError> {
    let card = crate::parse_link(link).map_err(err)?;
    to_js(&card)
}

/// The card's Orchard-only Unified Address for a secret (64 hex chars).
#[wasm_bindgen(js_name = cardAddress)]
pub fn card_address(secret_hex: &str, network: &str) -> Result<String, JsError> {
    let network = crate::parse_network(network).map_err(err)?;
    let secret = crate::secret_from_hex(secret_hex).map_err(err)?;
    crate::card_address(&secret, network).map_err(err)
}
