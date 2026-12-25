//! Browser / Node bindings (`wasm-pack build --target web -- --features wasm`).
//!
//! ```js
//! import init, * as engine from './zcard_engine.js';
//! await init({ module_or_path: wasmUrlOrBytes });
//! const w = await engine.scanCard(link, 'https://host/lightwalletd', (p) => console.log(p));
//! w.summary(10);                 // Summary: balance, spendable, fee, sweep, passOnFaceZats …
//! const next = w.passOnCard(10); // CardInfo of a fresh card for "pass it on" (keep its link!)
//! const tx = w.buildSweep(next.address, 10, onProgress);  // proves (CPU heavy, run in a Worker)
//! await engine.broadcast(endpoint, tx.rawHex);
//! await engine.txStatus(endpoint, tx.txid);              // { height, tip, confirmations }
//!
//! // Partial spend: part of the card to outputs, the rest to a fresh change card.
//! const change = w.changeCard();                          // seal + save it BEFORE building
//! const q = w.quotePayment([{ address: bobCard.address, zats: face + 10_000 }], true); // { feeZats, shortZats, changeZats, ok … }
//! const pay = w.buildPayment([{ address: bobCard.address, zats: face + 10_000 }], change.address, 10, onProgress);
//! // Several cards in one transaction: scanCards([linkA, linkB], endpoint) -> CardSet, same methods.
//! ```
//!
//! `endpoint` is the base URL of a gRPC-web `CompactTxStreamer` (lightwalletd protocol); the
//! method path is appended (`<endpoint>/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock`).
//! Requests use the global `fetch`, so the same build runs in a page, a Web Worker and Node 18+.
//! Errors are thrown as `Error("<kind>: <message>")`, kind one of `link server chain scan
//! recipient funds build`.

use wasm_bindgen::prelude::*;
use zcash_client_backend::proto::{
    compact_formats::CompactBlock,
    service::{
        BlockId, BlockRange, ChainSpec, Empty, RawTransaction, TreeState, TxFilter,
        compact_tx_streamer_client::CompactTxStreamerClient,
    },
};

use tonic_web_wasm_client::options::{Credentials, FetchOptions};

use crate::{DEFAULT_MIN_CONFIRMATIONS, Error, LightClient, Progress, Result};


#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen(typescript_custom_section)]
const TS: &str = r#"
export type Progress =
  | { stage: "connecting" }
  | { stage: "scanning"; height: number; start: number; tip: number }
  /** At most once, while the scan still runs: the card holds this and nothing up to the tip has spent it. The final
   *  summary may show more (a later payment). Never sent for an empty or claimed card. */
  | { stage: "found"; summary: Summary }
  | { stage: "scanned"; tip: number; notes: number }
  | { stage: "proving"; spends: number }
  | { stage: "proved"; txid: string }
  | { stage: "broadcasting" }
  | { stage: "broadcast"; txid: string };

/** All values in zatoshis. */
export interface Summary {
  network: "mainnet" | "testnet" | "regtest";
  birthday: number; tip: number;
  balanceZats: number; spendableZats: number; pendingZats: number;
  notes: number; spendableNotes: number; unsupportedOrchardZats: number;
  /** Received and spent again since the birthday (0 = nothing ever left the card); the last block that spent. */
  spentZats: number; lastSpentHeight: number | null;
  /** The mined transactions that spent the card's notes (display-hex txid), oldest first. */
  spentBy: { txid: string; height: number }[];
  /** Unix time of the server's tip block; null when the card's birthday is past the tip. */
  tipTime: number | null;
  minConfirmations: number; blocksToWait: number;
  feeZats: number; sweepZats: number;
  /** Face value of a new card made from this sweep; null when it would be dust. */
  passOnFaceZats: number | null;
}

export interface Sweep {
  txid: string; feeZats: number; valueZats: number; spends: number;
  targetHeight: number; expiryHeight: number; rawHex: string;
}

export interface TxStatus { height: number | null; tip: number; confirmations: number }

/** One output of a payment: a Unified Address with an Orchard receiver, and what it receives (zatoshis, > 0).
 *  A card as recipient gets its face value + the 10,000-zat claim reserve: the engine adds nothing. */
export interface PaymentOutput { address: string; zats: number }

/** What buildPayment would do, before any proof. All values in zatoshis. */
export interface PaymentQuote {
  /** Cards with spendable notes (all of them are spent), and the number of notes. */
  cards: number; spends: number;
  spendableZats: number;
  /** Not spendable yet (fewer confirmations than asked), and blocks until all of it is. */
  pendingZats: number; blocksToWait: number;
  outputsZats: number;
  /** ZIP 317 fee of this exact shape (spends, outputs, change output when withChange), at targetHeight. */
  feeZats: number;
  /** outputsZats + feeZats; shortZats = how much more spendable value that needs (0 = covered). */
  neededZats: number; shortZats: number;
  /** spendableZats - neededZats when covered: the change output's value, or (withChange false) what would be left over. */
  changeZats: number;
  withChange: boolean;
  /** buildPayment would go ahead: covered, at least one note, and nothing left over without a change output. */
  ok: boolean;
  targetHeight: number;
}

/** A built (not broadcast) payment. */
export interface Payment {
  txid: string; feeZats: number; spends: number; inputZats: number;
  /** The requested outputs, in the order given (the actions are shuffled on chain). */
  outputs: PaymentOutput[];
  /** inputZats - outputs - feeZats to the change address (0 allowed); null when no change address was given. */
  change: PaymentOutput | null;
  targetHeight: number; expiryHeight: number; rawHex: string;
}
"#;

fn js_err(e: Error) -> JsError {
    JsError::new(&e.to_string())
}

fn to_js<T: serde::Serialize>(value: &T) -> std::result::Result<JsValue, JsError> {
    value
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| JsError::new(&e.to_string()))
}

fn reporter(cb: Option<js_sys::Function>) -> impl FnMut(Progress) {
    move |p: Progress| {
        if let (Some(f), Ok(v)) = (cb.as_ref(), to_js(&p)) {
            let _ = f.call1(&JsValue::NULL, &v);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// gRPC-web transport

struct Web(CompactTxStreamerClient<tonic_web_wasm_client::Client>);

/// Most blocks one GetBlockRange call asks for; a longer scan is several calls in a row (G2 review). The site's
/// proxy ends a block stream after a fixed time (`deploy/envoy.yaml`, `max_stream_duration`) so that none is held open
/// for long, and a stream lasts as long as this side takes to scan it (the server waits for a slow reader). Measured
/// 2026-12-13 against the public testnet server: most 5,000-block stretches (about 35 hours of chain) scan in 1-5 s
/// here, but dense ones took up to 117 s (33.5 MB of compact blocks, which arrive in 4 s; the time is the scan). So
/// `blocks` also picks up where a stream stopped early, and a slow device on a dense stretch never fails for it.
/// 5,000 keeps a fast stretch at about 18 calls a minute, inside the proxy's 60 per visitor.
const BLOCK_RANGE_CHUNK: u32 = 5_000;

impl Web {
    fn new(endpoint: &str) -> Self {
        let base = endpoint.trim_end_matches('/').to_owned();
        // Credentials omitted: the light-wallet route is same-origin, so the browser would otherwise attach this
        // site's cookies (the X sign-in session) to every chain read, and the proxy forwards them to a third-party
        // server (G2 review). The proxy strips them too; this keeps them from leaving the browser at all.
        let options = FetchOptions::new().credentials(Credentials::Omit);
        Web(CompactTxStreamerClient::new(tonic_web_wasm_client::Client::new_with_options(base, options)))
    }
}

/// `start..=end` as consecutive ranges of at most `chunk` blocks.
fn block_chunks(start: u32, end: u32, chunk: u32) -> impl Iterator<Item = (u32, u32)> {
    let chunk = chunk.max(1);
    let mut next = Some(start).filter(|s| *s <= end);
    std::iter::from_fn(move || {
        let s = next?;
        let e = s.saturating_add(chunk - 1).min(end);
        next = if e < end { Some(e + 1) } else { None };
        Some((s, e))
    })
}

fn server(what: &str, e: impl std::fmt::Display) -> Error {
    Error::Server(format!("{what}: {e}"))
}

impl LightClient for Web {
    async fn latest_height(&mut self) -> Result<u32> {
        let b = self.0.get_latest_block(ChainSpec {}).await.map_err(|e| server("GetLatestBlock", e))?;
        Ok(b.into_inner().height as u32)
    }

    async fn info(&mut self) -> Result<(String, String)> {
        let i = self.0.get_lightd_info(Empty {}).await.map_err(|e| server("GetLightdInfo", e))?.into_inner();
        Ok((i.chain_name, i.consensus_branch_id))
    }

    async fn tree_state(&mut self, height: u32) -> Result<TreeState> {
        Ok(self
            .0
            .get_tree_state(BlockId { height: u64::from(height), hash: vec![] })
            .await
            .map_err(|e| server("GetTreeState", e))?
            .into_inner())
    }

    async fn blocks(
        &mut self,
        start: u32,
        end: u32,
        f: &mut dyn FnMut(CompactBlock) -> Result<()>,
    ) -> Result<()> {
        for (s, e) in block_chunks(start, end, BLOCK_RANGE_CHUNK) {
            let mut from = s;
            while from <= e {
                let range = BlockRange {
                    start: Some(BlockId { height: u64::from(from), hash: vec![] }),
                    end: Some(BlockId { height: u64::from(e), hash: vec![] }),
                    pool_types: vec![],
                };
                let mut stream = self.0.get_block_range(range).await.map_err(|e| server("GetBlockRange", e))?.into_inner();
                let mut progressed = false;
                let ended = loop {
                    match stream.message().await {
                        Ok(Some(block)) => {
                            let next = u32::try_from(block.height).unwrap_or(u32::MAX).saturating_add(1);
                            f(block)?; // a scan error is final, never a reason to ask again
                            if next > from {
                                from = next;
                                progressed = true;
                            }
                        }
                        Ok(None) => break Ok(()),
                        Err(err) => break Err(server("GetBlockRange", err)),
                    }
                };
                if from > e {
                    break; // the whole range arrived (an error after its last block changes nothing)
                }
                // Stopped before the end of its range (the proxy's time limit, or a dropped connection). After at least
                // one new block, ask again from the next one. With nothing new: the error, or for a stream that ended
                // early with no error, the caller's "server stopped at block" check.
                if !progressed {
                    return ended;
                }
            }
        }
        Ok(())
    }

    async fn send(&mut self, raw: Vec<u8>) -> Result<()> {
        let r = self
            .0
            .send_transaction(RawTransaction { data: raw, height: 0 })
            .await
            .map_err(|e| server("SendTransaction", e))?
            .into_inner();
        if r.error_code != 0 {
            return Err(Error::Server(format!("transaction rejected ({}): {}", r.error_code, r.error_message)));
        }
        Ok(())
    }

    async fn tx_height(&mut self, txid: [u8; 32]) -> Result<Option<u32>> {
        match self.0.get_transaction(TxFilter { block: None, index: 0, hash: txid.to_vec() }).await {
            // Unmined transactions report height 0 or a sentinel near u64::MAX.
            Ok(r) => Ok(u32::try_from(r.into_inner().height).ok().filter(|h| *h > 0 && *h < u32::MAX)),
            Err(s) if s.code() == tonic::Code::NotFound => Ok(None),
            Err(e) => Err(server("GetTransaction", e)),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// API

/// A scanned card. Holds the card's spending key: drop it (`free()`) when done.
#[wasm_bindgen]
pub struct CardWallet {
    scan: crate::CardScan,
}

/// Scans the card of a ZIP 324 link from its birthday to the server's tip.
#[wasm_bindgen(js_name = scanCard)]
pub async fn scan_card(
    link: String,
    endpoint: String,
    #[wasm_bindgen(unchecked_param_type = "(p: Progress) => void")] on_progress: Option<js_sys::Function>,
) -> std::result::Result<CardWallet, JsError> {
    let mut client = Web::new(&endpoint);
    let mut report = reporter(on_progress);
    let scan = crate::scan(&mut client, &link, &mut report).await.map_err(js_err)?;
    Ok(CardWallet { scan })
}

#[wasm_bindgen]
impl CardWallet {
    /// What the card holds and what a sweep would send (default 10 confirmations).
    #[wasm_bindgen(unchecked_return_type = "Summary")]
    pub fn summary(&self, min_confirmations: Option<u32>) -> std::result::Result<JsValue, JsError> {
        to_js(&self.scan.summary(min_confirmations.unwrap_or(DEFAULT_MIN_CONFIRMATIONS)).map_err(js_err)?)
    }

    /// A fresh card to pass this one on to: birthday = the scanned tip, face value = the sweep
    /// minus the new card's own claim fee reserve. Show or store its link BEFORE sweeping into it.
    #[wasm_bindgen(js_name = passOnCard, unchecked_return_type = "import('./zcard').CardInfo | any")]
    pub fn pass_on_card(&self, min_confirmations: Option<u32>) -> std::result::Result<JsValue, JsError> {
        let s = self.scan.summary(min_confirmations.unwrap_or(DEFAULT_MIN_CONFIRMATIONS)).map_err(js_err)?;
        let face = s.pass_on_face_zats.ok_or_else(|| {
            js_err(Error::Funds(format!(
                "{} zats spendable is too little to pass on as a new card (needs more than fee + reserve + dust floor)",
                s.spendable_zats
            )))
        })?;
        to_js(&crate::new_pass_on_card(self.scan.network(), self.scan.tip(), face).map_err(js_err)?)
    }

    /// Builds and proves the sweep of every spendable note to `address` (a Unified Address with
    /// an Orchard receiver). Synchronous and CPU heavy: call it from a Web Worker in a page.
    #[wasm_bindgen(js_name = buildSweep, unchecked_return_type = "Sweep")]
    pub fn build_sweep(
        &self,
        address: String,
        min_confirmations: Option<u32>,
        #[wasm_bindgen(unchecked_param_type = "(p: Progress) => void")] on_progress: Option<js_sys::Function>,
    ) -> std::result::Result<JsValue, JsError> {
        let mut report = reporter(on_progress);
        let rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let sweep = self
            .scan
            .build_sweep(&address, min_confirmations.unwrap_or(DEFAULT_MIN_CONFIRMATIONS), rng, &mut report)
            .map_err(js_err)?;
        to_js(&sweep)
    }

    /// What `buildPayment` would do: fee, shortfall, change. Throws only for a request that can never be built.
    #[wasm_bindgen(js_name = quotePayment, unchecked_return_type = "PaymentQuote")]
    pub fn quote_payment(
        &self,
        #[wasm_bindgen(unchecked_param_type = "PaymentOutput[]")] outputs: JsValue,
        with_change: bool,
        min_confirmations: Option<u32>,
    ) -> std::result::Result<JsValue, JsError> {
        quote(&[&self.scan], outputs, with_change, min_confirmations)
    }

    /// Builds and proves a payment from this card: every spendable note to `outputs` (in order) plus,
    /// when `change` is an address, the rest minus the fee to it. Throws `funds: short by …` when the
    /// card does not cover outputs + fee. Synchronous and CPU heavy: call it from a Web Worker.
    #[wasm_bindgen(js_name = buildPayment, unchecked_return_type = "Payment")]
    pub fn build_payment(
        &self,
        #[wasm_bindgen(unchecked_param_type = "PaymentOutput[]")] outputs: JsValue,
        change: Option<String>,
        min_confirmations: Option<u32>,
        #[wasm_bindgen(unchecked_param_type = "(p: Progress) => void")] on_progress: Option<js_sys::Function>,
    ) -> std::result::Result<JsValue, JsError> {
        pay(&[&self.scan], outputs, change, min_confirmations, on_progress)
    }

    /// A fresh card for a payment's change: new secret, birthday = the scanned tip, no amount in the link.
    /// Seal and save it BEFORE building the payment that pays into it.
    #[wasm_bindgen(js_name = changeCard, unchecked_return_type = "import('./zcard').CardInfo | any")]
    pub fn change_card(&self) -> std::result::Result<JsValue, JsError> {
        to_js(&crate::new_change_card(self.scan.network(), self.scan.tip()).map_err(js_err)?)
    }
}

/// `[{ address, zats }]`, nothing else: serde-wasm-bindgen skips unknown object keys, so a field the engine does not
/// honour (a memo, say) is refused here instead of silently dropped.
fn outputs_from_js(outputs: JsValue) -> std::result::Result<Vec<crate::PaymentOutput>, JsError> {
    let bad = |m: String| js_err(Error::Recipient(format!("outputs must be [{{ address, zats }}]: {m}")));
    if let Some(list) = outputs.dyn_ref::<js_sys::Array>() {
        for (i, o) in list.iter().enumerate() {
            if let Some(o) = o.dyn_ref::<js_sys::Object>() {
                for k in js_sys::Object::keys(o).iter() {
                    let k = k.as_string().unwrap_or_default();
                    if k != "address" && k != "zats" {
                        return Err(bad(format!("output {}: unknown field `{k}`", i + 1)));
                    }
                }
            }
        }
    }
    serde_wasm_bindgen::from_value(outputs).map_err(|e| bad(e.to_string()))
}

fn quote(
    cards: &[&crate::CardScan],
    outputs: JsValue,
    with_change: bool,
    min_confirmations: Option<u32>,
) -> std::result::Result<JsValue, JsError> {
    let outputs = outputs_from_js(outputs)?;
    let q = crate::quote_payment(cards, &outputs, with_change, min_confirmations.unwrap_or(DEFAULT_MIN_CONFIRMATIONS)).map_err(js_err)?;
    to_js(&q)
}

fn pay(
    cards: &[&crate::CardScan],
    outputs: JsValue,
    change: Option<String>,
    min_confirmations: Option<u32>,
    on_progress: Option<js_sys::Function>,
) -> std::result::Result<JsValue, JsError> {
    let outputs = outputs_from_js(outputs)?;
    let mut report = reporter(on_progress);
    let rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
    let p = crate::build_payment(
        cards,
        &outputs,
        change.as_deref(),
        min_confirmations.unwrap_or(DEFAULT_MIN_CONFIRMATIONS),
        rng,
        &mut report,
    )
    .map_err(js_err)?;
    to_js(&p)
}

/// Several cards scanned up to one tip, to pay from together (one transaction, each card signs its own spends).
/// Holds every card's spending key: drop it (`free()`) when done.
#[wasm_bindgen]
pub struct CardSet {
    scans: Vec<crate::CardScan>,
}

/// Scans several ZIP 324 links up to the same tip (the server's tip when the first scan starts).
#[wasm_bindgen(js_name = scanCards)]
pub async fn scan_cards(
    links: Vec<String>,
    endpoint: String,
    #[wasm_bindgen(unchecked_param_type = "(p: Progress) => void")] on_progress: Option<js_sys::Function>,
) -> std::result::Result<CardSet, JsError> {
    let mut client = Web::new(&endpoint);
    let mut report = reporter(on_progress);
    let scans = crate::scan_cards(&mut client, &links, &mut report).await.map_err(js_err)?;
    Ok(CardSet { scans })
}

#[wasm_bindgen]
impl CardSet {
    fn refs(&self) -> Vec<&crate::CardScan> {
        self.scans.iter().collect()
    }

    /// One summary per card, in the order of the links (default 10 confirmations).
    #[wasm_bindgen(unchecked_return_type = "Summary[]")]
    pub fn summaries(&self, min_confirmations: Option<u32>) -> std::result::Result<JsValue, JsError> {
        let m = min_confirmations.unwrap_or(DEFAULT_MIN_CONFIRMATIONS);
        let s = self.scans.iter().map(|c| c.summary(m)).collect::<crate::Result<Vec<_>>>().map_err(js_err)?;
        to_js(&s)
    }

    /// As `CardWallet.quotePayment`, over every card's notes.
    #[wasm_bindgen(js_name = quotePayment, unchecked_return_type = "PaymentQuote")]
    pub fn quote_payment(
        &self,
        #[wasm_bindgen(unchecked_param_type = "PaymentOutput[]")] outputs: JsValue,
        with_change: bool,
        min_confirmations: Option<u32>,
    ) -> std::result::Result<JsValue, JsError> {
        quote(&self.refs(), outputs, with_change, min_confirmations)
    }

    /// As `CardWallet.buildPayment`, spending every card's spendable notes in one transaction.
    #[wasm_bindgen(js_name = buildPayment, unchecked_return_type = "Payment")]
    pub fn build_payment(
        &self,
        #[wasm_bindgen(unchecked_param_type = "PaymentOutput[]")] outputs: JsValue,
        change: Option<String>,
        min_confirmations: Option<u32>,
        #[wasm_bindgen(unchecked_param_type = "(p: Progress) => void")] on_progress: Option<js_sys::Function>,
    ) -> std::result::Result<JsValue, JsError> {
        pay(&self.refs(), outputs, change, min_confirmations, on_progress)
    }

    /// As `CardWallet.changeCard` (birthday = the cards' common tip).
    #[wasm_bindgen(js_name = changeCard, unchecked_return_type = "import('./zcard').CardInfo | any")]
    pub fn change_card(&self) -> std::result::Result<JsValue, JsError> {
        let first = &self.scans[0]; // scan_cards refuses an empty list
        to_js(&crate::new_change_card(first.network(), first.tip()).map_err(js_err)?)
    }
}

/// Sends a built transaction (`Sweep.rawHex`) to the server's mempool.
#[wasm_bindgen]
pub async fn broadcast(endpoint: String, raw_hex: String) -> std::result::Result<(), JsError> {
    let raw = hex::decode(raw_hex.trim()).map_err(|e| JsError::new(&format!("build: bad raw hex: {e}")))?;
    Web::new(&endpoint).send(raw).await.map_err(js_err)
}

/// Mined height, tip and confirmations of a transaction (display-hex txid).
#[wasm_bindgen(js_name = txStatus, unchecked_return_type = "TxStatus")]
pub async fn tx_status(endpoint: String, txid: String) -> std::result::Result<JsValue, JsError> {
    to_js(&crate::tx_status(&mut Web::new(&endpoint), &txid).await.map_err(js_err)?)
}

/// Builds the Halo 2 proving key a sweep at `height` will use, ahead of time (optional).
#[wasm_bindgen(js_name = prepareProver)]
pub fn prepare_prover(network: &str, height: u32) -> std::result::Result<(), JsError> {
    let n = zcard::parse_network(network).map_err(|e| JsError::new(&e.to_string()))?;
    crate::prepare_prover(n, height);
    Ok(())
}

/// Throws (`recipient: …`) unless `address` can take a fully shielded sweep on `network`
/// (`m|t|r` or a network name): a Unified Address of that network with an Orchard receiver.
#[wasm_bindgen(js_name = checkAddress)]
pub fn check_address(network: &str, address: &str) -> std::result::Result<(), JsError> {
    let n = zcard::parse_network(network).map_err(|e| JsError::new(&e.to_string()))?;
    crate::ironwood_recipient(&crate::Params::new(n), address).map(|_| ()).map_err(js_err)
}
