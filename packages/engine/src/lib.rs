//! `zcard-engine`: claim a ZIP 324 card without a wallet app.
//!
//! Given a card link (any host; the secret is BIP 39 entropy, the payment wallet is ZIP 32
//! account 0 of its seed) and a light-wallet server, the engine
//!
//! 1. **scans** the card: compact blocks from the link's birthday height to the chain tip,
//!    trial-decrypted with upstream `zcash_client_backend::scanning::scan_block` (the same code
//!    every librustzcash wallet runs), spends detected by nullifier, note commitments kept in an
//!    in-memory `shardtree` seeded with the server's tree state at `birthday - 1`;
//! 2. **sweeps** it: one fully shielded transaction that spends every confirmed Ironwood note
//!    of the card into one Ironwood output to the given address, fee by the ZIP 317 rule in
//!    `zcash_primitives`, built and proved (Halo 2) by `zcash_primitives`' `Builder`, with the
//!    card's outgoing viewing key discarded (ZIP 324: the minter, who also holds the link,
//!    cannot see where the money went);
//! 3. **pays** from it ([`build_payment`]): every confirmed note of one or more cards to N
//!    ordered outputs plus an optional change output, same fee rule, same discarded OVK.
//!
//! This is ZODL's gift-card sweep (`zodl-swift-wallet-sdk` `rust/src/send_max.rs`: send-max,
//! ZIP 317, `OvkPolicy::Discard`) without the sqlite wallet, which does not compile to the
//! browser. `tests/regtest` checks both against the same Zebra node.
//!
//! The transport is abstracted by [`LightClient`]; the `wasm` feature implements it with
//! gRPC-web over `fetch` (browser, Web Worker, Node 18+).

use std::collections::{BTreeMap, HashMap, VecDeque};

use incrementalmerkletree::{Marking, Position, Retention};
use orchard::{
    keys::{FullViewingKey, PreparedIncomingViewingKey, Scope, SpendAuthorizingKey},
    note_encryption::{IronwoodDomain, OrchardDomain},
    tree::MerkleHashOrchard,
};
use prost::Message;
use rand_core::{CryptoRng, Rng};
use serde::{Deserialize, Serialize};
use shardtree::{ShardTree, store::memory::MemoryShardStore};
use zcash_client_backend::{
    data_api::{BlockMetadata, IRONWOOD_SHARD_HEIGHT, chain::ChainState},
    proto::{
        compact_formats::{CompactBlock, CompactOrchardAction},
        service::TreeState,
    },
    scanning::{ScanBlockError, ScanError, ScanningKeyOps, ScanningKeys, SpendIdentifiers, scan_block},
};
use zcash_keys::{address::Address, keys::UnifiedSpendingKey};
use zcash_primitives::transaction::{
    builder::{BuildConfig, Builder, BundlePadding},
    fees::zip317::FeeRule,
};
use zcash_protocol::{
    consensus::{
        BlockHeight, BranchId, MAIN_NETWORK, NetworkType, NetworkUpgrade, Parameters, TEST_NETWORK,
        UPGRADES_IN_ORDER,
    },
    local_consensus::LocalNetwork,
    memo::MemoBytes,
    value::Zatoshis,
};

pub mod prover;
#[cfg(feature = "wasm")]
pub mod wasm;

// Linked only so the `wasm` feature can switch their browser backends on (see Cargo.toml).
use getrandom02 as _;
use getrandom04 as _;

pub use zcard::liberated_payment::CLAIM_FEE_RESERVE;

/// Orchard/Ironwood note commitment tree depth.
const DEPTH: u8 = orchard::NOTE_COMMITMENT_TREE_DEPTH as u8;
/// How far before the birthday a scan starts again when the server's tree state there does not
/// link to the next block (see [`scan`]), in order. 0 = at the birthday.
const STEP_BACK: [u32; 4] = [0, 500, 5_000, 50_000];
/// Checkpoints kept in the in-memory tree: enough for any anchor depth a sweep uses.
const MAX_CHECKPOINTS: usize = 200;
/// Confirmations a received note needs before it is spent, unless the caller says otherwise: upstream's
/// wallet default (`ConfirmationsPolicy::default().untrusted`).
pub const DEFAULT_MIN_CONFIRMATIONS: u32 = 10;

type Tree = ShardTree<MemoryShardStore<MerkleHashOrchard, BlockHeight>, DEPTH, IRONWOOD_SHARD_HEIGHT>;

// ---------------------------------------------------------------------------------------------
// Errors

#[derive(Debug)]
pub enum Error {
    /// The card link could not be read.
    Link(String),
    /// The light-wallet server failed or answered something unusable.
    Server(String),
    /// The server's chain does not match the card's network or our consensus rules.
    Chain(String),
    /// Scanning failed (a block did not fit the previous one, or a tree was inconsistent).
    Scan(String),
    /// The destination address cannot receive a fully shielded Ironwood output.
    Recipient(String),
    /// Nothing (or not enough) to sweep yet.
    Funds(String),
    /// Building or proving the transaction failed.
    Build(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (kind, msg) = match self {
            Error::Link(m) => ("link", m),
            Error::Server(m) => ("server", m),
            Error::Chain(m) => ("chain", m),
            Error::Scan(m) => ("scan", m),
            Error::Recipient(m) => ("recipient", m),
            Error::Funds(m) => ("funds", m),
            Error::Build(m) => ("build", m),
        };
        write!(f, "{kind}: {msg}")
    }
}

impl std::error::Error for Error {}

impl Error {
    /// Short machine-readable kind (`link`, `server`, `chain`, `scan`, `recipient`, `funds`, `build`).
    pub fn kind(&self) -> &'static str {
        match self {
            Error::Link(_) => "link",
            Error::Server(_) => "server",
            Error::Chain(_) => "chain",
            Error::Scan(_) => "scan",
            Error::Recipient(_) => "recipient",
            Error::Funds(_) => "funds",
            Error::Build(_) => "build",
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;

// ---------------------------------------------------------------------------------------------
// Consensus parameters

/// Mainnet's NU8 height (ZIP 280, "Mainnet: 3685000"; live since 2026-12-17). The pinned librustzcash
/// revision predates it and answers `None`; its main has the same number (`zcash_protocol`
/// `consensus.rs`). Remove this once the pin moves past that commit (a test says when).
const MAINNET_NU8: BlockHeight = BlockHeight::from_u32(3_685_000);

/// Consensus parameters for a network type. Mainnet and testnet use upstream's activation
/// heights (testnet NU8: 4,726,000), plus [`MAINNET_NU8`]. Regtest has no fixed
/// heights, so every upgrade up to the newest the crates know is taken as active from height 1,
/// until [`check_server`] learns the regtest node's upgrade from its consensus branch (a regtest
/// node may stop at an earlier upgrade, as Zebra 7.2.0 stops at NU7).
#[derive(Clone, Debug)]
pub enum Params {
    Main,
    Test,
    Regtest(LocalNetwork),
}

/// The oldest upgrade a regtest server may be on: the engine builds v6 transactions with an
/// Ironwood bundle, and v4 transactions stop being valid at NU7 (ZIP 2003).
const REGTEST_OLDEST: NetworkUpgrade = NetworkUpgrade::Nu7;

impl Params {
    pub fn new(network: NetworkType) -> Self {
        match network {
            NetworkType::Main => Params::Main,
            NetworkType::Test => Params::Test,
            NetworkType::Regtest => Params::regtest_through(*UPGRADES_IN_ORDER.last().expect("upgrades")),
        }
    }

    /// Regtest with `last` and every earlier upgrade active from height 1, later ones not at all.
    fn regtest_through(last: NetworkUpgrade) -> Self {
        let pos = |nu: NetworkUpgrade| UPGRADES_IN_ORDER.iter().position(|u| *u == nu);
        let end = pos(last);
        let at = |nu: NetworkUpgrade| (pos(nu) <= end).then_some(BlockHeight::from_u32(1));
        Params::Regtest(LocalNetwork {
            overwinter: at(NetworkUpgrade::Overwinter),
            sapling: at(NetworkUpgrade::Sapling),
            blossom: at(NetworkUpgrade::Blossom),
            heartwood: at(NetworkUpgrade::Heartwood),
            canopy: at(NetworkUpgrade::Canopy),
            nu5: at(NetworkUpgrade::Nu5),
            nu6: at(NetworkUpgrade::Nu6),
            nu6_1: at(NetworkUpgrade::Nu6_1),
            nu6_2: at(NetworkUpgrade::Nu6_2),
            nu6_3: at(NetworkUpgrade::Nu6_3),
            nu7: at(NetworkUpgrade::Nu7),
            nu8: at(NetworkUpgrade::Nu8),
        })
    }
}

impl Parameters for Params {
    fn network_type(&self) -> NetworkType {
        match self {
            Params::Main => NetworkType::Main,
            Params::Test => NetworkType::Test,
            Params::Regtest(_) => NetworkType::Regtest,
        }
    }

    fn activation_height(&self, nu: NetworkUpgrade) -> Option<BlockHeight> {
        match self {
            Params::Main if nu == NetworkUpgrade::Nu8 => Some(MAINNET_NU8),
            Params::Main => MAIN_NETWORK.activation_height(nu),
            Params::Test => TEST_NETWORK.activation_height(nu),
            Params::Regtest(local) => local.activation_height(nu),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Light-wallet transport

/// What the engine needs from a lightwalletd-compatible `CompactTxStreamer` server.
#[allow(async_fn_in_trait)]
pub trait LightClient {
    /// Height of the chain tip.
    async fn latest_height(&mut self) -> Result<u32>;
    /// `(chain name, consensus branch id as 8 hex digits)` from `GetLightdInfo`.
    async fn info(&mut self) -> Result<(String, String)>;
    /// `GetTreeState` at `height` (the state at the end of that block).
    async fn tree_state(&mut self, height: u32) -> Result<TreeState>;
    /// `GetBlockRange(start..=end)`, every block passed to `f` in order.
    async fn blocks(
        &mut self,
        start: u32,
        end: u32,
        f: &mut dyn FnMut(CompactBlock) -> Result<()>,
    ) -> Result<()>;
    /// `SendTransaction`. Errors carry the server's rejection message.
    async fn send(&mut self, raw: Vec<u8>) -> Result<()>;
    /// The height a transaction was mined at, or `None` while it is unmined / unknown.
    async fn tx_height(&mut self, txid: [u8; 32]) -> Result<Option<u32>>;
}

/// Refuses a server on another network, or whose consensus branch for the next block differs
/// from ours (a transaction built for the wrong branch is invalid: the v6 sighash and txid commit
/// to it, ZIP 244). On regtest, a server on NU7 or a later upgrade the crates know first sets
/// `params` to that upgrade (regtest has no fixed activation heights).
pub async fn check_server<C: LightClient>(client: &mut C, params: &mut Params, tip: u32) -> Result<()> {
    let (chain, branch) = client.info().await?;
    // Zebra 7.2.0 reports regtest as `test` (its regtest is a configured testnet);
    // lightwalletd reports `regtest`.
    let accepted: &[&str] = match params.network_type() {
        NetworkType::Main => &["main"],
        NetworkType::Test => &["test"],
        NetworkType::Regtest => &["regtest", "test"],
    };
    let want_chain = accepted[0];
    if !chain.is_empty() && !accepted.iter().any(|c| chain.eq_ignore_ascii_case(c)) {
        return Err(Error::Chain(format!(
            "the server is on `{chain}`, the card is for `{want_chain}`"
        )));
    }
    if !branch.is_empty() {
        let theirs = u32::from_str_radix(branch.trim_start_matches("0x"), 16)
            .map_err(|_| Error::Server(format!("bad consensus branch id `{branch}`")))?;
        if let Params::Regtest(_) = params {
            let mut known = UPGRADES_IN_ORDER.iter().skip_while(|u| **u != REGTEST_OLDEST);
            if let Some(nu) = known.find(|u| u32::from(u.branch_id()) == theirs) {
                *params = Params::regtest_through(*nu);
            }
        }
        let ours = u32::from(BranchId::for_height(&*params, BlockHeight::from_u32(tip + 1)));
        if theirs != ours {
            return Err(Error::Chain(format!(
                "server consensus branch {theirs:08x} != ours {ours:08x} at height {}",
                tip + 1
            )));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Progress

/// Progress events, in order: `connecting`, `scanning` (repeated, `found` at most once among them),
/// `scanned`, `proving`, `proved`, `broadcasting`, `broadcast`.
#[derive(Serialize, Debug, Clone)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum Progress {
    Connecting,
    #[serde(rename_all = "camelCase")]
    Scanning { height: u32, start: u32, tip: u32 },
    /// What the card holds as far as the scan can tell early: a note was found, and no block up to the
    /// tip spends it. The rest of the scan still looks for more notes and builds the tree a sweep needs;
    /// its own summary is the final word. Not sent when there is nothing to say early.
    Found { summary: Box<Summary> },
    #[serde(rename_all = "camelCase")]
    Scanned { tip: u32, notes: usize },
    #[serde(rename_all = "camelCase")]
    Proving { spends: usize },
    #[serde(rename_all = "camelCase")]
    Proved { txid: String },
    Broadcasting,
    #[serde(rename_all = "camelCase")]
    Broadcast { txid: String },
}

// ---------------------------------------------------------------------------------------------
// Card wallet

#[derive(Clone)]
struct OwnedNote {
    note: orchard::Note,
    position: Position,
    height: u32,
}

/// A scanned card: its unspent notes and the note commitment tree needed to spend them.
pub struct CardScan {
    params: Params,
    usk: UnifiedSpendingKey,
    birthday: u32,
    tip: u32,
    /// Unspent Ironwood notes, keyed by nullifier bytes.
    ironwood: BTreeMap<[u8; 32], OwnedNote>,
    /// Value of unspent notes in the (sealed) Orchard pool. Found, reported, never swept here:
    /// Orchard value can only leave through the NU6.3 turnstile, which this engine does not build.
    orchard_value: u64,
    /// Value of the card's notes (either pool) that were received and then spent within the scan:
    /// tells "already claimed" apart from "nothing has arrived yet" when the balance is 0.
    spent_zats: u64,
    /// Height of the last block that spent one of the card's notes.
    last_spent_height: Option<u32>,
    /// The transactions that spent the card's notes, oldest first.
    spent_by: Vec<SpentBy>,
    /// Unix time of the tip block, when the scan streamed it (not when the card is born after the tip).
    tip_time: Option<u32>,
    tree: Tree,
}

/// What a scan found, and what a sweep would do. All values in zatoshis.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub network: &'static str,
    pub birthday: u32,
    pub tip: u32,
    /// Every unspent Ironwood note the card holds, confirmed or not.
    pub balance_zats: u64,
    /// Notes with at least `min_confirmations`: what a sweep spends now.
    pub spendable_zats: u64,
    /// Ironwood value still waiting for confirmations.
    pub pending_zats: u64,
    pub notes: usize,
    pub spendable_notes: usize,
    /// Orchard-pool value found on the card; this engine does not sweep it.
    pub unsupported_orchard_zats: u64,
    /// Value received by the card and spent again since its birthday (0 = nothing ever left it).
    pub spent_zats: u64,
    /// Height of the last block that spent one of the card's notes (`None` = none did).
    pub last_spent_height: Option<u32>,
    /// The mined transactions that spent the card's notes, oldest first: lets a page that broadcast a
    /// sweep tell its own transaction from someone else's without a transaction lookup.
    pub spent_by: Vec<SpentBy>,
    /// Unix time of the server's tip block, when the scan read it; lets the page tell a stale
    /// server from an empty card. `None` when the card's birthday is past the tip.
    pub tip_time: Option<u32>,
    pub min_confirmations: u32,
    /// Blocks until the newest unconfirmed note becomes spendable (0 = none waiting).
    pub blocks_to_wait: u32,
    /// ZIP 317 fee of the sweep transaction (0 when there is nothing to sweep).
    pub fee_zats: u64,
    /// What the destination receives: spendable minus fee (0 when that is not positive).
    pub sweep_zats: u64,
    /// Face value of a new card if the sweep goes into one ("pass it on"): sweep minus the
    /// new card's own claim fee reserve. `None` when that would be at or below the ZIP 317
    /// marginal fee (the next claimant's wallet would treat it as dust).
    pub pass_on_face_zats: Option<u64>,
}

/// A mined transaction that spent notes of the card.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpentBy {
    /// Display (big-endian) hex, as [`Sweep::txid`].
    pub txid: String,
    pub height: u32,
}

/// A built (and possibly broadcast) sweep.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Sweep {
    /// Transaction id, display (big-endian) hex, as block explorers and `getrawtransaction` use.
    pub txid: String,
    pub fee_zats: u64,
    /// Value of the single output.
    pub value_zats: u64,
    pub spends: usize,
    pub target_height: u32,
    pub expiry_height: u32,
    /// Raw transaction, hex.
    pub raw_hex: String,
}

/// Parses a card link (any https host, ZIP 324 v1 or the legacy forms `zcard` reads).
pub fn card_from_link(link: &str) -> Result<(zcard::LiberatedPayment, Params, UnifiedSpendingKey)> {
    let payment = zcard::LiberatedPayment::parse(link.trim()).map_err(|e| Error::Link(e.to_string()))?;
    let params = Params::new(payment.network());
    let usk = payment.spending_key(&params).map_err(|e| Error::Link(e.to_string()))?;
    Ok((payment, params, usk))
}

/// One of the card's incoming viewing keys, prepared for trial decryption once. `scan_block` asks for
/// the prepared key again for every transaction, and upstream's own [`ScanningKey`] computes its
/// tables each time; that alone was a large part of an old card's scan (BACKLOG C4).
///
/// [`ScanningKey`]: zcash_client_backend::scanning::ScanningKey
struct CardKey {
    ivk: PreparedIncomingViewingKey,
    fvk: FullViewingKey,
    scope: Scope,
}

macro_rules! card_key_for {
    ($domain:ty) => {
        impl ScanningKeyOps<$domain, u32, orchard::note::Nullifier> for CardKey {
            fn prepare(&self) -> PreparedIncomingViewingKey {
                self.ivk.clone()
            }
            fn account_id(&self) -> &u32 {
                &0
            }
            fn key_scope(&self) -> Option<Scope> {
                Some(self.scope)
            }
            fn nf(&self, note: &orchard::Note, _: Position) -> Option<orchard::note::Nullifier> {
                Some(note.nullifier(&self.fvk))
            }
        }
    };
}
card_key_for!(OrchardDomain);
card_key_for!(IronwoodDomain);

/// The keys a card's blocks are tried with: `(until a note of the card is spent, from then on)`.
///
/// Sapling is never tried: a card's address has no Sapling receiver (`zcard` hands out the Orchard
/// receiver only) and the engine reports no Sapling value. The internal (change) address is not
/// shown anywhere: a wallet that holds the card's seed pays it only as change, in a transaction that
/// spends the card's notes, so it is tried from the first such block on ([`Walk::is_spent_by`]).
fn card_keys(usk: &UnifiedSpendingKey) -> (ScanningKeys<u32, Scope>, ScanningKeys<u32, Scope>) {
    let fvk = FullViewingKey::from(usk.orchard().expect("a card has an Orchard key"));
    let key = |scope| CardKey { ivk: PreparedIncomingViewingKey::new(&fvk.to_ivk(scope)), fvk: fvk.clone(), scope };
    let keys = |scopes: &[Scope]| {
        ScanningKeys::new(
            HashMap::new(),
            scopes.iter().map(|s| (*s, Box::new(key(*s)) as Box<_>)).collect(),
            scopes.iter().map(|s| (*s, Box::new(key(*s)) as Box<_>)).collect(),
        )
    };
    (keys(&[Scope::External]), keys(&[Scope::External, Scope::Internal]))
}

/// Scans a card from its birthday to the server's tip.
pub async fn scan<C: LightClient>(
    client: &mut C,
    link: &str,
    progress: &mut dyn FnMut(Progress),
) -> Result<CardScan> {
    scan_to(client, link, None, progress).await
}

/// Scans several cards up to one tip (the server's tip when the first scan starts), so that a
/// payment can spend notes of all of them in one transaction: the spends of one bundle share one
/// anchor, and [`build_payment`] refuses cards scanned up to different blocks.
pub async fn scan_cards<C: LightClient>(
    client: &mut C,
    links: &[String],
    progress: &mut dyn FnMut(Progress),
) -> Result<Vec<CardScan>> {
    if links.is_empty() {
        return Err(Error::Link("no card to scan".into()));
    }
    let tip = client.latest_height().await?;
    let mut scans = Vec::with_capacity(links.len());
    for link in links {
        scans.push(scan_to(client, link, Some(tip), progress).await?);
    }
    Ok(scans)
}

/// As [`scan`], up to `tip` when given (else the server's tip).
async fn scan_to<C: LightClient>(
    client: &mut C,
    link: &str,
    tip: Option<u32>,
    progress: &mut dyn FnMut(Progress),
) -> Result<CardScan> {
    let (payment, mut params, usk) = card_from_link(link)?;
    progress(Progress::Connecting);
    let tip = match tip {
        Some(t) => t,
        None => client.latest_height().await?,
    };
    check_server(client, &mut params, tip).await?;
    let birthday = u32::from(payment.birthday_height()).max(1);

    let mut scan = CardScan {
        params: params.clone(),
        usk,
        birthday,
        tip,
        ironwood: BTreeMap::new(),
        orchard_value: 0,
        spent_zats: 0,
        last_spent_height: None,
        spent_by: vec![],
        tip_time: None,
        tree: Tree::new(MemoryShardStore::empty(), MAX_CHECKPOINTS),
    };
    if birthday > tip {
        // Minted ahead of the chain: nothing can have arrived yet.
        progress(Progress::Scanned { tip, notes: 0 });
        return Ok(scan);
    }

    // Chain state at the end of `start - 1`: the scan's starting point, normally `birthday - 1`.
    // A server may, for a while after a chain split, answer tree states of the abandoned branch:
    // on 2026-12-12 testnet.zec.rocks did so for 4,726,000..4,727,984 (the pre-NU8 branch) while
    // its compact blocks follow NU8. Such a tree state is not the parent of the next block, so
    // `scan_block` refuses that block (`PrevHashMismatch`); the scan then starts again further
    // back, from a tree state that links. Blocks before the birthday hold no notes of the card.
    let mut tries = STEP_BACK.iter();
    loop {
        let back = tries.next().copied().unwrap_or(0);
        let start = birthday.saturating_sub(back).max(1);
        let ts = client.tree_state(start - 1).await?;
        let mut walk = Walk::new(&mut scan, start, &ts)?;
        // Blocks that arrived after the card's note was found, still to be scanned.
        let mut ahead: VecDeque<CompactBlock> = VecDeque::new();
        let mut ahead_bytes = 0usize;
        let mut arrived = 0u32;
        let streamed = client
            .blocks(start, tip, &mut |block| {
                if ahead.is_empty() && !walk.holds_note() {
                    return walk.scan(block, progress);
                }
                arrived += 1;
                if arrived.is_multiple_of(REPORT_EVERY) {
                    walk.report(progress);
                }
                ahead_bytes += block.encoded_len();
                ahead.push_back(block);
                while ahead_bytes > MAX_AHEAD_BYTES {
                    let Some(oldest) = ahead.pop_front() else { break };
                    ahead_bytes -= oldest.encoded_len();
                    walk.scan(oldest, progress)?;
                }
                Ok(())
            })
            .await;
        if walk.unlinked && start > 1 && tries.len() > 0 {
            continue;
        }
        streamed?;
        if ahead.back().is_some_and(|b| b.height == u64::from(tip)) && walk.holds_note() && !ahead.iter().any(|b| walk.is_spent_by(b)) {
            walk.scan.tip_time = ahead.back().map(|b| b.time);
            progress(Progress::Found { summary: Box::new(walk.scan.summary(DEFAULT_MIN_CONFIRMATIONS)?) });
        }
        for block in ahead {
            walk.scan(block, progress)?;
        }
        let reached = walk.prior.as_ref().map(|m| u32::from(m.block_height())).unwrap_or(0);
        if reached != tip {
            return Err(Error::Scan(format!("server stopped at block {reached}, tip is {tip}")));
        }
        break;
    }
    progress(Progress::Scanned { tip, notes: scan.ironwood.len() });
    Ok(scan)
}

/// Blocks between two `scanning` reports.
const REPORT_EVERY: u32 = 50;

/// Compact blocks kept at once for the early answer ([`Progress::Found`]), by their size on the wire;
/// past it the oldest are scanned while the rest arrive, so the answer comes later but memory stays
/// bounded. Testnet writes about 1.3 MB a day (12 to 25 December 2026).
const MAX_AHEAD_BYTES: usize = if cfg!(test) { 1_000 } else { 64 << 20 };

/// One pass over the card's blocks, in order, into `scan`.
struct Walk<'a> {
    scan: &'a mut CardScan,
    start: u32,
    /// The keys blocks are tried with now, and the ones to use once a note of the card is spent.
    keys: ScanningKeys<u32, Scope>,
    keys_with_change: Option<ScanningKeys<u32, Scope>>,
    spend_ids: SpendIdentifiers<u32>,
    /// Unspent notes in the old Orchard pool: nullifier -> value.
    orchard: BTreeMap<[u8; 32], u64>,
    prior: Option<BlockMetadata>,
    last_report: u32,
    /// The first block does not follow the tree state the pass started from.
    unlinked: bool,
}

impl<'a> Walk<'a> {
    /// Starts at block `start`, from the server's tree state at the end of the block before it.
    fn new(scan: &'a mut CardScan, start: u32, before: &TreeState) -> Result<Self> {
        let chain: ChainState = before
            .to_chain_state()
            .map_err(|e| Error::Server(format!("tree state at {}: {e}", start - 1)))?;
        let ironwood_frontier = chain.final_ironwood_tree().clone();
        let prior = BlockMetadata::from_parts(
            chain.block_height(),
            chain.block_hash(),
            Some(chain.final_sapling_tree().tree_size() as u32),
            Some(chain.final_orchard_tree().tree_size() as u32),
            Some(ironwood_frontier.tree_size() as u32),
        );
        scan.tree = Tree::new(MemoryShardStore::empty(), MAX_CHECKPOINTS);
        scan.tree
            .insert_frontier(
                ironwood_frontier,
                Retention::Checkpoint { id: chain.block_height(), marking: Marking::Reference },
            )
            .map_err(|e| Error::Scan(format!("tree frontier: {e:?}")))?;
        let (keys, with_change) = card_keys(&scan.usk);
        Ok(Walk {
            scan,
            start,
            keys,
            keys_with_change: Some(with_change),
            spend_ids: SpendIdentifiers::empty(),
            orchard: BTreeMap::new(),
            prior: Some(prior),
            last_report: 0,
            unlinked: false,
        })
    }

    /// Whether the card holds an unspent Ironwood note in the blocks scanned so far.
    fn holds_note(&self) -> bool {
        !self.scan.ironwood.is_empty()
    }

    /// Whether the block spends a note found so far. A note is never spent in the block that creates it
    /// (a spend proves against the tree of an earlier block), so the notes of earlier blocks are enough.
    fn is_spent_by(&self, block: &CompactBlock) -> bool {
        if self.scan.ironwood.is_empty() && self.orchard.is_empty() {
            return false;
        }
        let nf = |a: &CompactOrchardAction| <[u8; 32]>::try_from(a.nullifier.as_slice()).ok();
        block.vtx.iter().any(|tx| {
            tx.ironwood_actions.iter().filter_map(nf).any(|n| self.scan.ironwood.contains_key(&n))
                || tx.actions.iter().filter_map(nf).any(|n| self.orchard.contains_key(&n))
        })
    }

    fn report(&self, progress: &mut dyn FnMut(Progress)) {
        progress(Progress::Scanning { height: self.last_report.max(self.start), start: self.start, tip: self.scan.tip });
    }

    /// The next block: the card's notes in it, the card's notes it spends, and its note commitments.
    fn scan(&mut self, block: CompactBlock, progress: &mut dyn FnMut(Progress)) -> Result<()> {
        let height = block.height as u32;
        let tip = self.scan.tip;
        if height == tip {
            self.scan.tip_time = Some(block.time);
        }
        if self.is_spent_by(&block) && let Some(keys) = self.keys_with_change.take() {
            self.keys = keys;
        }
        let scanned = scan_block::<_, u32, _, std::convert::Infallible>(
            &self.scan.params,
            block,
            &self.keys,
            &self.spend_ids,
            self.prior.as_ref(),
        )
        .map_err(|e| {
            if height == self.start && matches!(e, ScanBlockError::Scan(ScanError::PrevHashMismatch { .. })) {
                self.unlinked = true;
            }
            Error::Scan(e.to_string())
        })?;

        for tx in scanned.transactions() {
            let mut spent_here = 0u64;
            for s in tx.ironwood_spends() {
                if let Some(n) = self.scan.ironwood.remove(&s.nf().to_bytes()) {
                    spent_here += n.note.value().inner();
                }
            }
            for s in tx.orchard_spends() {
                if let Some(v) = self.orchard.remove(&s.nf().to_bytes()) {
                    spent_here += v;
                }
            }
            if spent_here > 0 {
                self.scan.spent_zats += spent_here;
                self.scan.last_spent_height = Some(height);
                self.scan.spent_by.push(SpentBy { txid: tx.txid().to_string(), height });
            }
            for o in tx.ironwood_outputs() {
                if let Some(nf) = o.nf() {
                    self.scan.ironwood.insert(
                        nf.to_bytes(),
                        OwnedNote { note: o.note().0, position: o.note_commitment_tree_position(), height },
                    );
                }
            }
            for o in tx.orchard_outputs() {
                if let Some(nf) = o.nf() {
                    self.orchard.insert(nf.to_bytes(), o.note().0.value().inner());
                }
            }
        }
        self.scan.orchard_value = self.orchard.values().sum();
        self.spend_ids.update_with(&scanned);

        let bundle = scanned.ironwood();
        let commitments = bundle.commitments();
        if commitments.is_empty() {
            self.scan
                .tree
                .checkpoint(BlockHeight::from_u32(height))
                .map_err(|e| Error::Scan(format!("checkpoint {height}: {e:?}")))?;
        } else {
            let first = u64::from(bundle.final_tree_size()) - commitments.len() as u64;
            self.scan
                .tree
                .batch_insert(Position::from(first), commitments.iter().cloned())
                .map_err(|e| Error::Scan(format!("tree insert at {height}: {e:?}")))?;
        }
        self.prior = Some(scanned.to_block_metadata());

        if height == tip || height >= self.last_report + REPORT_EVERY {
            self.last_report = height;
            self.report(progress);
        }
        Ok(())
    }
}

/// The Ironwood receiver of a destination address. Only Unified Addresses with an Orchard
/// receiver qualify: after NU6.3 that receiver takes Ironwood outputs, and anything else
/// (transparent, TEX, Sapling-only, Sprout) would make the sweep not fully shielded or not Ironwood.
/// Each refusal says what the address is and what to do instead (BACKLOG D2); the message is shown
/// to the person claiming, so it names wallets, not types.
pub fn ironwood_recipient(params: &Params, address: &str) -> Result<orchard::Address> {
    let a = address.trim();
    let net = params.network_type();
    let ua = ua_prefix(net);
    let via_zodl = "Or put the money in Zodl first (Copy link for Zodl, above), then send it on from there.";
    let refuse = |m: String| Err(Error::Recipient(m));
    match Address::decode(params, a) {
        Some(Address::Unified(u)) => match u.orchard() {
            Some(o) => Ok(*o),
            None => refuse(format!(
                "This unified address has no Orchard receiver, so the money could not arrive privately. \
                 Copy your wallet's shielded address instead (Zodl, Zingo, Zkool and Cake give one that works). {via_zodl}"
            )),
        },
        Some(Address::Transparent(_)) => refuse(format!(
            "This is a transparent address (it starts with t), which would make the money public. \
             Paste your wallet's shielded address ({ua}…). Exchanges and wallets such as Trust, Exodus and Coinbase only \
             give transparent addresses. {via_zodl}"
        )),
        Some(Address::Tex(_)) => refuse(format!(
            "This is a TEX address (tex1…), which exchanges such as Binance use: it only takes public money. {via_zodl}"
        )),
        #[allow(unreachable_patterns)]
        Some(Address::Sapling(_)) => refuse(format!(
            "This is a Sapling address (zs…), an older kind of shielded address this page cannot pay. \
             Use your wallet's unified address ({ua}…). {via_zodl}"
        )),
        None => {
            let other = [NetworkType::Main, NetworkType::Test, NetworkType::Regtest]
                .into_iter()
                .filter(|n| *n != net)
                .find(|n| Address::decode(&Params::new(*n), a).is_some());
            if let Some(o) = other {
                return refuse(format!(
                    "This is a {} address, but this card is on {}. Use an address from a {} wallet ({ua}…).",
                    zcard::network_name(o),
                    zcard::network_name(net),
                    zcard::network_name(net)
                ));
            }
            if a.starts_with("zc") || (a.starts_with("zt") && !a.starts_with("ztestsapling")) {
                return refuse(format!(
                    "This looks like a Sprout address (zc…), a retired kind that can no longer receive. \
                     Use your wallet's unified address ({ua}…). {via_zodl}"
                ));
            }
            refuse(format!("This is not a {} Zcash address. A shielded address starts with {ua}.", zcard::network_name(net)))
        }
    }
}

fn ua_prefix(n: NetworkType) -> &'static str {
    match n {
        NetworkType::Main => "u1",
        NetworkType::Test => "utest1",
        NetworkType::Regtest => "uregtest1",
    }
}

/// Decimal ZEC for a zatoshi amount, trailing zeros dropped (`150000000` → `"1.5"`).
pub fn zats_to_zec(zats: u64) -> String {
    let whole = zats / 100_000_000;
    let frac = zats % 100_000_000;
    if frac == 0 {
        whole.to_string()
    } else {
        let f = format!("{frac:08}");
        format!("{whole}.{}", f.trim_end_matches('0'))
    }
}

impl CardScan {
    pub fn tip(&self) -> u32 {
        self.tip
    }

    pub fn network(&self) -> NetworkType {
        self.params.network_type()
    }

    /// The card's Orchard spending key (it spends Ironwood notes too). Card keys are derived
    /// with an Orchard part (ZIP 32 account 0), so this fails only on a malformed key.
    fn orchard_sk(&self) -> Result<&orchard::keys::SpendingKey> {
        self.usk.orchard().ok_or_else(|| Error::Link("the card key has no Orchard part".into()))
    }

    /// The card's own address (ZIP 32 account 0, external, index 0): the address it is funded at.
    fn own_address(&self) -> Result<orchard::Address> {
        Ok(FullViewingKey::from(self.orchard_sk()?).address_at(0u32, zip32::Scope::External))
    }

    /// [`quote_payment`] from this card alone.
    pub fn quote_payment(&self, outputs: &[PaymentOutput], with_change: bool, min_confirmations: u32) -> Result<PaymentQuote> {
        quote_payment(&[self], outputs, with_change, min_confirmations)
    }

    /// [`build_payment`] from this card alone.
    pub fn build_payment<R: Rng + CryptoRng>(
        &self,
        outputs: &[PaymentOutput],
        change: Option<&str>,
        min_confirmations: u32,
        rng: R,
        progress: &mut dyn FnMut(Progress),
    ) -> Result<Payment> {
        build_payment(&[self], outputs, change, min_confirmations, rng, progress)
    }

    fn anchor_height(&self, min_confirmations: u32) -> Option<u32> {
        anchor_for(self.tip, self.birthday, min_confirmations)
    }

    fn spendable(&self, min_confirmations: u32) -> Vec<&OwnedNote> {
        match self.anchor_height(min_confirmations) {
            Some(a) => self.ironwood.values().filter(|n| n.height <= a).collect(),
            None => vec![],
        }
    }

    /// The fee the sweep of `spends` notes into one Ironwood output pays, computed by
    /// `zcash_primitives`' own ZIP 317 rule on a builder shaped like the real one.
    fn sweep_fee(&self, spends: &[&OwnedNote]) -> Result<Zatoshis> {
        if spends.is_empty() {
            return Ok(Zatoshis::ZERO);
        }
        let target = BlockHeight::from_u32(self.tip + 1);
        let mut b = Builder::new(self.params.clone(), target, build_config(orchard::Anchor::empty_tree()));
        // Fee depends only on the number of actions, not on paths or values: add dummy
        // outputs in place of spends (ZIP 317 counts max(spends, outputs) actions per bundle).
        let fvk = FullViewingKey::from(self.orchard_sk()?);
        let to = fvk.address_at(0u32, zip32::Scope::External);
        for _ in 0..spends.len().max(1) {
            b.add_ironwood_output::<std::convert::Infallible>(None, to, Zatoshis::ZERO, MemoBytes::empty())
                .map_err(|e| Error::Build(format!("fee probe: {e}")))?;
        }
        b.get_fee(&FeeRule::standard()).map_err(|e| Error::Build(format!("fee: {e:?}")))
    }

    pub fn summary(&self, min_confirmations: u32) -> Result<Summary> {
        let spendable = self.spendable(min_confirmations);
        let balance: u64 = self.ironwood.values().map(|n| n.note.value().inner()).sum();
        let spendable_zats: u64 = spendable.iter().map(|n| n.note.value().inner()).sum();
        let fee = self.sweep_fee(&spendable)?.into_u64();
        let sweep = spendable_zats.saturating_sub(fee);
        // The marginal fee depends on the height (ZIP 2009): take it at the sweep's target height.
        let marginal = FeeRule::standard().marginal_fee(&self.params, BlockHeight::from_u32(self.tip + 1)).into_u64();
        let face = sweep.checked_sub(CLAIM_FEE_RESERVE.into_u64()).filter(|f| *f > marginal);
        let newest_pending = self
            .ironwood
            .values()
            .filter(|n| !spendable.iter().any(|s| s.position == n.position))
            .map(|n| n.height)
            .max();
        let blocks_to_wait = newest_pending.map(|h| blocks_until_spendable(self.tip, h, min_confirmations)).unwrap_or(0);
        Ok(Summary {
            network: zcard::network_name(self.network()),
            birthday: self.birthday,
            tip: self.tip,
            balance_zats: balance,
            spendable_zats,
            pending_zats: balance - spendable_zats,
            notes: self.ironwood.len(),
            spendable_notes: spendable.len(),
            unsupported_orchard_zats: self.orchard_value,
            spent_zats: self.spent_zats,
            last_spent_height: self.last_spent_height,
            spent_by: self.spent_by.clone(),
            tip_time: self.tip_time,
            min_confirmations: min_confirmations.max(1),
            blocks_to_wait,
            fee_zats: if sweep > 0 { fee } else { 0 },
            sweep_zats: sweep,
            pass_on_face_zats: face,
        })
    }

    /// Builds and proves the sweep of every spendable Ironwood note to `to` (CPU heavy:
    /// one Halo 2 proof for the whole bundle). Nothing is broadcast.
    pub fn build_sweep<R: Rng + CryptoRng>(
        &self,
        to: &str,
        min_confirmations: u32,
        rng: R,
        progress: &mut dyn FnMut(Progress),
    ) -> Result<Sweep> {
        let recipient = ironwood_recipient(&self.params, to)?;
        let anchor_height = self
            .anchor_height(min_confirmations)
            .ok_or_else(|| Error::Funds("no confirmed funds on this card yet".into()))?;
        let notes = self.spendable(min_confirmations);
        if notes.is_empty() {
            let s = self.summary(min_confirmations)?;
            return Err(Error::Funds(if s.balance_zats > 0 {
                format!("the card's money is not confirmed yet ({} more blocks)", s.blocks_to_wait)
            } else if s.unsupported_orchard_zats > 0 {
                "this card holds only Orchard-pool funds, which this page cannot move".into()
            } else {
                "this card is empty (already claimed, or not funded yet)".into()
            }));
        }
        let anchor_id = BlockHeight::from_u32(anchor_height);
        let root = self
            .tree
            .root_at_checkpoint_id(&anchor_id)
            .map_err(|e| Error::Build(format!("anchor: {e:?}")))?
            .ok_or_else(|| Error::Build(format!("no tree checkpoint at {anchor_height}")))?;
        let anchor = orchard::Anchor::from(root);

        let fee = self.sweep_fee(&notes)?;
        let total: u64 = notes.iter().map(|n| n.note.value().inner()).sum();
        let value = total
            .checked_sub(fee.into_u64())
            .filter(|v| *v > 0)
            .ok_or_else(|| {
                Error::Funds(format!(
                    "the card holds {} ZEC, too little to pay the {} ZEC network fee of a claim",
                    zats_to_zec(total),
                    zats_to_zec(fee.into_u64())
                ))
            })?;

        let target = BlockHeight::from_u32(self.tip + 1);
        let mut b = Builder::new(self.params.clone(), target, build_config(anchor));
        let sk = self.orchard_sk()?;
        let fvk = FullViewingKey::from(sk);
        for n in &notes {
            let path = self
                .tree
                .witness_at_checkpoint_id(n.position, &anchor_id)
                .map_err(|e| Error::Build(format!("witness: {e:?}")))?
                .ok_or_else(|| Error::Build("no witness for a card note".into()))?;
            b.add_ironwood_spend::<std::convert::Infallible>(fvk.clone(), n.note, orchard::tree::MerklePath::from(path))
                .map_err(|e| Error::Build(format!("spend: {e}")))?;
        }
        // ZIP 324: OVK discarded (`None`), so the card key recovers nothing about this output.
        b.add_ironwood_output::<std::convert::Infallible>(
            None,
            recipient,
            Zatoshis::from_u64(value).map_err(|_| Error::Build("value out of range".into()))?,
            MemoBytes::empty(),
        )
        .map_err(|e| Error::Build(format!("output: {e}")))?;
        let check = b.get_fee(&FeeRule::standard()).map_err(|e| Error::Build(format!("fee: {e:?}")))?;
        if check != fee {
            return Err(Error::Build(format!("fee changed between probe ({fee:?}) and build ({check:?})")));
        }
        let expiry_height = u32::from(b.expiry_height());

        progress(Progress::Proving { spends: notes.len() });
        let built = b
            .build(
                &zcash_transparent::builder::TransparentSigningSet::new(),
                &zcash_transparent::builder::NoPqKeys,
                &[],
                &[SpendAuthorizingKey::from(sk)],
                rng,
                &prover::NoSapling,
                &prover::NoSapling,
                &FeeRule::standard(),
            )
            .map_err(|e| Error::Build(e.to_string()))?;
        let tx = built.transaction();
        let mut raw = vec![];
        tx.write(&mut raw).map_err(|e| Error::Build(format!("serialize: {e}")))?;
        let txid = tx.txid().to_string();
        progress(Progress::Proved { txid: txid.clone() });
        Ok(Sweep {
            txid,
            fee_zats: fee.into_u64(),
            value_zats: value,
            spends: notes.len(),
            target_height: self.tip + 1,
            expiry_height,
            raw_hex: hex::encode(raw),
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Partial spend ("payment"): a card's notes to several outputs, the rest as change

/// One output of a payment: a Unified Address with an Orchard receiver (after NU6.3 that receiver
/// takes Ironwood outputs) and the zatoshis it receives. A card as recipient gets its face value
/// plus the 10,000-zat claim reserve here: the engine adds nothing to an output.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaymentOutput {
    pub address: String,
    pub zats: u64,
}

/// What a payment would do, before any proof. All values in zatoshis.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PaymentQuote {
    /// Cards whose notes the payment spends (cards with no spendable note are not counted).
    pub cards: usize,
    /// Spendable notes, all of which the payment spends.
    pub spends: usize,
    pub spendable_zats: u64,
    /// Value still waiting for confirmations (not spent by this payment), and blocks until all of it can be.
    pub pending_zats: u64,
    pub blocks_to_wait: u32,
    /// Sum of the requested outputs.
    pub outputs_zats: u64,
    /// ZIP 317 fee of this exact shape (spends, outputs, the change output when asked for), at `target_height`.
    pub fee_zats: u64,
    /// `outputs_zats + fee_zats`.
    pub needed_zats: u64,
    /// How much more spendable value the payment needs (0 = covered).
    pub short_zats: u64,
    /// `spendable_zats - needed_zats` when covered, else 0: the change output's value, or, with no change
    /// output, the value that would be left over (the build refuses unless it is 0).
    pub change_zats: u64,
    pub with_change: bool,
    /// The build would go ahead: covered, at least one note, and nothing left over without a change output.
    pub ok: bool,
    pub target_height: u32,
}

/// A built (not broadcast) payment.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Payment {
    /// Display (big-endian) hex, as [`Sweep::txid`].
    pub txid: String,
    pub fee_zats: u64,
    /// Notes spent (every spendable note of every card).
    pub spends: usize,
    pub input_zats: u64,
    /// The requested outputs, in the order given (the builder shuffles the actions on chain).
    pub outputs: Vec<PaymentOutput>,
    /// The change output (`input - outputs - fee`), when a change address was given; its value may be 0.
    pub change: Option<PaymentOutput>,
    pub target_height: u32,
    pub expiry_height: u32,
    /// Raw transaction, hex.
    pub raw_hex: String,
}

/// A checked payment request: who pays, what each output gets, and the quote.
struct Plan<'a> {
    first: &'a CardScan,
    /// Every spendable note, with the index (in `cards`) of the card that owns it.
    notes: Vec<(usize, &'a OwnedNote)>,
    anchor_height: Option<u32>,
    outputs: Vec<(orchard::Address, Zatoshis)>,
    quote: PaymentQuote,
}

/// The fee `zcash_primitives` charges (ZIP 317) for one Ironwood bundle of `spends` spends and
/// `outputs` outputs at `target`: a probe builder with max(spends, outputs) zero-valued outputs,
/// the same action count (ZIP 317 counts max(spends, outputs) actions per bundle, padded to 2).
fn ironwood_fee(params: &Params, target: BlockHeight, spends: usize, outputs: usize, probe: orchard::Address) -> Result<Zatoshis> {
    let mut b = Builder::new(params.clone(), target, build_config(orchard::Anchor::empty_tree()));
    for _ in 0..spends.max(outputs).max(1) {
        b.add_ironwood_output::<std::convert::Infallible>(None, probe, Zatoshis::ZERO, MemoBytes::empty())
            .map_err(|e| Error::Build(format!("fee probe: {e}")))?;
    }
    b.get_fee(&FeeRule::standard()).map_err(|e| Error::Build(format!("fee: {e:?}")))
}

/// Same network, same scanned tip, no card twice.
fn check_cards<'a>(cards: &[&'a CardScan]) -> Result<&'a CardScan> {
    let first = *cards.first().ok_or_else(|| Error::Link("no card to pay from".into()))?;
    let mut seen = vec![];
    for c in cards {
        if c.network() != first.network() {
            return Err(Error::Link(format!(
                "the cards are on different networks ({} and {})",
                zcard::network_name(first.network()),
                zcard::network_name(c.network())
            )));
        }
        if c.tip != first.tip {
            return Err(Error::Scan(format!(
                "the cards were scanned up to different blocks ({} and {}); scan them together",
                first.tip, c.tip
            )));
        }
        let a = c.own_address()?;
        if seen.contains(&a) {
            return Err(Error::Link("the same card is listed twice".into()));
        }
        seen.push(a);
    }
    Ok(first)
}

fn plan<'a>(cards: &[&'a CardScan], outputs: &[PaymentOutput], with_change: bool, min_confirmations: u32) -> Result<Plan<'a>> {
    let first = check_cards(cards)?;
    if outputs.is_empty() && !with_change {
        return Err(Error::Recipient("a payment needs at least one output or a change address".into()));
    }
    let mut parsed = Vec::with_capacity(outputs.len());
    let mut outputs_zats = 0u64;
    for (i, o) in outputs.iter().enumerate() {
        let n = i + 1;
        let to = ironwood_recipient(&first.params, &o.address).map_err(|e| match e {
            Error::Recipient(m) => Error::Recipient(format!("output {n}: {m}")),
            other => other,
        })?;
        if o.zats == 0 {
            return Err(Error::Recipient(format!("output {n}: the amount must be more than 0")));
        }
        let z = Zatoshis::from_u64(o.zats).map_err(|_| Error::Recipient(format!("output {n}: more than 21 million ZEC")))?;
        outputs_zats = outputs_zats
            .checked_add(o.zats)
            .filter(|t| Zatoshis::from_u64(*t).is_ok())
            .ok_or_else(|| Error::Recipient("the outputs add up to more than 21 million ZEC".into()))?;
        parsed.push((to, z));
    }

    let tip = first.tip;
    let anchor_height = (tip + 1).checked_sub(min_confirmations.max(1));
    let mut notes = vec![];
    let (mut spendable_zats, mut pending_zats, mut blocks_to_wait, mut paying) = (0u64, 0u64, 0u32, 0usize);
    for (i, c) in cards.iter().enumerate() {
        let spendable = c.spendable(min_confirmations);
        if !spendable.is_empty() {
            paying += 1;
        }
        for n in c.ironwood.values() {
            if spendable.iter().any(|s| s.position == n.position) {
                spendable_zats += n.note.value().inner();
            } else {
                pending_zats += n.note.value().inner();
                blocks_to_wait = blocks_to_wait.max(blocks_until_spendable(tip, n.height, min_confirmations));
            }
        }
        notes.extend(spendable.into_iter().map(|n| (i, n)));
    }

    let target = BlockHeight::from_u32(tip + 1);
    let fee = ironwood_fee(&first.params, target, notes.len(), parsed.len() + usize::from(with_change), first.own_address()?)?
        .into_u64();
    let needed_zats = outputs_zats + fee;
    let short_zats = needed_zats.saturating_sub(spendable_zats);
    let change_zats = spendable_zats.saturating_sub(needed_zats);
    let quote = PaymentQuote {
        cards: paying,
        spends: notes.len(),
        spendable_zats,
        pending_zats,
        blocks_to_wait,
        outputs_zats,
        fee_zats: fee,
        needed_zats,
        short_zats,
        change_zats,
        with_change,
        ok: short_zats == 0 && !notes.is_empty() && (with_change || change_zats == 0),
        target_height: tip + 1,
    };
    Ok(Plan { first, notes, anchor_height, outputs: parsed, quote })
}

/// What [`build_payment`] would do with these cards, outputs and (`with_change`) a change output.
/// Errors only on a request that can never be built (bad address, zero amount, mismatched cards);
/// a shortfall is reported in the quote (`short_zats`), not as an error.
pub fn quote_payment(cards: &[&CardScan], outputs: &[PaymentOutput], with_change: bool, min_confirmations: u32) -> Result<PaymentQuote> {
    Ok(plan(cards, outputs, with_change, min_confirmations)?.quote)
}

/// Builds and proves one fully shielded v6 transaction that spends every spendable Ironwood note
/// of `cards` (one or more cards scanned up to the same tip) to `outputs` in order, plus, when
/// `change` is given, one change output of `input - outputs - fee` (0 allowed) to that address.
/// Fee: ZIP 317 from `zcash_primitives` for this exact shape at the next block. Without `change`
/// the outputs and fee must use the input exactly. Every card's OVK is discarded (ZIP 324), memos
/// are empty, and each card signs its own spends (one spend authorizing key per card). CPU heavy;
/// nothing is broadcast.
pub fn build_payment<R: Rng + CryptoRng>(
    cards: &[&CardScan],
    outputs: &[PaymentOutput],
    change: Option<&str>,
    min_confirmations: u32,
    rng: R,
    progress: &mut dyn FnMut(Progress),
) -> Result<Payment> {
    let p = plan(cards, outputs, change.is_some(), min_confirmations)?;
    let change_to = change
        .map(|a| {
            ironwood_recipient(&p.first.params, a).map_err(|e| match e {
                Error::Recipient(m) => Error::Recipient(format!("change: {m}")),
                other => other,
            })
        })
        .transpose()?;
    let q = &p.quote;
    let zec = |z: u64| format!("{} ZEC", zats_to_zec(z));
    if p.notes.is_empty() {
        return Err(Error::Funds(if q.pending_zats > 0 {
            format!("the money is not confirmed yet ({} more blocks)", q.blocks_to_wait)
        } else if cards.iter().any(|c| c.orchard_value > 0) {
            "the card holds only Orchard-pool funds, which this page cannot move".into()
        } else {
            "nothing to pay from: the card is empty (already spent, or not funded yet)".into()
        }));
    }
    if q.short_zats > 0 {
        let waiting = if q.pending_zats > 0 {
            format!(" ({} more is waiting for confirmations, {} blocks)", zec(q.pending_zats), q.blocks_to_wait)
        } else {
            String::new()
        };
        return Err(Error::Funds(format!(
            "short by {} zats ({}): the payment needs {} ({} to the outputs + {} network fee), and {} is spendable{waiting}",
            q.short_zats,
            zec(q.short_zats),
            zec(q.needed_zats),
            zec(q.outputs_zats),
            zec(q.fee_zats),
            zec(q.spendable_zats)
        )));
    }
    if change_to.is_none() && q.change_zats > 0 {
        return Err(Error::Funds(format!(
            "{} zats ({}) would be left over: give a change address, or add them to an output",
            q.change_zats,
            zec(q.change_zats)
        )));
    }

    // One anchor for the whole bundle. Every card's tree holds the global note commitment tree from
    // its birthday on, so their roots at the anchor must agree; a difference means the scans saw
    // different chains.
    let anchor_height = p.anchor_height.ok_or_else(|| Error::Funds("no confirmed funds yet".into()))?;
    let anchor_id = BlockHeight::from_u32(anchor_height);
    let paying: Vec<(&CardScan, Vec<&OwnedNote>)> = cards
        .iter()
        .enumerate()
        .map(|(i, c)| (*c, p.notes.iter().filter(|(o, _)| *o == i).map(|(_, n)| *n).collect::<Vec<_>>()))
        .filter(|(_, mine)| !mine.is_empty())
        .collect();
    let mut anchor = None;
    for (c, _) in &paying {
        let root = c
            .tree
            .root_at_checkpoint_id(&anchor_id)
            .map_err(|e| Error::Build(format!("anchor: {e:?}")))?
            .ok_or_else(|| Error::Build(format!("no tree checkpoint at {anchor_height}")))?;
        match anchor {
            None => anchor = Some(root),
            Some(r) if r == root => {}
            Some(_) => return Err(Error::Scan(format!("the cards' scans disagree on the chain at block {anchor_height}; scan them again"))),
        }
    }
    let anchor = orchard::Anchor::from(anchor.ok_or_else(|| Error::Build("no anchor".into()))?);

    let target = BlockHeight::from_u32(p.first.tip + 1);
    let mut b = Builder::new(p.first.params.clone(), target, build_config(anchor));
    let mut saks = vec![];
    for (c, mine) in &paying {
        let sk = c.orchard_sk()?;
        let fvk = FullViewingKey::from(sk);
        for n in mine {
            let path = c
                .tree
                .witness_at_checkpoint_id(n.position, &anchor_id)
                .map_err(|e| Error::Build(format!("witness: {e:?}")))?
                .ok_or_else(|| Error::Build("no witness for a card note".into()))?;
            b.add_ironwood_spend::<std::convert::Infallible>(fvk.clone(), n.note, orchard::tree::MerklePath::from(path))
                .map_err(|e| Error::Build(format!("spend: {e}")))?;
        }
        saks.push(SpendAuthorizingKey::from(sk));
    }
    // ZIP 324: OVK discarded (`None`) on every output, so no card key recovers anything about them.
    let change_out = change_to.map(|to| (to, Zatoshis::from_u64(q.change_zats).expect("change <= input")));
    for (to, z) in p.outputs.iter().chain(change_out.iter()) {
        b.add_ironwood_output::<std::convert::Infallible>(None, *to, *z, MemoBytes::empty())
            .map_err(|e| Error::Build(format!("output: {e}")))?;
    }
    let check = b.get_fee(&FeeRule::standard()).map_err(|e| Error::Build(format!("fee: {e:?}")))?;
    if check.into_u64() != q.fee_zats {
        return Err(Error::Build(format!("fee changed between probe ({}) and build ({check:?})", q.fee_zats)));
    }
    let expiry_height = u32::from(b.expiry_height());

    progress(Progress::Proving { spends: p.notes.len() });
    let built = b
        .build(
            &zcash_transparent::builder::TransparentSigningSet::new(),
            &zcash_transparent::builder::NoPqKeys,
            &[],
            &saks,
            rng,
            &prover::NoSapling,
            &prover::NoSapling,
            &FeeRule::standard(),
        )
        .map_err(|e| Error::Build(e.to_string()))?;
    let tx = built.transaction();
    let mut raw = vec![];
    tx.write(&mut raw).map_err(|e| Error::Build(format!("serialize: {e}")))?;
    let txid = tx.txid().to_string();
    progress(Progress::Proved { txid: txid.clone() });
    Ok(Payment {
        txid,
        fee_zats: q.fee_zats,
        spends: p.notes.len(),
        input_zats: q.spendable_zats,
        outputs: outputs.to_vec(),
        change: change.map(|a| PaymentOutput { address: a.trim().to_owned(), zats: q.change_zats }),
        target_height: p.first.tip + 1,
        expiry_height,
        raw_hex: hex::encode(raw),
    })
}

/// Mints a fresh card for a payment's change: new secret, birthday = `tip` (its funding is mined
/// after it), no amount in the link (a kept card's sealed link carries none). The page seals and
/// saves it BEFORE building the payment, so the change never lands in a card nobody holds.
pub fn new_change_card(network: NetworkType, tip: u32) -> Result<zcard::CardInfo> {
    zcard::new_card(network, tip, None, None).map_err(|e| Error::Link(e.to_string()))
}

/// The anchor (tree checkpoint) height a sweep with `min_confirmations` uses at `tip`: the newest
/// block whose notes have that many confirmations, or `None` when no block since `birthday` does.
/// A note mined at height h has tip - h + 1 confirmations; 0 counts as 1.
fn anchor_for(tip: u32, birthday: u32, min_confirmations: u32) -> Option<u32> {
    let h = (tip + 1).checked_sub(min_confirmations.max(1))?;
    (h + 1 >= birthday).then_some(h)
}

/// Blocks until a note mined at `height` has `min_confirmations` at a tip of `tip` (0 = now).
fn blocks_until_spendable(tip: u32, height: u32, min_confirmations: u32) -> u32 {
    (height + min_confirmations.max(1)).saturating_sub(tip + 1)
}

fn build_config(ironwood_anchor: orchard::Anchor) -> BuildConfig {
    BuildConfig::Standard {
        sapling_anchor: None,
        orchard_anchor: None,
        ironwood_anchor: Some(ironwood_anchor),
        orchard_padding: BundlePadding::DEFAULT,
        ironwood_padding: BundlePadding::DEFAULT,
    }
}

/// Broadcasts a built sweep.
pub async fn broadcast<C: LightClient>(
    client: &mut C,
    sweep: &Sweep,
    progress: &mut dyn FnMut(Progress),
) -> Result<()> {
    progress(Progress::Broadcasting);
    let raw = hex::decode(&sweep.raw_hex).map_err(|e| Error::Build(e.to_string()))?;
    client.send(raw).await?;
    progress(Progress::Broadcast { txid: sweep.txid.clone() });
    Ok(())
}

/// Where a transaction stands: mined height (if any), chain tip, confirmations.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TxStatus {
    pub height: Option<u32>,
    pub tip: u32,
    pub confirmations: u32,
}

/// `txid` in display hex (as [`Sweep::txid`]).
pub async fn tx_status<C: LightClient>(client: &mut C, txid: &str) -> Result<TxStatus> {
    let mut bytes = [0u8; 32];
    hex::decode_to_slice(txid.trim(), &mut bytes).map_err(|_| Error::Build("bad txid".into()))?;
    bytes.reverse(); // display order -> internal byte order
    let height = client.tx_height(bytes).await?;
    let tip = client.latest_height().await?;
    let confirmations = height.map_or(0, |h| (tip + 1).saturating_sub(h));
    Ok(TxStatus { height, tip, confirmations })
}

/// Builds the process-wide Orchard/Ironwood proving key the next sweep will use (seconds to
/// tens of seconds in WASM). Optional: `build_sweep` builds it on first use anyway; calling
/// this early (e.g. while the user reads the page) moves the wait out of the claim.
pub fn prepare_prover(network: NetworkType, height: u32) {
    let params = Params::new(network);
    let branch = BranchId::for_height(&params, BlockHeight::from_u32(height));
    if let Some(v) = zcash_primitives::transaction::components::orchard::bundle_version_for_branch(
        branch,
        orchard::ValuePool::Orchard,
    ) {
        let _ = zcash_primitives::transaction::builder::cached_orchard_proving_key(v.circuit_version());
    }
}

/// Mints the card a sweep will "pass on" to: fresh secret, birthday = `tip` (the new card's
/// funding is mined after it), face value = `face_zats`.
pub fn new_pass_on_card(network: NetworkType, tip: u32, face_zats: u64) -> Result<zcard::CardInfo> {
    zcard::new_card(network, tip, Some(&zats_to_zec(face_zats)), None).map_err(|e| Error::Link(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_link() -> String {
        zcard::make_card(&[7u8; 32], NetworkType::Test, 3_500_000, Some("0.5"), None).unwrap().link.unwrap()
    }

    #[test]
    fn zats_formatting() {
        assert_eq!(zats_to_zec(150_000_000), "1.5");
        assert_eq!(zats_to_zec(1), "0.00000001");
        assert_eq!(zats_to_zec(100_000_000), "1");
        assert_eq!(zats_to_zec(0), "0");
        assert_eq!(zats_to_zec(149_990_000), "1.4999");
    }

    #[test]
    fn regtest_params_are_past_nu8() {
        let p = Params::new(NetworkType::Regtest);
        assert_eq!(BranchId::for_height(&p, BlockHeight::from_u32(2)), BranchId::Nu8);
        let p = Params::regtest_through(NetworkUpgrade::Nu7);
        assert_eq!(BranchId::for_height(&p, BlockHeight::from_u32(2)), BranchId::Nu7);
        assert_eq!(p.activation_height(NetworkUpgrade::Nu8), None);
    }

    /// A light-wallet server that answers only `GetLightdInfo`.
    struct InfoOnly(&'static str, &'static str);

    impl LightClient for InfoOnly {
        async fn latest_height(&mut self) -> Result<u32> {
            unimplemented!()
        }
        async fn info(&mut self) -> Result<(String, String)> {
            Ok((self.0.into(), self.1.into()))
        }
        async fn tree_state(&mut self, _: u32) -> Result<TreeState> {
            unimplemented!()
        }
        async fn blocks(&mut self, _: u32, _: u32, _: &mut dyn FnMut(CompactBlock) -> Result<()>) -> Result<()> {
            unimplemented!()
        }
        async fn send(&mut self, _: Vec<u8>) -> Result<()> {
            unimplemented!()
        }
        async fn tx_height(&mut self, _: [u8; 32]) -> Result<Option<u32>> {
            unimplemented!()
        }
    }

    /// Runs `check_server` against a server reporting `(chain, branch)`; returns the params it
    /// settled on. `InfoOnly` never waits, so one poll finishes the future.
    fn check(network: NetworkType, chain: &'static str, branch: &'static str, tip: u32) -> Result<Params> {
        use std::task::{Context, Poll, Waker};
        let mut params = Params::new(network);
        let mut client = InfoOnly(chain, branch);
        let r = {
            let fut = std::pin::pin!(check_server(&mut client, &mut params, tip));
            match fut.poll(&mut Context::from_waker(Waker::noop())) {
                Poll::Ready(r) => r,
                Poll::Pending => unreachable!("InfoOnly never waits"),
            }
        };
        r.map(|()| params)
    }

    use std::future::Future;

    const NU7_BRANCH: &str = "77190ad9";
    const NU8_BRANCH: &str = "42e13092";

    #[test]
    fn branch_check_follows_testnet_nu8() {
        // ZIP 280: NU8 is consensus branch 0x42E13092, active on testnet from 4,726,000.
        assert_eq!(u32::from(BranchId::Nu8), 0x42E1_3092);
        assert_eq!(TEST_NETWORK.activation_height(NetworkUpgrade::Nu8), Some(BlockHeight::from_u32(4_726_000)));
        // The live testnet server on 2026-12-12 (tip 4,735,531): accepted.
        assert!(check(NetworkType::Test, "test", NU8_BRANCH, 4_735_531).is_ok());
        assert!(check(NetworkType::Test, "test", "0x42E13092", 4_735_531).is_ok());
        // The block before activation: the next block is the first NU8 block.
        assert!(check(NetworkType::Test, "test", NU8_BRANCH, 4_725_999).is_ok());
        let e = check(NetworkType::Test, "test", NU7_BRANCH, 4_725_999).unwrap_err();
        assert!(matches!(&e, Error::Chain(m) if m == "server consensus branch 77190ad9 != ours 42e13092 at height 4726000"), "{e}");
        // Two blocks before: still NU7, so an NU8 branch is refused and NU7 accepted.
        assert!(check(NetworkType::Test, "test", NU7_BRANCH, 4_725_998).is_ok());
        assert_eq!(check(NetworkType::Test, "test", NU8_BRANCH, 4_725_998).unwrap_err().kind(), "chain");
        // A server stuck before NU8 (the 11 Dec failure, the other way round) is refused past activation.
        assert_eq!(check(NetworkType::Test, "test", NU7_BRANCH, 4_735_531).unwrap_err().kind(), "chain");
    }

    #[test]
    fn branch_check_still_refuses_a_wrong_network() {
        // A testnet card against a mainnet server, by chain name, whatever its branch.
        let e = check(NetworkType::Test, "main", NU8_BRANCH, 4_735_531).unwrap_err();
        assert!(matches!(&e, Error::Chain(m) if m.contains("the server is on `main`, the card is for `test`")), "{e}");
        // A mainnet card against a testnet server.
        assert_eq!(check(NetworkType::Main, "test", NU7_BRANCH, 3_700_000).unwrap_err().kind(), "chain");
        // An unknown or garbled branch.
        assert_eq!(check(NetworkType::Test, "test", "deadbeef", 4_735_531).unwrap_err().kind(), "chain");
        assert_eq!(check(NetworkType::Test, "test", "nu8", 4_735_531).unwrap_err().kind(), "server");
    }

    #[test]
    fn mainnet_moves_to_nu8_at_its_height() {
        assert_eq!(MAIN_NETWORK.activation_height(NetworkUpgrade::Nu7), Some(BlockHeight::from_u32(3_543_405)));
        // The pinned revision has no mainnet NU8 height; when this fails, the pin has it: drop MAINNET_NU8.
        assert_eq!(MAIN_NETWORK.activation_height(NetworkUpgrade::Nu8), None);
        // Two blocks before activation the next block is still NU7; one block before, it is the first NU8 block.
        assert!(check(NetworkType::Main, "main", NU7_BRANCH, 3_684_998).is_ok());
        assert_eq!(check(NetworkType::Main, "main", NU8_BRANCH, 3_684_998).unwrap_err().kind(), "chain");
        assert!(check(NetworkType::Main, "main", NU8_BRANCH, 3_684_999).is_ok());
        let e = check(NetworkType::Main, "main", NU7_BRANCH, 3_684_999).unwrap_err();
        assert!(matches!(&e, Error::Chain(m) if m == "server consensus branch 77190ad9 != ours 42e13092 at height 3685000"), "{e}");
        assert!(check(NetworkType::Main, "main", NU8_BRANCH, 3_710_000).is_ok());
        assert_eq!(check(NetworkType::Main, "main", NU7_BRANCH, 3_710_000).unwrap_err().kind(), "chain");
        // A transaction built for the next block commits to the NU8 branch.
        assert_eq!(BranchId::for_height(&Params::Main, BlockHeight::from_u32(3_685_000)), BranchId::Nu8);
    }

    #[test]
    fn regtest_follows_the_node_from_nu7() {
        let branch_at = |p: &Params| BranchId::for_height(p, BlockHeight::from_u32(200));
        // Zebra 7.2.0 (NU7, reports `test`) and Zebra 8 with NU8 configured.
        assert_eq!(branch_at(&check(NetworkType::Regtest, "test", NU7_BRANCH, 199).unwrap()), BranchId::Nu7);
        assert_eq!(branch_at(&check(NetworkType::Regtest, "regtest", NU8_BRANCH, 199).unwrap()), BranchId::Nu8);
        // A node on an older upgrade (NU6.3) or an unknown branch is refused.
        let e = check(NetworkType::Regtest, "test", "37a5165b", 199).unwrap_err();
        assert!(matches!(&e, Error::Chain(m) if m == "server consensus branch 37a5165b != ours 42e13092 at height 200"), "{e}");
        assert_eq!(check(NetworkType::Regtest, "test", "deadbeef", 199).unwrap_err().kind(), "chain");
        // A regtest card against a mainnet server.
        assert_eq!(check(NetworkType::Regtest, "main", NU7_BRANCH, 199).unwrap_err().kind(), "chain");
    }

    /// A regtest server whose compact blocks form one chain, and whose tree states for heights in
    /// `stale` carry another branch's hash (testnet.zec.rocks after NU8, 2026-12-12). `notes`: one
    /// Ironwood action per entry, in the block at its height (tree states are all taken before them).
    struct SplitServer {
        tip: u32,
        stale: std::ops::RangeInclusive<u32>,
        tree_states: Vec<u32>,
        notes: Vec<(u32, zcash_client_backend::proto::compact_formats::CompactOrchardAction)>,
    }

    /// A compact Ironwood (version 3) action paying `value` to `to`, encrypted under the Ironwood
    /// note-encryption domain: upstream's own test helper (zcash_client_backend data_api/testing.rs
    /// `compact_ironwood_action`), with fixed instead of random bytes. `rho` is the revealed nullifier,
    /// as the scanner rebuilds it (`IronwoodDomain::for_compact_action`).
    fn ironwood_action(
        to: orchard::Address,
        value: u64,
        nf_byte: u8,
    ) -> (zcash_client_backend::proto::compact_formats::CompactOrchardAction, orchard::Note) {
        let mut nf = [0u8; 32];
        nf[0] = nf_byte; // a small value: a canonical field element
        ironwood_action_spending(to, value, nf)
    }

    /// As [`ironwood_action`], spending the note with nullifier `nf`.
    fn ironwood_action_spending(
        to: orchard::Address,
        value: u64,
        nf: [u8; 32],
    ) -> (zcash_client_backend::proto::compact_formats::CompactOrchardAction, orchard::Note) {
        use orchard::note::{ExtractedNoteCommitment, Nullifier, RandomSeed, Rho};
        use orchard::note_encryption::{COMPACT_NOTE_SIZE, IronwoodDomain, IronwoodNoteEncryption};
        use zcash_note_encryption::Domain;
        let nf_old = Nullifier::from_bytes(&nf).unwrap();
        let rho = Rho::from_bytes(&nf_old.to_bytes()).unwrap();
        let rseed = (1u8..=255).find_map(|b| Option::from(RandomSeed::from_bytes([b; 32], &rho))).unwrap();
        let note = orchard::Note::from_parts(to, orchard::value::NoteValue::from_raw(value), rho, rseed, orchard::NoteVersion::V3)
            .unwrap();
        let enc = IronwoodNoteEncryption::new(None, note, [0u8; 512]);
        let action = zcash_client_backend::proto::compact_formats::CompactOrchardAction {
            nullifier: nf_old.to_bytes().to_vec(),
            cmx: ExtractedNoteCommitment::from(note.commitment()).to_bytes().to_vec(),
            ephemeral_key: IronwoodDomain::epk_bytes(enc.epk()).0.to_vec(),
            ciphertext: enc.encrypt_note_plaintext().0[..COMPACT_NOTE_SIZE].to_vec(),
        };
        (action, note)
    }

    fn block_hash(h: u32, branch: u8) -> [u8; 32] {
        let mut b = [branch; 32];
        b[..4].copy_from_slice(&h.to_le_bytes());
        b
    }

    impl LightClient for SplitServer {
        async fn latest_height(&mut self) -> Result<u32> {
            Ok(self.tip)
        }
        async fn info(&mut self) -> Result<(String, String)> {
            Ok(("regtest".into(), NU8_BRANCH.into()))
        }
        async fn tree_state(&mut self, height: u32) -> Result<TreeState> {
            self.tree_states.push(height);
            let mut hash = block_hash(height, if self.stale.contains(&height) { 2 } else { 1 });
            hash.reverse(); // display order
            Ok(TreeState { network: "regtest".into(), height: height.into(), hash: hex::encode(hash), ..Default::default() })
        }
        async fn blocks(&mut self, start: u32, end: u32, f: &mut dyn FnMut(CompactBlock) -> Result<()>) -> Result<()> {
            use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactTx};
            for h in start..=end {
                let vtx: Vec<CompactTx> = self
                    .notes
                    .iter()
                    .filter(|(at, _)| *at == h)
                    .enumerate()
                    .map(|(i, (_, a))| CompactTx {
                        index: i as u64,
                        txid: block_hash(h, 0x10 + i as u8).to_vec(),
                        ironwood_actions: vec![a.clone()],
                        ..Default::default()
                    })
                    .collect();
                let ironwood_size = self.notes.iter().filter(|(at, _)| *at <= h).count() as u32;
                f(CompactBlock {
                    height: h.into(),
                    hash: block_hash(h, 1).to_vec(),
                    prev_hash: block_hash(h - 1, 1).to_vec(),
                    time: 1_765_000_000 + h,
                    vtx,
                    chain_metadata: Some(ChainMetadata { ironwood_commitment_tree_size: ironwood_size, ..Default::default() }),
                    ..Default::default()
                })?;
            }
            Ok(())
        }
        async fn send(&mut self, _: Vec<u8>) -> Result<()> {
            unimplemented!()
        }
        async fn tx_height(&mut self, _: [u8; 32]) -> Result<Option<u32>> {
            unimplemented!()
        }
    }

    fn scan_split(birthday: u32, stale: std::ops::RangeInclusive<u32>) -> (Result<CardScan>, Vec<u32>) {
        scan_split_with(birthday, stale, |_| vec![])
    }

    /// As [`scan_split`], with the notes `notes(card's address)` returns in the server's blocks.
    fn scan_split_with(
        birthday: u32,
        stale: std::ops::RangeInclusive<u32>,
        notes: impl FnOnce(orchard::Address) -> Vec<(u32, zcash_client_backend::proto::compact_formats::CompactOrchardAction)>,
    ) -> (Result<CardScan>, Vec<u32>) {
        let (r, asked, _) = scan_split_events(birthday, stale, notes);
        (r, asked)
    }

    /// As [`scan_split_with`], with the progress events.
    fn scan_split_events(
        birthday: u32,
        stale: std::ops::RangeInclusive<u32>,
        notes: impl FnOnce(orchard::Address) -> Vec<(u32, zcash_client_backend::proto::compact_formats::CompactOrchardAction)>,
    ) -> (Result<CardScan>, Vec<u32>, Vec<Progress>) {
        use std::task::{Context, Poll, Waker};
        let link = zcard::make_card(&[7u8; 32], NetworkType::Regtest, birthday, Some("0.5"), None).unwrap().link.unwrap();
        let (_, _, usk) = card_from_link(&link).unwrap();
        let to = FullViewingKey::from(usk.orchard().unwrap()).address_at(0u32, zip32::Scope::External);
        let mut server = SplitServer { tip: birthday + 20, stale, tree_states: vec![], notes: notes(to) };
        let mut events = vec![];
        let mut keep = |p| events.push(p);
        let r = {
            let fut = std::pin::pin!(scan(&mut server, &link, &mut keep));
            match fut.poll(&mut Context::from_waker(Waker::noop())) {
                Poll::Ready(r) => r,
                Poll::Pending => unreachable!("SplitServer never waits"),
            }
        };
        (r, server.tree_states, events)
    }

    #[test]
    fn scan_starts_further_back_when_the_tree_state_is_from_another_branch() {
        // Normal server: one tree state, at birthday - 1.
        let (r, asked) = scan_split(10_000, 1..=0);
        assert_eq!(r.unwrap().summary(10).unwrap().tip, 10_020);
        assert_eq!(asked, vec![9_999]);
        // Tree states 9,800..=9,999 from the abandoned branch: the scan restarts 500 blocks back.
        let (r, asked) = scan_split(10_000, 9_800..=9_999);
        assert_eq!(r.unwrap().summary(10).unwrap().balance_zats, 0);
        assert_eq!(asked, vec![9_999, 9_499]);
        // 2,000 stale tree states (as on testnet): 500 back is not enough, 5,000 is.
        let (r, asked) = scan_split(10_000, 8_000..=9_999);
        assert!(r.is_ok());
        assert_eq!(asked, vec![9_999, 9_499, 4_999]);
        // Near genesis the restart is clamped to height 1 (tree state at 0).
        let (r, asked) = scan_split(300, 100..=299);
        assert!(r.is_ok());
        assert_eq!(asked, vec![299, 0]);
        // Never links: the scan error is reported after the last step back.
        let (r, asked) = scan_split(100_000, 0..=99_999);
        assert!(matches!(&r, Err(Error::Scan(m)) if m.contains("parent hash")), "{:?}", r.err());
        assert_eq!(asked, vec![99_999, 99_499, 94_999, 49_999]);
    }

    #[test]
    fn a_restarted_scan_finds_the_card_note_and_can_witness_it() {
        // One 0.5 ZEC Ironwood note to the card at birthday + 2, normal server and one whose tree
        // states before the birthday belong to another branch (the scan restarts 500 blocks back).
        let value = 50_000_000u64;
        for (stale, want_asked) in [(1..=0, vec![9_999]), (9_800..=9_999, vec![9_999, 9_499])] {
            let mut note = None;
            let (r, asked) = scan_split_with(10_000, stale, |to| {
                let (action, n) = ironwood_action(to, value, 42);
                note = Some(n);
                vec![(10_002, action)]
            });
            assert_eq!(asked, want_asked);
            let scan = r.unwrap();
            let s = scan.summary(10).unwrap();
            // Tip 10,020, anchor 10,011: the note at 10,002 has 19 confirmations.
            assert_eq!((s.tip, s.balance_zats, s.spendable_zats, s.notes, s.spendable_notes), (10_020, value, value, 1, 1));
            assert_eq!((s.spent_zats, s.blocks_to_wait, s.unsupported_orchard_zats), (0, 0, 0));
            assert!(s.fee_zats > 0 && s.sweep_zats == value - s.fee_zats, "{s:?}");
            // The note is the one the server's block carried, at tree position 0 (the tree starts empty).
            let owned = scan.ironwood.values().next().unwrap();
            let note = note.unwrap();
            assert_eq!((owned.height, u64::from(owned.position)), (10_002, 0));
            let cmx = orchard::note::ExtractedNoteCommitment::from(note.commitment());
            assert_eq!(orchard::note::ExtractedNoteCommitment::from(owned.note.commitment()).to_bytes(), cmx.to_bytes());
            // The sweep's witness: a path at the anchor checkpoint that leads from the note to that checkpoint's root.
            let anchor_id = BlockHeight::from_u32(scan.anchor_height(10).unwrap());
            assert_eq!(u32::from(anchor_id), 10_011);
            let path = scan.tree.witness_at_checkpoint_id(owned.position, &anchor_id).unwrap().expect("a witness for the card note");
            let root = scan.tree.root_at_checkpoint_id(&anchor_id).unwrap().expect("a root at the anchor");
            assert_eq!(orchard::tree::MerklePath::from(path).root(cmx), orchard::Anchor::from(root));
            // And the sweep itself, after the restart: built and proved from that witness (one spend, everything but
            // the fee). Proved once only: a Halo 2 proof in this unoptimised test build takes about a minute.
            if want_asked.len() == 1 {
                continue;
            }
            let to = zcard::make_card(&[9u8; 32], NetworkType::Regtest, 10_000, None, None).unwrap().address;
            let sweep = scan.build_sweep(&to, 10, rand::rand_core::UnwrapErr(rand::rngs::SysRng), &mut |_| ()).unwrap();
            assert_eq!((sweep.spends, sweep.value_zats, sweep.fee_zats, sweep.target_height), (1, s.sweep_zats, s.fee_zats, 10_021));
        }
    }

    #[test]
    fn change_is_found_from_the_block_that_spends_the_card() {
        // The card gets 0.5 ZEC; a wallet holding its seed spends that note and leaves 0.2 ZEC of change
        // at the internal address, in the same block; later that change is spent too.
        let link = zcard::make_card(&[7u8; 32], NetworkType::Regtest, 10_000, Some("0.5"), None).unwrap().link.unwrap();
        let (_, _, usk) = card_from_link(&link).unwrap();
        let fvk = FullViewingKey::from(usk.orchard().unwrap());
        let nf = |n: &orchard::Note| n.nullifier(&fvk).to_bytes();
        let internal = fvk.address_at(0u32, zip32::Scope::Internal);
        for spent_again in [false, true] {
            let (r, _) = scan_split_with(10_000, 1..=0, |to| {
                let (received, note) = ironwood_action(to, 50_000_000, 42);
                let (change, change_note) = ironwood_action_spending(internal, 20_000_000, nf(&note));
                let mut blocks = vec![(10_002, received), (10_005, change)];
                if spent_again {
                    // Paid to someone else: not the card's.
                    let other = FullViewingKey::from(&orchard::keys::SpendingKey::from_bytes([9; 32]).unwrap());
                    let to = other.address_at(0u32, zip32::Scope::External);
                    blocks.push((10_008, ironwood_action_spending(to, 19_000_000, nf(&change_note)).0));
                }
                blocks
            });
            let s = r.unwrap().summary(10).unwrap();
            let want = if spent_again { (0, 70_000_000, Some(10_008), 2) } else { (20_000_000, 50_000_000, Some(10_005), 1) };
            assert_eq!((s.balance_zats, s.spent_zats, s.last_spent_height, s.spent_by.len()), want);
        }
    }

    #[test]
    fn the_amount_is_told_early_and_the_scan_has_the_last_word() {
        let early = |events: &[Progress]| {
            let found: Vec<_> = events.iter().enumerate().filter_map(|(i, p)| match p {
                Progress::Found { summary } => Some((i, (**summary).clone())),
                _ => None,
            }).collect();
            assert!(found.len() <= 1);
            found.into_iter().next()
        };
        let (_, _, usk) = card_from_link(&zcard::make_card(&[7u8; 32], NetworkType::Regtest, 10_000, Some("0.5"), None).unwrap().link.unwrap()).unwrap();
        let fvk = FullViewingKey::from(usk.orchard().unwrap());

        // One payment: the early answer is the final one, and comes before the rest of the scan.
        let (r, _, events) = scan_split_events(10_000, 1..=0, |to| vec![(10_002, ironwood_action(to, 50_000_000, 42).0)]);
        let (at, s) = early(&events).expect("an early answer");
        assert_eq!(s, r.unwrap().summary(10).unwrap());
        assert_eq!((s.balance_zats, s.spendable_zats, s.tip_time.is_some()), (50_000_000, 50_000_000, true));
        assert!(events[at..].iter().any(|p| matches!(p, Progress::Scanning { height: 10_020, .. })));

        // A second payment later on: the early answer may miss it, the final one has it.
        let (r, _, events) = scan_split_events(10_000, 1..=0, |to| {
            vec![(10_002, ironwood_action(to, 50_000_000, 42).0), (10_009, ironwood_action(to, 1_000_000, 43).0)]
        });
        assert!([50_000_000, 51_000_000].contains(&early(&events).expect("an early answer").1.balance_zats));
        assert_eq!(r.unwrap().summary(10).unwrap().balance_zats, 51_000_000);

        // Spent at the very end, or never paid: no early answer.
        let (r, _, events) = scan_split_events(10_000, 1..=0, |to| {
            let (received, note) = ironwood_action(to, 50_000_000, 42);
            let other = FullViewingKey::from(&orchard::keys::SpendingKey::from_bytes([9; 32]).unwrap());
            let away = other.address_at(0u32, zip32::Scope::External);
            vec![(10_002, received), (10_020, ironwood_action_spending(away, 49_000_000, note.nullifier(&fvk).to_bytes()).0)]
        });
        assert!(early(&events).is_none());
        let s = r.unwrap().summary(10).unwrap();
        assert_eq!((s.balance_zats, s.spent_zats, s.last_spent_height), (0, 50_000_000, Some(10_020)));
        let (_, _, events) = scan_split_events(10_000, 1..=0, |_| vec![]);
        assert!(early(&events).is_none());
    }

    #[test]
    fn fees_follow_zip_2009_at_the_target_height() {
        // ZIP 2009: 1,000 zats per action from testnet 4,465,026 / mainnet 3,590,000; 5,000 before.
        let rule = FeeRule::standard();
        let t = Params::new(NetworkType::Test);
        assert_eq!(rule.marginal_fee(&t, BlockHeight::from_u32(4_735_532)).into_u64(), 1_000);
        assert_eq!(rule.marginal_fee(&t, BlockHeight::from_u32(4_465_025)).into_u64(), 5_000);
        let m = Params::new(NetworkType::Main);
        assert_eq!(rule.marginal_fee(&m, BlockHeight::from_u32(3_589_999)).into_u64(), 5_000);
        assert_eq!(rule.marginal_fee(&m, BlockHeight::from_u32(3_590_000)).into_u64(), 1_000);
    }

    #[test]
    fn recipient_must_be_a_ua_with_orchard() {
        // The card's own address (Orchard-only UA) qualifies.
        let card = zcard::parse_link(&test_link()).unwrap();
        let p = Params::new(NetworkType::Test);
        assert!(ironwood_recipient(&p, &card.address).is_ok());
        // Wrong network.
        let pm = Params::new(NetworkType::Main);
        assert_eq!(ironwood_recipient(&pm, &card.address).unwrap_err().kind(), "recipient");
        // Not an address.
        assert!(ironwood_recipient(&p, "hello").is_err());
    }

    #[test]
    fn address_refusals_name_the_kind_and_the_way_out() {
        use zcash_keys::address::UnifiedAddress;
        use zcash_transparent::address::TransparentAddress;
        let (_payment, p, usk) = card_from_link(&test_link()).unwrap();
        let orch = FullViewingKey::from(usk.orchard().unwrap()).address_at(0u32, zip32::Scope::External);
        let sap = usk.sapling().unwrap().to_diversifiable_full_viewing_key().default_address().1;
        let ua = |o: Option<orchard::Address>, s: Option<sapling::PaymentAddress>, t: Option<TransparentAddress>| {
            Address::Unified(Box::new(UnifiedAddress::from_receivers(o, s, t, None, None).unwrap()))
        };
        let msg = |params: &Params, a: &str| match ironwood_recipient(params, a) {
            Err(Error::Recipient(m)) => m,
            other => panic!("expected a recipient refusal for {a}, got {:?}", other.map(|_| ())),
        };
        // Accepted: any UA with an Orchard receiver, with or without other receivers.
        assert_eq!(ironwood_recipient(&p, &ua(Some(orch), None, None).encode(&p)).unwrap(), orch);
        assert_eq!(ironwood_recipient(&p, &ua(Some(orch), Some(sap), Some(TransparentAddress::PublicKeyHash([7; 20]))).encode(&p)).unwrap(), orch);
        // Refused, each with its reason.
        let m = msg(&p, &ua(None, Some(sap), None).encode(&p));
        assert!(m.contains("no Orchard receiver") && m.contains("Zodl first"), "{m}");
        let m = msg(&p, &Address::Transparent(TransparentAddress::PublicKeyHash([7; 20])).encode(&p));
        assert!(m.contains("transparent address") && m.contains("utest1") && m.contains("Zodl first"), "{m}");
        let m = msg(&p, &Address::Transparent(TransparentAddress::ScriptHash([7; 20])).encode(&p));
        assert!(m.contains("transparent address"), "{m}");
        let m = msg(&p, &Address::Tex([7; 20]).encode(&p));
        assert!(m.contains("TEX address") && m.contains("Binance"), "{m}");
        let m = msg(&p, &Address::Sapling(Box::new(sap)).encode(&p));
        assert!(m.contains("Sapling address"), "{m}");
        let main = Params::new(NetworkType::Main);
        let m = msg(&p, &ua(Some(orch), None, None).encode(&main));
        assert!(m.contains("mainnet address, but this card is on testnet"), "{m}");
        let m = msg(&main, &ua(Some(orch), None, None).encode(&p));
        assert!(m.contains("testnet address, but this card is on mainnet") && m.contains("(u1…)"), "{m}");
        let m = msg(&main, "zcU1Cd6zYyZCd2VJF8yKgmzjxdiiU1rgTTjEwoN1CGUWCziPkUTXUjXmX7TMqdMNsTfuiGN1jQoVN4kGxUR4sAPN4XZ7pxb");
        assert!(m.contains("Sprout"), "{m}");
        let m = msg(&p, "hello");
        assert!(m.contains("This is not a testnet Zcash address") && m.contains("utest1"), "{m}");
        // Surrounding spaces from a paste are fine.
        assert!(ironwood_recipient(&p, &format!("  {}\n", ua(Some(orch), None, None).encode(&p))).is_ok());
    }

    #[test]
    fn link_parses_to_card_key() {
        let (payment, params, usk) = card_from_link(&test_link()).unwrap();
        assert_eq!(payment.network(), NetworkType::Test);
        let ua = payment.funding_address(&params).unwrap();
        let fvk = FullViewingKey::from(usk.orchard().unwrap());
        let want = ironwood_recipient(&params, &ua).unwrap();
        assert_eq!(fvk.address_at(0u32, zip32::Scope::External), want);
        assert!(card_from_link("https://gift.zodl.com/#v=1&key=nope&height=1").is_err());
    }

    #[test]
    fn confirmations_arithmetic() {
        // Notes at tip-2 and tip-12, 10 confirmations wanted: the older one is spendable, the newer waits 7 blocks.
        let tip = 1_000;
        let a = anchor_for(tip, 900, 10).unwrap();
        assert_eq!(a, tip - 9);
        assert!(tip - 12 <= a && tip - 2 > a);
        assert_eq!(blocks_until_spendable(tip, tip - 2, 10), 7);
        assert_eq!(blocks_until_spendable(tip, tip - 12, 10), 0);
        // The boundary: a note at the anchor has exactly 10 confirmations, one block later needs one more block.
        assert_eq!(blocks_until_spendable(tip, a, 10), 0);
        assert_eq!(blocks_until_spendable(tip, a + 1, 10), 1);
        // A note in the tip block itself waits 9 more blocks.
        assert_eq!(blocks_until_spendable(tip, tip, 10), 9);
        // 0 confirmations count as 1: the tip block is the anchor.
        assert_eq!(anchor_for(tip, 900, 0), Some(tip));
        assert_eq!(blocks_until_spendable(tip, tip, 0), 0);
        // Fewer than 10 blocks since the birthday: no anchor yet, so nothing is spendable.
        assert_eq!(anchor_for(tip, tip - 5, 10), None);
        assert_eq!(anchor_for(tip, tip - 8, 10), Some(tip - 9));
        assert_eq!(anchor_for(5, 1, 10), None);
    }

    #[test]
    fn new_card_for_pass_on() {
        let c = new_pass_on_card(NetworkType::Regtest, 120, 149_990_000).unwrap();
        assert_eq!(c.height, 120);
        assert_eq!(c.amount.as_deref(), Some("1.4999"));
        assert!(c.link.unwrap().starts_with("https://gift.zodl.com/#v=1&key=zgiftregtest1"));
    }

    // ---- partial spend (payments) ----

    type Action = zcash_client_backend::proto::compact_formats::CompactOrchardAction;

    /// A regtest card of `secret` born at `birthday`, scanned against a server with tip `tip` whose
    /// blocks carry `notes` (the same chain for every card scanned with the same notes).
    fn scan_card_with(secret: u8, birthday: u32, tip: u32, notes: &[(u32, Action)]) -> CardScan {
        use std::task::{Context, Poll, Waker};
        let link = zcard::make_card(&[secret; 32], NetworkType::Regtest, birthday, None, None).unwrap().link.unwrap();
        let mut server = SplitServer { tip, stale: 1..=0, tree_states: vec![], notes: notes.to_vec() };
        let mut no_progress = |_| ();
        let fut = std::pin::pin!(scan(&mut server, &link, &mut no_progress));
        match fut.poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(r) => r.unwrap(),
            Poll::Pending => unreachable!("SplitServer never waits"),
        }
    }

    fn card_address(secret: u8) -> String {
        zcard::make_card(&[secret; 32], NetworkType::Regtest, 10_000, None, None).unwrap().address
    }

    fn card_orchard(secret: u8) -> orchard::Address {
        ironwood_recipient(&Params::new(NetworkType::Regtest), &card_address(secret)).unwrap()
    }

    fn out(secret: u8, zats: u64) -> PaymentOutput {
        PaymentOutput { address: card_address(secret), zats }
    }

    /// Card 7 with one 0.5 ZEC note at 10,002 (19 confirmations at tip 10,020).
    fn half_zec_card() -> CardScan {
        let (a, _) = ironwood_action(card_orchard(7), 50_000_000, 42);
        scan_card_with(7, 10_000, 10_020, &[(10_002, a)])
    }

    #[test]
    fn payment_fee_is_zip_317_for_the_exact_shape() {
        let card = half_zec_card();
        let marginal = FeeRule::standard().marginal_fee(&card.params, BlockHeight::from_u32(10_021)).into_u64();
        // ZIP 317: marginal fee x max(2 grace actions, max(spends, outputs)) for one Ironwood bundle.
        let want = |spends: u64, outputs: u64| marginal * 2u64.max(spends.max(outputs));
        // Recipient card + change: 1 spend, 2 outputs -> 2 actions.
        let q = card.quote_payment(&[out(9, 20_010_000)], true, 10).unwrap();
        assert_eq!((q.spends, q.cards, q.spendable_zats, q.fee_zats), (1, 1, 50_000_000, want(1, 2)));
        assert_eq!(q.change_zats, 50_000_000 - 20_010_000 - want(1, 2));
        assert_eq!((q.needed_zats, q.short_zats, q.ok, q.target_height), (20_010_000 + want(1, 2), 0, true, 10_021));
        // Recipient card + service fee + change: 3 outputs -> 3 actions; 4 outputs -> 4.
        assert_eq!(card.quote_payment(&[out(9, 1_000_000), out(10, 2_000)], true, 10).unwrap().fee_zats, want(1, 3));
        assert_eq!(card.quote_payment(&[out(9, 1), out(10, 1), out(11, 1)], true, 10).unwrap().fee_zats, want(1, 4));
        // Only a change output (merging cards): 1 output, padded to 2 actions.
        let q = card.quote_payment(&[], true, 10).unwrap();
        assert_eq!((q.fee_zats, q.change_zats, q.ok), (want(1, 1), 50_000_000 - want(1, 1), true));
        // No change output: exact use of the input is ok, anything left over is not.
        let exact = 50_000_000 - want(1, 1);
        let q = card.quote_payment(&[out(9, exact)], false, 10).unwrap();
        assert_eq!((q.change_zats, q.short_zats, q.ok, q.with_change), (0, 0, true, false));
        let q = card.quote_payment(&[out(9, exact - 1)], false, 10).unwrap();
        assert_eq!((q.change_zats, q.ok), (1, false));
        // Under ZIP 2009 the marginal fee here is 1,000 zats (regtest is past NU7): 2,000 for the common shape.
        assert_eq!(want(1, 2), 2_000);
    }

    #[test]
    fn payment_refusals_say_why_and_by_how_much() {
        let card = half_zec_card();
        let rng = || rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let build = |outs: &[PaymentOutput], change: Option<&str>, conf: u32| {
            card.build_payment(outs, change, conf, rng(), &mut |_| panic!("refusals never reach the prover"))
        };
        let change = card_address(8);
        // Short: 0.5 ZEC spendable, 0.5 ZEC asked + 2,000 fee.
        let q = card.quote_payment(&[out(9, 50_000_000)], true, 10).unwrap();
        assert_eq!((q.short_zats, q.change_zats, q.ok), (2_000, 0, false));
        let e = build(&[out(9, 50_000_000)], Some(&change), 10).unwrap_err();
        assert_eq!(
            e.to_string(),
            "funds: short by 2000 zats (0.00002 ZEC): the payment needs 0.50002 ZEC (0.5 ZEC to the outputs + 0.00002 ZEC network fee), and 0.5 ZEC is spendable"
        );
        // Left over with no change address.
        let e = build(&[out(9, 40_000_000)], None, 10).unwrap_err();
        assert_eq!(e.to_string(), "funds: 9998000 zats (0.09998 ZEC) would be left over: give a change address, or add them to an output");
        // Bad requests, before anything is counted.
        let e = build(&[out(9, 1_000), PaymentOutput { address: "tmBsTi2xWTjUdEXnuTceL7fecEQKeWaPDJd".into(), zats: 5 }], Some(&change), 10)
            .unwrap_err();
        assert!(matches!(&e, Error::Recipient(m) if m.starts_with("output 2: This is a transparent address")), "{e}");
        let e = build(&[out(9, 0)], Some(&change), 10).unwrap_err();
        assert_eq!(e.to_string(), "recipient: output 1: the amount must be more than 0");
        let e = build(&[out(9, 21_000_000 * 100_000_000 + 1)], Some(&change), 10).unwrap_err();
        assert_eq!(e.to_string(), "recipient: output 1: more than 21 million ZEC");
        let e = build(&[out(9, 21_000_000 * 100_000_000), out(10, 1)], Some(&change), 10).unwrap_err();
        assert_eq!(e.to_string(), "recipient: the outputs add up to more than 21 million ZEC");
        let e = build(&[out(9, 1_000)], Some("hello"), 10).unwrap_err();
        assert!(matches!(&e, Error::Recipient(m) if m.starts_with("change: This is not a regtest Zcash address")), "{e}");
        assert_eq!(build(&[], None, 10).unwrap_err().to_string(), "recipient: a payment needs at least one output or a change address");
        // Not confirmed yet: 19 confirmations, 25 wanted -> 6 more blocks.
        let e = build(&[out(9, 1_000)], Some(&change), 25).unwrap_err();
        assert_eq!(e.to_string(), "funds: the money is not confirmed yet (6 more blocks)");
        // Short, with more money on the way: a second note at 10,015 waits 4 more blocks for 10 confirmations.
        let (a, _) = ironwood_action(card_orchard(7), 50_000_000, 42);
        let (b, _) = ironwood_action(card_orchard(7), 30_000_000, 43);
        let two = scan_card_with(7, 10_000, 10_020, &[(10_002, a), (10_015, b)]);
        let q = two.quote_payment(&[out(9, 60_000_000)], true, 10).unwrap();
        assert_eq!((q.spends, q.spendable_zats, q.pending_zats, q.blocks_to_wait, q.short_zats), (1, 50_000_000, 30_000_000, 4, 10_002_000));
        let e = two.build_payment(&[out(9, 60_000_000)], Some(&change), 10, rng(), &mut |_| ()).unwrap_err();
        assert!(
            e.to_string().starts_with("funds: short by 10002000 zats (0.10002 ZEC)")
                && e.to_string().ends_with("and 0.5 ZEC is spendable (0.3 ZEC more is waiting for confirmations, 4 blocks)"),
            "{e}"
        );
        // An empty card.
        let empty = scan_card_with(7, 10_000, 10_020, &[]);
        let e = empty.build_payment(&[out(9, 1_000)], Some(&change), 10, rng(), &mut |_| ()).unwrap_err();
        assert_eq!(e.to_string(), "funds: nothing to pay from: the card is empty (already spent, or not funded yet)");
    }

    #[test]
    fn cards_paying_together_must_be_distinct_and_scanned_to_one_tip() {
        let a = half_zec_card();
        let again = half_zec_card();
        let e = quote_payment(&[&a, &again], &[out(9, 1_000)], true, 10).unwrap_err();
        assert_eq!(e.to_string(), "link: the same card is listed twice");
        let later = scan_card_with(8, 10_000, 10_021, &[]);
        let e = quote_payment(&[&a, &later], &[out(9, 1_000)], true, 10).unwrap_err();
        assert_eq!(e.to_string(), "scan: the cards were scanned up to different blocks (10020 and 10021); scan them together");
        assert_eq!(quote_payment(&[], &[out(9, 1_000)], true, 10).unwrap_err().to_string(), "link: no card to pay from");
    }

    #[test]
    fn two_cards_pay_one_output_and_change_in_one_transaction() {
        // Cards 7 (0.5 ZEC) and 8 (0.25 ZEC + a note still waiting) on one chain; card 12 holds nothing
        // spendable and is left out. Pay 0.6 ZEC to card 9, change to card 10.
        let (a, _) = ironwood_action(card_orchard(7), 50_000_000, 42);
        let (b, _) = ironwood_action(card_orchard(8), 25_000_000, 43);
        let (c, _) = ironwood_action(card_orchard(8), 1_000_000, 44);
        let notes = [(10_002, a), (10_005, b), (10_019, c)];
        let (c7, c8, c12) = (scan_card_with(7, 10_000, 10_020, &notes), scan_card_with(8, 10_000, 10_020, &notes), scan_card_with(12, 10_000, 10_020, &notes));
        let q = quote_payment(&[&c7, &c8, &c12], &[out(9, 60_000_000)], true, 10).unwrap();
        assert_eq!((q.cards, q.spends, q.spendable_zats, q.pending_zats, q.blocks_to_wait), (2, 2, 75_000_000, 1_000_000, 8));
        assert_eq!((q.fee_zats, q.change_zats, q.ok), (2_000, 75_000_000 - 60_000_000 - 2_000, true));
        let mut stages = vec![];
        let p = build_payment(
            &[&c7, &c8, &c12],
            &[out(9, 60_000_000)],
            Some(&card_address(10)),
            10,
            rand::rand_core::UnwrapErr(rand::rngs::SysRng),
            &mut |s| stages.push(s),
        )
        .unwrap();
        assert!(matches!(stages.as_slice(), [Progress::Proving { spends: 2 }, Progress::Proved { .. }]), "{stages:?}");
        assert_eq!((p.spends, p.fee_zats, p.input_zats, p.target_height), (2, 2_000, 75_000_000, 10_021));
        assert_eq!(p.outputs, vec![out(9, 60_000_000)]);
        assert_eq!(p.change, Some(out(10, 14_998_000)));
        // The transaction: v6, the node's branch, Ironwood only, 2 actions (2 spends, 2 outputs), value balance = the fee.
        // Signed by both cards' keys (the builder fails on an action whose key it was not given).
        let raw = hex::decode(&p.raw_hex).unwrap();
        let tx = zcash_primitives::transaction::Transaction::read(&raw[..], BranchId::Nu8).unwrap();
        assert_eq!(tx.txid().to_string(), p.txid);
        assert_eq!(tx.version(), zcash_primitives::transaction::TxVersion::V6);
        assert!(tx.sapling_bundle().is_none() && tx.orchard_bundle().is_none() && tx.transparent_bundle().is_none());
        let iw = tx.ironwood_bundle().expect("an Ironwood bundle");
        assert_eq!((iw.actions().len(), i64::from(*iw.value_balance())), (2, 2_000));
        // Each output decrypts to its recipient with the value asked (card 9's and card 10's incoming viewing keys).
        for (secret, want) in [(9u8, 60_000_000u64), (10, 14_998_000)] {
            let (_, _, usk) = card_from_link(&zcard::make_card(&[secret; 32], NetworkType::Regtest, 1, None, None).unwrap().link.unwrap()).unwrap();
            let ivk = FullViewingKey::from(usk.orchard().unwrap()).to_ivk(zip32::Scope::External);
            let got: Vec<u64> = iw
                .decrypt_outputs_with_keys(&[ivk])
                .into_iter()
                .map(|(_, _, note, _, _)| note.value().inner())
                .collect();
            assert_eq!(got, vec![want], "card {secret}");
        }
        // The cards' own keys recover no output (OVK discarded).
        for c in [&c7, &c8] {
            let ovk = FullViewingKey::from(c.orchard_sk().unwrap()).to_ovk(zip32::Scope::External);
            assert!(iw.recover_outputs_with_ovks(&[ovk]).is_empty());
        }
    }

    #[test]
    fn change_card_is_fresh_and_born_at_the_tip() {
        let a = new_change_card(NetworkType::Regtest, 10_020).unwrap();
        let b = new_change_card(NetworkType::Regtest, 10_020).unwrap();
        assert_eq!((a.height, a.amount.as_deref()), (10_020, None));
        assert_ne!(a.address, b.address);
        assert!(a.link.unwrap().starts_with("https://gift.zodl.com/#v=1&key=zgiftregtest1"));
        assert!(ironwood_recipient(&Params::new(NetworkType::Regtest), &a.address).is_ok());
    }
}
