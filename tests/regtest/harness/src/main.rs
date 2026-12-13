//! Chain test for sealed cards against a real Zebra regtest node (tests/regtest/run.sh).
//!
//! Three light wallets, each an upstream `zcash_client_sqlite` database synced from Zebra's
//! built-in lightwalletd-compatible gRPC server:
//!
//! - **funder**: mines shielded coinbase (Ironwood from NU6.3) and pays the card;
//! - **card**: the ZIP 324 payment wallet, restored from the card link alone
//!   (`zcard::LiberatedPayment`, the vendored ZODL code: BIP 39 entropy -> seed -> ZIP 32 account 0);
//! - **claimant**: receives the sweep.
//!
//! The claim is ZODL's gift-card sweep as `zodl-swift-wallet-sdk` `rust/src/send_max.rs` does it:
//! `propose_send_max_transfer` over Sapling + Orchard + Ironwood, `StandardFeeRule::Zip317`,
//! `LockedInputPolicy::Exclude`, then built with `OvkPolicy::Discard` (ZIP 324: discard the
//! payment wallet's OVK).
//!
//! Subcommands (each prints one JSON object per checked step, `{"step":…,"ok":…}`):
//!   prepare                         wallets + mine and mature funder coinbase
//!   fund  --address <UA> --zats <n> funder pays the card; checks the note lands in Ironwood
//!   claim  (card link on stdin)     card wallet restored from the link sweeps to the claimant
//!   passed-on --txid <id>           (old link, new link on stdin, one per line) checks a "pass it
//!                                   on" sweep made by packages/engine: old card empty, new card
//!                                   holds old value minus fee, tx fully shielded, OVK discarded
//!   swept --txid <id>               (card link on stdin) checks a "send to my address" sweep made
//!                                   by packages/engine to the claimant: card empty, claimant's
//!                                   IVK sees value minus fee, tx fully shielded, OVK discarded
//!   address --wallet <name>         prints a wallet's Orchard-only UA (`claimant`, `funder`)
//!   mine --blocks <n>               mines n blocks (to an address no wallet here holds)
//!   tip                             prints the chain tip height
//!
//! Environment: ZEBRA_RPC (default http://zebra:18232), ZEBRA_GRPC (default http://zebra:9067),
//! DATA_DIR (default /data).

use std::{
    convert::Infallible,
    fmt,
    io::Read,
    path::PathBuf,
    sync::Mutex,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use rand::{rand_core::UnwrapErr, rngs::SysRng};
use secrecy::SecretVec;
use serde_json::{Value, json};
use zcash_address::ZcashAddress;
use zcash_client_backend::{
    TransferType, decrypt_transaction,
    data_api::{
        Account as _, AccountBirthday, MaxSpendMode, WalletRead, WalletWrite,
        chain::{BlockCache, BlockSource, error::Error as ChainError},
        scanning::ScanRange,
        wallet::{
            ConfirmationsPolicy, SpendingKeys, create_proposed_transactions,
            input_selection::{GreedyInputSelector, LockedInputPolicy, SpendPolicy},
            propose_send_max_transfer, propose_transfer,
        },
    },
    fees::{DustOutputPolicy, SplitPolicy, StandardFeeRule, standard::MultiOutputChangeStrategy},
    proto::{
        compact_formats::CompactBlock,
        service::{
            BlockId, RawTransaction, compact_tx_streamer_client::CompactTxStreamerClient,
        },
    },
    wallet::OvkPolicy,
};
use zcash_client_sqlite::{WalletDb, util::SystemClock, wallet::init::init_wallet_db};
use zcash_keys::keys::{UnifiedAddressRequest, UnifiedFullViewingKey, UnifiedSpendingKey};
use zcash_primitives::transaction::Transaction;
use zcash_proofs::prover::LocalTxProver;
use zcash_protocol::{
    ShieldedPool,
    consensus::{BlockHeight, BranchId, NetworkType},
    local_consensus::LocalNetwork,
    value::Zatoshis,
};
use zip321::{Payment, TransactionRequest};

/// Must match `[network.testnet_parameters.activation_heights]` in the node's config:
/// a wallet that disagrees with the node builds transactions with the wrong branch id.
/// `tests/regtest/zebrad.toml` (Zebra 7.2.0) stops at NU7; `zebrad-nu8.toml` (Zebra 8, `run.sh`
/// with `NU8=1`, which sets `ZCARD_REGTEST_NU8=8` here) adds NU8.
fn params() -> LocalNetwork {
    let nu8 = std::env::var("ZCARD_REGTEST_NU8").ok().filter(|v| !v.is_empty());
    params_with(nu8.map(|v| v.parse().expect("ZCARD_REGTEST_NU8 is a height")))
}

fn params_with(nu8: Option<u32>) -> LocalNetwork {
    let h = |n| Some(BlockHeight::from_u32(n));
    LocalNetwork {
        overwinter: h(1),
        sapling: h(1),
        blossom: h(1),
        heartwood: h(1),
        canopy: h(1),
        nu5: h(2),
        nu6: h(3),
        nu6_1: h(4),
        nu6_2: h(5),
        nu6_3: h(6),
        nu7: h(7),
        nu8: nu8.map(BlockHeight::from_u32),
    }
}

/// The ZIP 317 minimum fee (2 grace actions) of a transaction mined at `height`, by upstream's
/// rule: 1,000 zats per action from NU7 on regtest (ZIP 2009), 5,000 before. A one-note sweep is
/// 2 actions, so this is its fee.
fn min_fee(shape: &Value) -> i64 {
    let h = shape["height"].as_u64().unwrap_or(0) as u32;
    zcash_primitives::transaction::fees::zip317::minimum_fee(&params(), BlockHeight::from_u32(h)).into_u64() as i64
}

/// The transaction commits to the node's consensus branch at the height it was mined in.
fn branch_ok(shape: &Value) -> bool {
    shape["consensus_branch_id"].is_string() && shape["consensus_branch_id"] == shape["branch_at_height"]
}

/// Blocks that pay nobody in this test: generatetoaddress needs some address when we only want
/// confirmations. A regtest P2PKH address whose key no wallet here holds.
const SINK: &str = "tmBsTi2xWTjUdEXnuTceL7fecEQKeWaPDJd";

/// ZIP 324 claim fee reserve (vendored ZODL constant).
const FEE_RESERVE: u64 = 10_000;

type Db = WalletDb<rusqlite::Connection, LocalNetwork, SystemClock, UnwrapErr<SysRng>>;

// ---------------------------------------------------------------------------------------------
// Output

fn report(step: &str, ok: bool, detail: Value) {
    println!("{}", json!({"step": step, "ok": ok, "detail": detail}));
}

fn check(step: &str, cond: bool, detail: Value) -> Result<()> {
    report(step, cond, detail.clone());
    ensure!(cond, "check failed: {step}: {detail}");
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Zebra JSON-RPC

fn rpc_url() -> String {
    std::env::var("ZEBRA_RPC").unwrap_or_else(|_| "http://zebra:18232".into())
}
fn grpc_url() -> String {
    std::env::var("ZEBRA_GRPC").unwrap_or_else(|_| "http://zebra:9067".into())
}
fn data_dir() -> PathBuf {
    PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "/data".into()))
}

fn rpc(method: &str, params: Value) -> Result<Value> {
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let resp: Value = match ureq::post(&rpc_url()).send_json(body) {
        Ok(r) => r.into_json()?,
        Err(ureq::Error::Status(code, r)) => {
            let text = r.into_string().unwrap_or_default();
            bail!("rpc {method}: HTTP {code}: {text}")
        }
        Err(e) => bail!("rpc {method}: {e}"),
    };
    if let Some(err) = resp.get("error").filter(|e| !e.is_null()) {
        bail!("rpc {method}: {err}");
    }
    Ok(resp["result"].clone())
}

fn tip() -> Result<u32> {
    Ok(rpc("getblockcount", json!([]))?
        .as_u64()
        .context("getblockcount")? as u32)
}

fn mine(n: u32, address: &str) -> Result<Vec<String>> {
    let hashes = rpc("generatetoaddress", json!([n, address]))?;
    Ok(hashes
        .as_array()
        .context("generatetoaddress result")?
        .iter()
        .map(|h| h.as_str().unwrap_or_default().to_owned())
        .collect())
}

fn pool_values() -> Result<Value> {
    let info = rpc("getblockchaininfo", json!([]))?;
    let mut out = serde_json::Map::new();
    for p in info["valuePools"].as_array().context("valuePools")? {
        out.insert(
            p["id"].as_str().unwrap_or("?").to_owned(),
            p["chainValueZat"].clone(),
        );
    }
    Ok(Value::Object(out))
}

fn pool(p: &Value, id: &str) -> i64 {
    p[id].as_i64().unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// Light-wallet sync over Zebra's lightwalletd-compatible gRPC

#[derive(Default)]
struct MemCache(Mutex<Vec<CompactBlock>>);

#[derive(Debug)]
struct CacheError(String);
impl fmt::Display for CacheError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for CacheError {}

fn height_of(b: &CompactBlock) -> BlockHeight {
    BlockHeight::from_u32(b.height as u32)
}

impl BlockSource for MemCache {
    type Error = CacheError;

    fn with_blocks<F, WalletErrT>(
        &self,
        from_height: Option<BlockHeight>,
        limit: Option<usize>,
        mut with_block: F,
    ) -> Result<(), ChainError<WalletErrT, Self::Error>>
    where
        F: FnMut(CompactBlock) -> Result<(), ChainError<WalletErrT, Self::Error>>,
    {
        let mut blocks: Vec<CompactBlock> = self
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|b| from_height.is_none_or(|h| height_of(b) >= h))
            .cloned()
            .collect();
        blocks.sort_by_key(|b| b.height);
        blocks.dedup_by_key(|b| b.height);
        for b in blocks.into_iter().take(limit.unwrap_or(usize::MAX)) {
            with_block(b)?;
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl BlockCache for MemCache {
    fn get_tip_height(&self, range: Option<&ScanRange>) -> Result<Option<BlockHeight>, CacheError> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|b| range.is_none_or(|r| r.block_range().contains(&height_of(b))))
            .map(height_of)
            .max())
    }

    async fn read(&self, range: &ScanRange) -> Result<Vec<CompactBlock>, CacheError> {
        let mut v: Vec<CompactBlock> = self
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|b| range.block_range().contains(&height_of(b)))
            .cloned()
            .collect();
        v.sort_by_key(|b| b.height);
        v.dedup_by_key(|b| b.height);
        Ok(v)
    }

    async fn insert(&self, mut blocks: Vec<CompactBlock>) -> Result<(), CacheError> {
        self.0.lock().unwrap().append(&mut blocks);
        Ok(())
    }

    async fn delete(&self, range: ScanRange) -> Result<(), CacheError> {
        self.0
            .lock()
            .unwrap()
            .retain(|b| !range.block_range().contains(&height_of(b)));
        Ok(())
    }
}

type Client = CompactTxStreamerClient<tonic::transport::Channel>;

async fn client() -> Result<Client> {
    CompactTxStreamerClient::connect(grpc_url())
        .await
        .with_context(|| format!("connect to Zebra gRPC at {}", grpc_url()))
}

async fn sync(client: &mut Client, db: &mut Db) -> Result<()> {
    let cache = MemCache::default();
    zcash_client_backend::sync::run(client, &params(), &cache, db, 1000)
        .await
        .map_err(|e| anyhow!("sync: {e}"))
}

// ---------------------------------------------------------------------------------------------
// Wallets

fn open_db(name: &str) -> Result<Db> {
    let path = data_dir().join(format!("{name}.sqlite"));
    let mut db = WalletDb::for_path(&path, params(), SystemClock, UnwrapErr(SysRng))
        .with_context(|| format!("open {}", path.display()))?;
    init_wallet_db(&mut db, None).map_err(|e| anyhow!("init {name}: {e}"))?;
    Ok(db)
}

/// Birthday whose prior chain state is the end of block `height - 1`, so scanning starts at
/// `height` (zcash_client_backend `AccountBirthday::from_treestate`).
async fn birthday(client: &mut Client, height: u32) -> Result<AccountBirthday> {
    let ts = client
        .get_tree_state(BlockId {
            height: u64::from(height.saturating_sub(1)),
            hash: vec![],
        })
        .await
        .context("GetTreeState")?
        .into_inner();
    AccountBirthday::from_treestate(ts, None).map_err(|e| anyhow!("birthday: {e:?}"))
}

fn seed_file(name: &str) -> PathBuf {
    data_dir().join(format!("{name}.seed"))
}

fn read_seed(name: &str) -> Result<Vec<u8>> {
    let text = std::fs::read_to_string(seed_file(name))
        .with_context(|| format!("{name} wallet missing: run `prepare` first"))?;
    Ok(hex::decode(text.trim())?)
}

/// Orchard-only UA at the default diversifier: the same shape as the card address. After
/// NU6.3, value sent to an Orchard receiver lands in the Ironwood pool.
fn orchard_ua(usk: &UnifiedSpendingKey) -> Result<String> {
    let (ua, _) = usk
        .to_unified_full_viewing_key()
        .default_address(UnifiedAddressRequest::ORCHARD)
        .map_err(|e| anyhow!("address: {e:?}"))?;
    Ok(ua.encode(&params()))
}

fn usk_for(seed: &[u8]) -> Result<UnifiedSpendingKey> {
    UnifiedSpendingKey::from_seed(&params(), seed, zip32::AccountId::ZERO)
        .map_err(|e| anyhow!("usk: {e:?}"))
}

/// The only account in `db`.
fn account_id(db: &Db) -> Result<<Db as WalletRead>::AccountId> {
    let ids = db.get_account_ids().map_err(|e| anyhow!("{e}"))?;
    ensure!(ids.len() == 1, "expected one account, found {}", ids.len());
    Ok(ids[0])
}

#[derive(Debug, Clone, Copy)]
struct Bal {
    ironwood_total: u64,
    ironwood_spendable: u64,
    /// Notes at or below the ZIP 317 marginal fee: received, but excluded from `total()` and
    /// spendable only as grace inputs (zcash_client_backend `Balance::uneconomic_value`).
    ironwood_uneconomic: u64,
    orchard_total: u64,
    sapling_total: u64,
}

fn balance(db: &Db) -> Result<Bal> {
    let id = account_id(db)?;
    let summary = db
        .get_wallet_summary(ConfirmationsPolicy::default())
        .map_err(|e| anyhow!("{e}"))?
        .context("wallet summary not available (not synced?)")?;
    let b = summary
        .account_balances()
        .get(&id)
        .context("no balance for account")?;
    Ok(Bal {
        ironwood_total: b.ironwood_balance().total().into_u64(),
        ironwood_spendable: b.ironwood_balance().spendable_value().into_u64(),
        ironwood_uneconomic: b.ironwood_balance().uneconomic_value().into_u64(),
        orchard_total: b.orchard_balance().total().into_u64(),
        sapling_total: b.sapling_balance().total().into_u64(),
    })
}

fn bal_json(b: Bal) -> Value {
    json!({"ironwood": b.ironwood_total, "ironwood_spendable": b.ironwood_spendable,
           "ironwood_uneconomic": b.ironwood_uneconomic,
           "orchard": b.orchard_total, "sapling": b.sapling_total})
}

async fn broadcast(client: &mut Client, db: &Db, txid: zcash_primitives::transaction::TxId) -> Result<Vec<u8>> {
    let tx = db
        .get_transaction(txid)
        .map_err(|e| anyhow!("{e}"))?
        .context("created transaction not in wallet")?;
    let mut raw = vec![];
    tx.write(&mut raw)?;
    let resp = client
        .send_transaction(RawTransaction {
            data: raw.clone(),
            height: 0,
        })
        .await
        .context("SendTransaction")?
        .into_inner();
    ensure!(
        resp.error_code == 0,
        "SendTransaction rejected: code {} {}",
        resp.error_code,
        resp.error_message
    );
    Ok(raw)
}

/// What `ufvk` can decrypt in a mined transaction: (outputs recovered with one of its outgoing
/// viewing keys, outputs received on its incoming viewing keys, value received), across
/// Sapling, Orchard and Ironwood (zcash_client_backend `decrypt_transaction`, which tries every
/// OVK the UFVK has).
fn decrypt_view(txid: &str, ufvk: &UnifiedFullViewingKey) -> Result<(usize, usize, u64)> {
    let v = rpc("getrawtransaction", json!([txid, 1]))?;
    let height = v["height"].as_u64().context("tx not mined")? as u32;
    let bytes = hex::decode(v["hex"].as_str().context("hex")?)?;
    let h = BlockHeight::from_u32(height);
    let tx = Transaction::read(&bytes[..], BranchId::for_height(&params(), h))?;
    let ufvks = std::collections::HashMap::from([(0u32, ufvk.clone())]);
    let d = decrypt_transaction(&params(), Some(h), None, &tx, &ufvks);
    let mut kinds: Vec<(TransferType, u64)> = vec![];
    kinds.extend(d.sapling_outputs().iter().map(|o| (o.transfer_type(), o.note_value().into_u64())));
    kinds.extend(d.orchard_outputs().iter().map(|o| (o.transfer_type(), o.note().0.value().inner())));
    kinds.extend(d.ironwood_outputs().iter().map(|o| (o.transfer_type(), o.note().0.value().inner())));
    let outgoing = kinds.iter().filter(|(t, _)| *t == TransferType::Outgoing).count();
    let incoming: Vec<u64> = kinds
        .iter()
        .filter(|(t, _)| *t == TransferType::Incoming)
        .map(|(_, v)| *v)
        .collect();
    Ok((outgoing, incoming.len(), incoming.iter().sum()))
}

/// Fee and pool layout of a mined transaction, read back from the node. For v5 and later, also
/// the consensus branch id the transaction commits to (header bytes 8..12, ZIP 225 / ZIP 230)
/// and the node's branch at the height it was mined in.
fn tx_shape(txid: &str) -> Result<Value> {
    let tx = rpc("getrawtransaction", json!([txid, 1]))?;
    let actions = |k: &str| tx[k]["actions"].as_array().map_or(0, |a| a.len());
    let raw = hex::decode(tx["hex"].as_str().unwrap_or_default())?;
    let branch = (raw.len() >= 12).then(|| format!("{:08x}", u32::from_le_bytes(raw[8..12].try_into().unwrap())));
    let branch_at_height = tx["height"]
        .as_u64()
        .map(|h| format!("{:08x}", u32::from(BranchId::for_height(&params(), BlockHeight::from_u32(h as u32)))));
    Ok(json!({
        "txid": txid,
        "version": tx["version"],
        "height": tx["height"],
        "consensus_branch_id": branch,
        "branch_at_height": branch_at_height,
        "ironwood_actions": actions("ironwood"),
        "ironwood_value_balance_zat": tx["ironwood"]["valueBalanceZat"],
        "orchard_actions": actions("orchard"),
        "orchard_value_balance_zat": tx["orchard"]["valueBalanceZat"],
        "sapling_spends": tx["vShieldedSpend"].as_array().map_or(0, |a| a.len()),
        "sapling_outputs": tx["vShieldedOutput"].as_array().map_or(0, |a| a.len()),
        "transparent_in": tx["vin"].as_array().map_or(0, |a| a.len()),
        "transparent_out": tx["vout"].as_array().map_or(0, |a| a.len()),
    }))
}

// ---------------------------------------------------------------------------------------------
// Steps

async fn prepare() -> Result<()> {
    std::fs::create_dir_all(data_dir())?;
    let mut client = client().await?;
    let start = tip()?;
    // Past NU7 (and NU8 at 8, with zebrad-nu8.toml) before any wallet exists, so every wallet tx
    // is built under the newest upgrade's rules.
    if start < 8 {
        mine(8 - start, SINK)?;
    }
    let birth = tip()? + 1;

    for name in ["funder", "claimant"] {
        let mut seed = [0u8; 32];
        rand::Rng::fill_bytes(&mut UnwrapErr(SysRng), &mut seed);
        std::fs::write(seed_file(name), hex::encode(seed))?;
        let mut db = open_db(name)?;
        let bday = birthday(&mut client, birth).await?;
        db.create_account(name, &SecretVec::new(seed.to_vec()), &bday, None)
            .map_err(|e| anyhow!("create_account {name}: {e}"))?;
    }

    let funder_usk = usk_for(&read_seed("funder")?)?;
    let funder_ua = orchard_ua(&funder_usk)?;
    // Shielded coinbase: Zebra pays an Orchard receiver into the Ironwood pool from NU6.3.
    let before = pool_values()?;
    mine(5, &funder_ua)?;
    let after = pool_values()?;
    check(
        "coinbase to funder UA lands in Ironwood",
        pool(&after, "ironwood") > pool(&before, "ironwood")
            && pool(&after, "orchard") == pool(&before, "orchard"),
        json!({"funder_ua": funder_ua, "pools_before": before, "pools_after": after}),
    )?;
    // Shielded coinbase matures after 100 blocks (ZIP 213); the default confirmations policy
    // also wants 10 for a note it did not send itself.
    mine(101, SINK)?;

    let mut db = open_db("funder")?;
    sync(&mut client, &mut db).await?;
    let b = balance(&db)?;
    check(
        "funder wallet sees spendable Ironwood coinbase",
        b.ironwood_spendable > 0,
        json!({"tip": tip()?, "balance": bal_json(b)}),
    )?;
    println!("{}", json!({"tip": tip()?}));
    Ok(())
}

/// The funding request for `fund --address --zats`: one payment, no memo.
fn request_for(address: &str, zats: u64) -> Result<TransactionRequest> {
    let recipient = ZcashAddress::try_from_encoded(address).context("card address")?;
    Ok(TransactionRequest::new(vec![Payment::without_memo(
        recipient,
        Zatoshis::from_u64(zats)?,
    )])?)
}

/// The funding request for `fund --uri`: the ZIP 321 URI the send page shows (its QR code), parsed by upstream
/// `zip321` the way a wallet reads a scanned code. It must be one payment, with an amount, to a regtest address.
fn request_from_uri(uri: &str) -> Result<TransactionRequest> {
    let request = TransactionRequest::from_uri(uri).map_err(|e| anyhow!("zip321: {e}"))?;
    let payments: Vec<_> = request.payments().values().collect();
    let p = payments.first().context("no payment")?;
    let to = p.recipient_address().encode();
    check(
        "send page's payment request parses with upstream zip321: one payment, an amount, a regtest Unified Address",
        payments.len() == 1 && p.amount().is_some() && to.starts_with("uregtest1"),
        json!({"uri": uri, "payments": payments.len(), "to": to, "amount_zat": p.amount().map(|a| a.into_u64())}),
    )?;
    Ok(request)
}

/// Pays `request` from the funder wallet, mines it into one block, checks the transaction's shape, then mines
/// `extra_blocks` more (10 by default: the confirmations a card's money needs before a claim can spend it).
async fn fund(request: TransactionRequest, extra_blocks: u32) -> Result<()> {
    let mut client = client().await?;
    let mut db = open_db("funder")?;
    sync(&mut client, &mut db).await?;
    let account = account_id(&db)?;
    let usk = usk_for(&read_seed("funder")?)?;
    let change = MultiOutputChangeStrategy::new(
        StandardFeeRule::Zip317,
        None,
        ShieldedPool::Ironwood,
        DustOutputPolicy::default(),
        SplitPolicy::single_output(),
    );
    let proposal = propose_transfer::<_, _, _, _, Infallible>(
        &mut db,
        &params(),
        account,
        &GreedyInputSelector::new(),
        &change,
        request,
        ConfirmationsPolicy::default(),
        &SpendPolicy::default(),
        None,
        None,
    )
    .map_err(|e| anyhow!("propose_transfer: {e}"))?;
    let prover = LocalTxProver::bundled();
    let txids = create_proposed_transactions::<_, _, Infallible, _, Infallible, _>(
        &mut db,
        &params(),
        &SystemClock,
        &mut UnwrapErr(SysRng),
        &prover,
        &prover,
        &SpendingKeys::from_unified_spending_key(usk.clone()),
        OvkPolicy::Sender,
        &proposal,
        None,
    )
    .map_err(|e| anyhow!("create_proposed_transactions: {e}"))?;
    ensure!(txids.len() == 1, "expected one transaction");
    let txid = *txids.first();
    broadcast(&mut client, &db, txid).await?;
    report("funding tx accepted by Zebra mempool", true, json!({"txid": txid.to_string()}));

    let before = pool_values()?;
    let hashes = mine(1, SINK)?;
    let after = pool_values()?;
    let block = rpc("getblock", json!([hashes[0], 1]))?;
    let txid_s = txid.to_string();
    let mined = block["tx"]
        .as_array()
        .is_some_and(|t| t.iter().any(|x| x.as_str() == Some(&txid_s)));
    check(
        "funding tx mined",
        mined,
        json!({"block": hashes[0], "height": block["height"]}),
    )?;

    let shape = tx_shape(&txid_s)?;
    let version = shape["version"].as_u64().unwrap_or(0);
    check(
        "funding tx is v5/v6 with an Ironwood bundle and no Orchard actions",
        (version == 5 || version == 6)
            && shape["ironwood_actions"].as_u64() > Some(0)
            && shape["orchard_actions"].as_u64() == Some(0)
            && shape["transparent_in"].as_u64() == Some(0)
            && shape["transparent_out"].as_u64() == Some(0),
        shape.clone(),
    )?;
    // The block's coinbase goes to a transparent sink, so the only Ironwood movement in this
    // block is the funding tx: the pool shrinks by exactly the fee (value balance = fee).
    let fee = shape["ironwood_value_balance_zat"].as_i64().unwrap_or(i64::MIN);
    check(
        "Ironwood pool changes by exactly -fee; Orchard pool untouched",
        pool(&after, "ironwood") - pool(&before, "ironwood") == -fee
            && pool(&after, "orchard") == pool(&before, "orchard")
            && fee > 0,
        json!({"fee_zat": fee, "pools_before": before, "pools_after": after}),
    )?;
    // Positive control for the claim's OVK check: built with OvkPolicy::Sender, the funding
    // output to the card is recoverable with the funder's OVK.
    let (out, _, _) = decrypt_view(&txid_s, &usk.to_unified_full_viewing_key())?;
    check(
        "control: funder's OVK recovers its own funding output (OvkPolicy::Sender)",
        out >= 1,
        json!({"outgoing_recovered": out}),
    )?;
    // Default confirmations policy: 10 for notes received from someone else.
    if extra_blocks > 0 {
        mine(extra_blocks, SINK)?;
    }
    println!("{}", json!({"funding_txid": txid_s, "fee_zat": fee, "tip": tip()?}));
    Ok(())
}

async fn claim(link: &str) -> Result<()> {
    let mut client = client().await?;

    // Restore the payment wallet from the link alone: zcard (vendored ZODL liberated_payment).
    let payment = zcard::LiberatedPayment::parse(link.trim()).map_err(|e| anyhow!("parse link: {e}"))?;
    check(
        "card link parses as regtest ZIP 324 v1 link",
        payment.network() == NetworkType::Regtest,
        json!({"birthday": u32::from(payment.birthday_height()), "amount_zat": payment.amount().map(|a| a.into_u64())}),
    )?;
    let card_usk = payment.spending_key(&params()).map_err(|e| anyhow!("{e}"))?;
    let card_ua = payment.funding_address(&params()).map_err(|e| anyhow!("{e}"))?;
    let seed = payment.seed().map_err(|e| anyhow!("{e}"))?;

    let card_db_path = data_dir().join("card.sqlite");
    let _ = std::fs::remove_file(&card_db_path);
    let mut card = open_db("card")?;
    let bday = birthday(&mut client, u32::from(payment.birthday_height())).await?;
    let (acct, usk) = card
        .import_account_hd("card", &SecretVec::new(seed.to_vec()), zip32::AccountId::ZERO, &bday, None)
        .map_err(|e| anyhow!("import_account_hd: {e}"))?;
    check(
        "card wallet (ZIP 32 account 0 of the link's seed) matches the link's card address",
        orchard_ua(&usk)? == card_ua
            && usk.to_unified_full_viewing_key().encode(&params())
                == card_usk.to_unified_full_viewing_key().encode(&params()),
        json!({"card_ua": card_ua, "account": format!("{:?}", acct.id())}),
    )?;
    sync(&mut client, &mut card).await?;
    let cb = balance(&card)?;
    let expected = payment.amount().map(|a| a.into_u64() + FEE_RESERVE);
    check(
        "card wallet finds the funding note in the Ironwood pool (face value + 10,000 reserve)",
        cb.ironwood_total > 0
            && cb.orchard_total == 0
            && cb.sapling_total == 0
            && expected.is_none_or(|e| e == cb.ironwood_total)
            && cb.ironwood_spendable == cb.ironwood_total,
        json!({"balance": bal_json(cb), "expected_ironwood": expected}),
    )?;

    // Claimant: the second wallet.
    let mut claimant = open_db("claimant")?;
    sync(&mut client, &mut claimant).await?;
    let claimant_before = balance(&claimant)?;
    let claimant_ua = orchard_ua(&usk_for(&read_seed("claimant")?)?)?;

    // ZODL gift-card sweep (send_max.rs `propose`): every shielded pool, ZIP 317, everything.
    let proposal = propose_send_max_transfer::<_, _, _, Infallible>(
        &mut card,
        &params(),
        acct.id(),
        &[ShieldedPool::Sapling, ShieldedPool::Orchard, ShieldedPool::Ironwood],
        &StandardFeeRule::Zip317,
        ZcashAddress::try_from_encoded(&claimant_ua)?,
        None,
        MaxSpendMode::Everything,
        ConfirmationsPolicy::default(),
        &LockedInputPolicy::Exclude,
        None,
    )
    .map_err(|e| anyhow!("propose_send_max_transfer: {e}"))?;
    proposal
        .check_transaction_size()
        .map_err(|e| anyhow!("check_transaction_size: {e:?}"))?;
    let prover = LocalTxProver::bundled();
    let txids = create_proposed_transactions::<_, _, Infallible, _, Infallible, _>(
        &mut card,
        &params(),
        &SystemClock,
        &mut UnwrapErr(SysRng),
        &prover,
        &prover,
        &SpendingKeys::from_unified_spending_key(usk.clone()),
        OvkPolicy::Discard,
        &proposal,
        None,
    )
    .map_err(|e| anyhow!("create_proposed_transactions: {e}"))?;
    ensure!(txids.len() == 1, "sweep must be one transaction");
    let txid = *txids.first();
    broadcast(&mut client, &card, txid).await?;
    report("claim (sweep) tx accepted by Zebra mempool", true, json!({"txid": txid.to_string()}));

    let before = pool_values()?;
    mine(1, SINK)?;
    let after = pool_values()?;
    let shape = tx_shape(&txid.to_string())?;
    let fee = shape["ironwood_value_balance_zat"].as_i64().unwrap_or(i64::MIN);
    let version = shape["version"].as_u64().unwrap_or(0);
    check(
        "claim tx is fully shielded (Ironwood only, no transparent, v5/v6), fee = ZIP 317 minimum, node's branch",
        (version == 5 || version == 6)
            && shape["transparent_in"].as_u64() == Some(0)
            && shape["transparent_out"].as_u64() == Some(0)
            && shape["orchard_actions"].as_u64() == Some(0)
            && shape["sapling_outputs"].as_u64() == Some(0)
            && fee == min_fee(&shape)
            && fee <= FEE_RESERVE as i64
            && branch_ok(&shape),
        json!({"tx": shape, "pools_before": before, "pools_after": after}),
    )?;

    // ZIP 324: the claim discards the payment wallet's OVK, so a holder of the card key (e.g.
    // the minter, who also has the link) cannot see where the money went.
    let card_ufvk = usk.to_unified_full_viewing_key();
    let claimant_ufvk = usk_for(&read_seed("claimant")?)?.to_unified_full_viewing_key();
    let (card_out, _, _) = decrypt_view(&txid.to_string(), &card_ufvk)?;
    let (_, claimant_in, claimant_in_value) = decrypt_view(&txid.to_string(), &claimant_ufvk)?;
    check(
        "card key recovers nothing from the claim tx (OVK discarded); claimant's IVK sees its note",
        card_out == 0 && claimant_in == 1 && claimant_in_value == cb.ironwood_total - fee as u64,
        json!({"card_outgoing_recovered": card_out, "claimant_incoming": claimant_in,
               "claimant_incoming_zat": claimant_in_value}),
    )?;

    mine(10, SINK)?;
    sync(&mut client, &mut claimant).await?;
    let claimant_after = balance(&claimant)?;
    let held = |b: Bal| b.ironwood_total + b.ironwood_uneconomic;
    let received = held(claimant_after) - held(claimant_before);
    check(
        "claimant receives card value minus the fee (= face value + the reserve the fee did not use)",
        received == cb.ironwood_total - fee as u64
            && expected.is_none_or(|e| received == e - fee as u64),
        json!({"received_zat": received, "claimant_before": bal_json(claimant_before),
               "claimant_after": bal_json(claimant_after)}),
    )?;
    // A claimed note at or below the marginal fee (1,000 zats here, ZIP 2009) is dust to the claimant's wallet:
    // it is counted as uneconomic, not in the balance a wallet shows. Not fatal here, so the
    // remaining checks still run; a card that small should not be minted.
    report(
        "claimed value shows as spendable balance (card face value above the ZIP 317 marginal fee)",
        claimant_after.ironwood_spendable - claimant_before.ironwood_spendable == received,
        json!({"received_zat": received, "claimant_after": bal_json(claimant_after)}),
    );
    sync(&mut client, &mut card).await?;
    let ca = balance(&card)?;
    check(
        "card wallet is empty after the sweep",
        ca.ironwood_total == 0 && ca.orchard_total == 0 && ca.sapling_total == 0,
        json!({"balance": bal_json(ca)}),
    )?;
    // A second claim of the same link (the minter racing a claimant who already won) has
    // nothing to sweep.
    let again = propose_send_max_transfer::<_, _, _, Infallible>(
        &mut card,
        &params(),
        acct.id(),
        &[ShieldedPool::Sapling, ShieldedPool::Orchard, ShieldedPool::Ironwood],
        &StandardFeeRule::Zip317,
        ZcashAddress::try_from_encoded(&claimant_ua)?,
        None,
        MaxSpendMode::Everything,
        ConfirmationsPolicy::default(),
        &LockedInputPolicy::Exclude,
        None,
    );
    check(
        "second claim of the same link is refused (nothing left to sweep)",
        again
            .as_ref()
            .is_err_and(|e| e.to_string().contains("Insufficient balance (have 0")),
        json!({"error": again.err().map(|e| e.to_string())}),
    )?;
    Ok(())
}

/// Restores a card wallet from its link alone into `<name>.sqlite` (recreated) and syncs it.
async fn restore_card(
    client: &mut Client,
    link: &str,
    name: &str,
) -> Result<(zcard::LiberatedPayment, Db, UnifiedSpendingKey)> {
    let payment = zcard::LiberatedPayment::parse(link.trim()).map_err(|e| anyhow!("parse link: {e}"))?;
    let seed = payment.seed().map_err(|e| anyhow!("{e}"))?;
    let _ = std::fs::remove_file(data_dir().join(format!("{name}.sqlite")));
    let mut db = open_db(name)?;
    let bday = birthday(client, u32::from(payment.birthday_height())).await?;
    let (_, usk) = db
        .import_account_hd(name, &SecretVec::new(seed.to_vec()), zip32::AccountId::ZERO, &bday, None)
        .map_err(|e| anyhow!("import_account_hd {name}: {e}"))?;
    sync(client, &mut db).await?;
    Ok((payment, db, usk))
}

/// A one-note sweep made by packages/engine: mined, v5/v6, Ironwood only (no transparent, Sapling
/// or Orchard parts), fee = the ZIP 317 minimum for 2 actions (at most the 10,000 reserve), built
/// for the node's consensus branch at its height. Returns the fee.
fn check_engine_sweep_shape(what: &str, txid: &str) -> Result<i64> {
    let shape = tx_shape(txid)?;
    let fee = shape["ironwood_value_balance_zat"].as_i64().unwrap_or(i64::MIN);
    let version = shape["version"].as_u64().unwrap_or(0);
    check(
        &format!("{what} tx is mined, fully shielded (Ironwood only, no transparent, v5/v6), fee = ZIP 317 minimum, node's branch"),
        shape["height"].as_u64().is_some()
            && (version == 5 || version == 6)
            && shape["transparent_in"].as_u64() == Some(0)
            && shape["transparent_out"].as_u64() == Some(0)
            && shape["orchard_actions"].as_u64() == Some(0)
            && shape["sapling_spends"].as_u64() == Some(0)
            && shape["sapling_outputs"].as_u64() == Some(0)
            && fee == min_fee(&shape)
            && fee <= FEE_RESERVE as i64
            && branch_ok(&shape),
        shape,
    )?;
    Ok(fee)
}

/// Checks a "send to my address" sweep built and broadcast by packages/engine (in the browser
/// or Node) from the card on stdin to the claimant wallet's Orchard-only UA.
async fn swept(txid: &str, link: &str) -> Result<()> {
    let mut client = client().await?;
    let fee = check_engine_sweep_shape("send-to-address", txid)?;
    let (card, card_db, card_usk) = restore_card(&mut client, link, "swept-card").await?;
    let cb = balance(&card_db)?;
    check(
        "swept card is empty",
        cb.ironwood_total == 0 && cb.ironwood_uneconomic == 0 && cb.orchard_total == 0 && cb.sapling_total == 0,
        json!({"balance": bal_json(cb)}),
    )?;
    let claimant_ufvk = usk_for(&read_seed("claimant")?)?.to_unified_full_viewing_key();
    let (card_out, _, _) = decrypt_view(txid, &card_usk.to_unified_full_viewing_key())?;
    let (_, claimant_in, claimant_in_value) = decrypt_view(txid, &claimant_ufvk)?;
    let expected = card.amount().map(|a| a.into_u64() + FEE_RESERVE - fee as u64);
    check(
        "card key recovers nothing (OVK discarded); claimant's IVK sees one note of the card's value minus the fee (≥ its face value)",
        card_out == 0 && claimant_in == 1 && expected.is_none_or(|e| e == claimant_in_value)
            && card.amount().is_none_or(|a| a.into_u64() <= claimant_in_value),
        json!({"card_outgoing_recovered": card_out, "claimant_incoming": claimant_in,
               "claimant_incoming_zat": claimant_in_value, "expected_zat": expected}),
    )?;
    let mut claimant = open_db("claimant")?;
    sync(&mut client, &mut claimant).await?;
    let txid_parsed: zcash_primitives::transaction::TxId = {
        let mut b = hex::decode(txid)?;
        b.reverse();
        zcash_primitives::transaction::TxId::from_bytes(b.try_into().map_err(|_| anyhow!("txid length"))?)
    };
    // Scanning compact blocks records the transaction's mined height (the full tx is not fetched).
    let mined_at = claimant.get_tx_height(txid_parsed).map_err(|e| anyhow!("{e}"))?;
    let b = balance(&claimant)?;
    check(
        "claimant wallet (zcash_client_sqlite) found the sweep and counts it as spendable balance",
        mined_at.is_some() && b.ironwood_spendable >= claimant_in_value,
        json!({"claimant": bal_json(b), "mined_at": mined_at.map(u32::from)}),
    )?;
    Ok(())
}

/// Checks a "pass it on" sweep built and broadcast by packages/engine (in the browser or Node):
/// the old card (first stdin line) swept everything into the new card (second line).
async fn passed_on(txid: &str, links: &str) -> Result<()> {
    let mut lines = links.lines().map(str::trim).filter(|l| !l.is_empty());
    let (old_link, new_link) = match (lines.next(), lines.next()) {
        (Some(a), Some(b)) => (a.to_owned(), b.to_owned()),
        _ => bail!("expected two links on stdin: old card, new card"),
    };
    let mut client = client().await?;
    let fee = check_engine_sweep_shape("pass-it-on", txid)?;

    let (old, old_db, old_usk) = restore_card(&mut client, &old_link, "old-card").await?;
    let ob = balance(&old_db)?;
    check(
        "old card is empty after passing it on",
        ob.ironwood_total == 0 && ob.ironwood_uneconomic == 0 && ob.orchard_total == 0 && ob.sapling_total == 0,
        json!({"balance": bal_json(ob), "old_link_amount_zat": old.amount().map(|a| a.into_u64())}),
    )?;

    let (new, new_db, new_usk) = restore_card(&mut client, &new_link, "new-card").await?;
    let nb = balance(&new_db)?;
    let expected = old.amount().map(|a| a.into_u64() + FEE_RESERVE - fee as u64);
    check(
        "new card holds the old card's value minus the fee, in Ironwood, and its link's face value + 10,000 reserve",
        nb.ironwood_total > 0
            && nb.orchard_total == 0
            && nb.sapling_total == 0
            && expected.is_none_or(|e| e == nb.ironwood_total)
            && new.amount().is_some_and(|a| a.into_u64() + FEE_RESERVE == nb.ironwood_total),
        json!({"balance": bal_json(nb), "expected_ironwood": expected,
               "new_link_amount_zat": new.amount().map(|a| a.into_u64()),
               "new_link_birthday": u32::from(new.birthday_height())}),
    )?;

    let (old_out, _, _) = decrypt_view(txid, &old_usk.to_unified_full_viewing_key())?;
    let (_, new_in, new_in_value) = decrypt_view(txid, &new_usk.to_unified_full_viewing_key())?;
    check(
        "old card key recovers nothing from the pass-it-on tx (OVK discarded); new card's IVK sees its note",
        old_out == 0 && new_in == 1 && new_in_value == nb.ironwood_total,
        json!({"old_outgoing_recovered": old_out, "new_incoming": new_in, "new_incoming_zat": new_in_value}),
    )?;
    Ok(())
}

/// Checks a partial spend ("payment") built and broadcast by packages/engine (Node or browser): stdin holds the
/// paying cards' links (one or more), then the recipient card's link, then the change card's link, one per line.
/// The paying cards are empty; the recipient card holds exactly its face value + the 10,000 reserve; the change card
/// holds everything else minus the fee; the fee is upstream's ZIP 317 fee for the transaction's action count.
async fn paid(txid: &str, links: &str) -> Result<()> {
    let lines: Vec<String> = links.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect();
    if lines.len() < 3 {
        bail!("expected at least three links on stdin: paying card(s), recipient card, change card");
    }
    let (payers, rest) = lines.split_at(lines.len() - 2);
    let (recipient_link, change_link) = (&rest[0], &rest[1]);
    let mut client = client().await?;

    // Shape: mined, v6, Ironwood only, the node's branch; fee = marginal fee at its height x actions (ZIP 317, 2 grace).
    let shape = tx_shape(txid)?;
    let fee = shape["ironwood_value_balance_zat"].as_i64().unwrap_or(i64::MIN);
    let actions = shape["ironwood_actions"].as_u64().unwrap_or(0);
    let h = BlockHeight::from_u32(shape["height"].as_u64().unwrap_or(0) as u32);
    let marginal = zcash_primitives::transaction::fees::zip317::FeeRule::standard().marginal_fee(&params(), h).into_u64();
    let want_fee = marginal * actions.max(2);
    check(
        &format!("payment tx from {} card(s) is mined, v6, Ironwood only (no transparent, Sapling or Orchard), node's branch, fee = ZIP 317 marginal fee x actions", payers.len()),
        shape["height"].as_u64().is_some()
            && shape["version"].as_u64() == Some(6)
            && shape["transparent_in"].as_u64() == Some(0)
            && shape["transparent_out"].as_u64() == Some(0)
            && shape["orchard_actions"].as_u64() == Some(0)
            && shape["sapling_spends"].as_u64() == Some(0)
            && shape["sapling_outputs"].as_u64() == Some(0)
            && actions >= 2
            && fee == want_fee as i64
            && branch_ok(&shape),
        json!({"shape": shape, "marginal_fee": marginal, "expected_fee": want_fee}),
    )?;

    let mut paid_in = 0u64;
    let mut payer_ovk_recovered = 0usize;
    for (i, link) in payers.iter().enumerate() {
        let (card, db, usk) = restore_card(&mut client, link, &format!("payer-{i}")).await?;
        let b = balance(&db)?;
        check(
            &format!("paying card {} is empty after the payment", i + 1),
            b.ironwood_total == 0 && b.ironwood_uneconomic == 0 && b.orchard_total == 0 && b.sapling_total == 0,
            json!({"balance": bal_json(b), "link_amount_zat": card.amount().map(|a| a.into_u64())}),
        )?;
        paid_in += card.amount().context("paying card link has no amount")?.into_u64() + FEE_RESERVE;
        payer_ovk_recovered += decrypt_view(txid, &usk.to_unified_full_viewing_key())?.0;
    }

    let (recipient, r_db, r_usk) = restore_card(&mut client, recipient_link, "recipient-card").await?;
    let rb = balance(&r_db)?;
    let face = recipient.amount().context("recipient card link has no amount")?.into_u64();
    let (_, r_in, r_in_value) = decrypt_view(txid, &r_usk.to_unified_full_viewing_key())?;
    check(
        "recipient card holds exactly its face value + 10,000 reserve, in Ironwood, as one note of this tx, spendable",
        rb.ironwood_total == face + FEE_RESERVE && rb.ironwood_spendable == rb.ironwood_total && rb.orchard_total == 0
            && rb.sapling_total == 0 && r_in == 1 && r_in_value == face + FEE_RESERVE,
        json!({"balance": bal_json(rb), "face_zat": face, "incoming_notes": r_in, "incoming_zat": r_in_value}),
    )?;

    let (change, c_db, c_usk) = restore_card(&mut client, change_link, "change-card").await?;
    let cb = balance(&c_db)?;
    let want_change = paid_in - (face + FEE_RESERVE) - fee as u64;
    let (_, c_in, c_in_value) = decrypt_view(txid, &c_usk.to_unified_full_viewing_key())?;
    check(
        "change card holds the paying cards' value - the recipient's output - the fee, as one note of this tx, spendable; its link has no amount",
        cb.ironwood_total == want_change && cb.ironwood_spendable == cb.ironwood_total && cb.orchard_total == 0
            && cb.sapling_total == 0 && c_in == 1 && c_in_value == want_change && change.amount().is_none(),
        json!({"balance": bal_json(cb), "paid_in_zat": paid_in, "expected_change_zat": want_change,
               "incoming_notes": c_in, "incoming_zat": c_in_value}),
    )?;
    check(
        "the paying cards' keys recover no output of the payment (OVK discarded)",
        payer_ovk_recovered == 0,
        json!({"outgoing_recovered": payer_ovk_recovered}),
    )?;
    Ok(())
}

fn arg(args: &[String], name: &str) -> Result<String> {
    args.windows(2)
        .find(|w| w[0] == name)
        .map(|w| w[1].clone())
        .with_context(|| format!("missing {name}"))
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let result = match args.get(1).map(String::as_str) {
        Some("prepare") => prepare().await,
        Some("fund") => {
            let extra = arg(&args, "--then-mine").ok().map(|n| n.parse::<u32>().map_err(|e| anyhow!("--then-mine: {e}")));
            let request = match arg(&args, "--uri") {
                Ok(uri) => request_from_uri(&uri),
                Err(_) => match (arg(&args, "--address"), arg(&args, "--zats")) {
                    (Ok(a), Ok(z)) => z.parse().map_err(|e| anyhow!("--zats: {e}")).and_then(|z| request_for(&a, z)),
                    (Err(e), _) | (_, Err(e)) => Err(e),
                },
            };
            match (request, extra.transpose()) {
                (Ok(r), Ok(n)) => fund(r, n.unwrap_or(10)).await,
                (Err(e), _) | (_, Err(e)) => Err(e),
            }
        }
        Some("claim") => {
            let mut link = String::new();
            match std::io::stdin().read_to_string(&mut link) {
                Ok(_) => claim(&link).await,
                Err(e) => Err(e.into()),
            }
        }
        Some("passed-on") => match arg(&args, "--txid") {
            Ok(txid) => {
                let mut links = String::new();
                match std::io::stdin().read_to_string(&mut links) {
                    Ok(_) => passed_on(&txid, &links).await,
                    Err(e) => Err(e.into()),
                }
            }
            Err(e) => Err(e),
        },
        Some("paid") => match arg(&args, "--txid") {
            Ok(txid) => {
                let mut links = String::new();
                match std::io::stdin().read_to_string(&mut links) {
                    Ok(_) => paid(&txid, &links).await,
                    Err(e) => Err(e.into()),
                }
            }
            Err(e) => Err(e),
        },
        Some("swept") => match arg(&args, "--txid") {
            Ok(txid) => {
                let mut link = String::new();
                match std::io::stdin().read_to_string(&mut link) {
                    Ok(_) => swept(&txid, &link).await,
                    Err(e) => Err(e.into()),
                }
            }
            Err(e) => Err(e),
        },
        Some("address") => arg(&args, "--wallet")
            .and_then(|w| usk_for(&read_seed(&w)?).and_then(|u| orchard_ua(&u)))
            .map(|ua| println!("{}", json!({"address": ua}))),
        Some("mine") => match arg(&args, "--blocks").and_then(|n| n.parse::<u32>().map_err(|e| anyhow!("--blocks: {e}"))) {
            Ok(n) => mine(n, SINK).and_then(|_| tip()).map(|t| println!("{}", json!({"tip": t}))),
            Err(e) => Err(e),
        },
        Some("tip") => tip().map(|t| println!("{}", json!({"tip": t}))),
        _ => Err(anyhow!(
            "usage: zcard-regtest prepare | fund (--address <UA> --zats <n> | --uri <zip321>) [--then-mine <n>] | claim < link | passed-on --txid <id> < links | paid --txid <id> < links | swept --txid <id> < link | address --wallet <name> | mine --blocks <n> | tip"
        )),
    };
    if let Err(e) = result {
        println!("{}", json!({"step": "error", "ok": false, "detail": format!("{e:#}")}));
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zcash_protocol::consensus::{NetworkUpgrade, Parameters};

    /// The wallet's consensus parameters must equal the node's activation heights, or the wallet
    /// signs with the wrong consensus branch id near an upgrade. Reads ../zebrad.toml (no NU8)
    /// and ../zebrad-nu8.toml (NU8 at the height `run.sh` passes as `ZCARD_REGTEST_NU8`).
    fn check_toml(file: &str, nu8: Option<u32>, upgrades: usize) {
        let toml = std::fs::read_to_string(format!("{}/../{file}", env!("CARGO_MANIFEST_DIR"))).expect(file);
        let section = toml
            .split("[network.testnet_parameters.activation_heights]")
            .nth(1)
            .expect("activation_heights section")
            .split("\n[")
            .next()
            .unwrap();
        let params = params_with(nu8);
        let mut found = 0;
        for line in section.lines().map(str::trim).filter(|l| !l.starts_with('#') && l.contains('=')) {
            let (k, v) = line.split_once('=').unwrap();
            let nu = match k.trim().trim_matches('"') {
                "Canopy" => NetworkUpgrade::Canopy,
                "NU5" => NetworkUpgrade::Nu5,
                "NU6" => NetworkUpgrade::Nu6,
                "NU6.1" => NetworkUpgrade::Nu6_1,
                "NU6.2" => NetworkUpgrade::Nu6_2,
                "NU6.3" => NetworkUpgrade::Nu6_3,
                "NU7" => NetworkUpgrade::Nu7,
                "NU8" => NetworkUpgrade::Nu8,
                other => panic!("unexpected upgrade {other} in {file}"),
            };
            let h: u32 = v.trim().parse().unwrap();
            assert_eq!(params.activation_height(nu), Some(BlockHeight::from_u32(h)), "{file}: {k}");
            found += 1;
        }
        assert_eq!(found, upgrades, "{file}: every upgrade from Canopy on is pinned");
        if upgrades == 7 {
            assert_eq!(params.activation_height(NetworkUpgrade::Nu8), None, "{file}: no NU8");
        }
    }

    #[test]
    fn params_match_zebrad_toml() {
        check_toml("zebrad.toml", None, 7);
        check_toml("zebrad-nu8.toml", Some(NU8_HEIGHT), 8);
    }

    /// The height `run.sh` passes for NU8 (`ZCARD_REGTEST_NU8`).
    const NU8_HEIGHT: u32 = 8;
}
