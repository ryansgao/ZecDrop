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

use crate::{Error, LightClient, Progress, Result};

/// ZIP 324 sweeps spend notes received from someone else: the upstream wallet default
/// (`zcash_client_backend` `ConfirmationsPolicy::default().untrusted`) is 10 confirmations.
const DEFAULT_MIN_CONFIRMATIONS: u32 = 10;

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen(typescript_custom_section)]
const TS: &str = r#"
export type Progress =
  | { stage: "connecting" }
  | { stage: "scanning"; height: number; start: number; tip: number }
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
