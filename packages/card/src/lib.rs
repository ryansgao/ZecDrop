//! `zcard`: the card module of Sealed Cards (docs/FORMAT-v1.md section 1).
//!
//! A card is a ZIP 324 payment link in the format of zcash/zips PR #1460:
//!
//! ```text
//! https://gift.zodl.com/#v=1&key=<zgift bech32m>&height=<birthday>[&amount=<ZEC>][&desc=<pct>]
//! ```
//!
//! Parsing, encoding and wallet derivation are ZODL's reference implementation
//! (`liberated_payment`, vendored unchanged apart from marked additions). This file is a thin
//! facade over it: network names, randomness, the fixed `gift.zodl.com` host, the Orchard-only
//! card address with a receiver check, and serialisable results for the CLI and WASM bindings.

pub mod liberated_payment;
#[cfg(feature = "wasm")]
pub mod wasm;

use secrecy::zeroize::Zeroizing;
use serde::Serialize;
use zcash_keys::keys::UnifiedSpendingKey;
use zcash_protocol::{
    consensus::{
        BlockHeight, MAIN_NETWORK, NetworkType, NetworkUpgrade, Parameters, TEST_NETWORK,
    },
    local_consensus::LocalNetwork,
    value::Zatoshis,
};
use zip32::AccountId;

pub use liberated_payment::{Error as LinkError, LiberatedPayment, Origin};

/// The host every card link is emitted with. Zodl's paste field accepts only
/// `gift.zodl.com` and `link.vizor.cash` (project CLAUDE.md, checked 2026-12-01).
pub const HOST: &str = "https://gift.zodl.com/";

/// Errors from this crate. Messages never contain a secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// The link or key was rejected by the ZIP 324 rules.
    Link(LinkError),
    /// The network name is not one of mainnet / testnet / regtest.
    UnknownNetwork(String),
    /// The secret is not 64 hex characters.
    BadSecretHex,
    /// The amount is not a decimal ZEC value > 0 with at most 8 decimals.
    BadAmount,
    /// The OS random number generator failed.
    Rng,
    /// The derived address is not an Orchard-only Unified Address (should be impossible).
    NotOrchardOnly,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Link(e) => write!(f, "{e}"),
            Error::UnknownNetwork(n) => {
                write!(f, "unknown network `{n}` (use mainnet, testnet or regtest)")
            }
            Error::BadSecretHex => write!(f, "secret must be 64 hex characters (32 bytes)"),
            Error::BadAmount => write!(
                f,
                "amount must be decimal ZEC, greater than zero, at most 8 decimal places"
            ),
            Error::Rng => write!(f, "random number generator failed"),
            Error::NotOrchardOnly => write!(f, "derived address is not Orchard-only"),
        }
    }
}

impl std::error::Error for Error {}

impl From<LinkError> for Error {
    fn from(e: LinkError) -> Self {
        Error::Link(e)
    }
}

/// A 32-byte payment secret, wiped on drop.
pub type Secret = Zeroizing<[u8; 32]>;

/// Reads a network name: `mainnet|main|m`, `testnet|test|t`, `regtest|r` (case-insensitive).
/// The one-letter forms are the `n=` values of the sealed link (FORMAT-v1 section 2).
pub fn parse_network(name: &str) -> Result<NetworkType, Error> {
    match name.trim().to_ascii_lowercase().as_str() {
        "mainnet" | "main" | "m" => Ok(NetworkType::Main),
        "testnet" | "test" | "t" => Ok(NetworkType::Test),
        "regtest" | "r" => Ok(NetworkType::Regtest),
        _ => Err(Error::UnknownNetwork(name.to_owned())),
    }
}

/// `mainnet`, `testnet` or `regtest`.
pub fn network_name(network: NetworkType) -> &'static str {
    match network {
        NetworkType::Main => "mainnet",
        NetworkType::Test => "testnet",
        NetworkType::Regtest => "regtest",
    }
}

/// `m`, `t` or `r`: the sealed link's `n=` value (FORMAT-v1 section 2).
pub fn network_letter(network: NetworkType) -> &'static str {
    match network {
        NetworkType::Main => "m",
        NetworkType::Test => "t",
        NetworkType::Regtest => "r",
    }
}

/// Consensus parameters for a network type. Key derivation and address encoding only use
/// the network type (coin type and HRPs); regtest activation heights are therefore
/// placeholders (everything at height 1), not a statement about any regtest node.
#[derive(Clone)]
enum Params {
    Main,
    Test,
    Regtest(LocalNetwork),
}

impl Params {
    fn new(network: NetworkType) -> Self {
        match network {
            NetworkType::Main => Params::Main,
            NetworkType::Test => Params::Test,
            NetworkType::Regtest => {
                let h = Some(BlockHeight::from_u32(1));
                Params::Regtest(LocalNetwork {
                    overwinter: h,
                    sapling: h,
                    blossom: h,
                    heartwood: h,
                    canopy: h,
                    nu5: h,
                    nu6: h,
                    nu6_1: h,
                    nu6_2: h,
                    nu6_3: h,
                    nu7: h,
                    nu8: h,
                })
            }
        }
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
            Params::Main => MAIN_NETWORK.activation_height(nu),
            Params::Test => TEST_NETWORK.activation_height(nu),
            Params::Regtest(local) => local.activation_height(nu),
        }
    }
}

/// 32 fresh random bytes from the OS (in the browser: `crypto.getRandomValues`).
pub fn new_secret() -> Result<Secret, Error> {
    let mut secret = Zeroizing::new([0u8; 32]);
    getrandom::getrandom(secret.as_mut_slice()).map_err(|_| Error::Rng)?;
    Ok(secret)
}

/// Reads a secret from 64 hex characters (either case).
pub fn secret_from_hex(text: &str) -> Result<Secret, Error> {
    let text = Zeroizing::new(text.trim().to_owned());
    let mut secret = Zeroizing::new([0u8; 32]);
    hex::decode_to_slice(text.as_bytes(), secret.as_mut_slice()).map_err(|_| Error::BadSecretHex)?;
    Ok(secret)
}

/// Lower-case hex of a secret, wiped on drop.
pub fn secret_to_hex(secret: &[u8; 32]) -> Zeroizing<String> {
    Zeroizing::new(hex::encode(secret))
}

/// Encodes a secret as the `zgift` / `zgifttest` / `zgiftregtest` Bech32m key.
pub fn encode_key(secret: &[u8; 32], network: NetworkType) -> Zeroizing<String> {
    liberated_payment::encode_key(network, secret).expect("32 bytes always fit a Bech32m string")
}

/// Decodes a Bech32m key into its network and secret, with every ZIP 324 check
/// (Bech32m checksum, 32 bytes, zero padding, no mixed case, known HRP).
pub fn decode_key(key: &str) -> Result<(NetworkType, Secret), Error> {
    Ok(liberated_payment::decode_key(key.trim())?)
}

/// The card wallet's Unified Address: ZIP 32 account 0 of BIP39(entropy = secret) with an
/// empty passphrase, Orchard receiver only, default (first valid = index 0) diversifier.
/// Ironwood shares the Orchard receiver (zcash_keys 0.17.0 `src/address.rs`
/// `can_receive_as`), so this address receives Ironwood-pool funds after NU6.3.
pub fn card_address(secret: &[u8; 32], network: NetworkType) -> Result<String, Error> {
    let params = Params::new(network);
    let payment = LiberatedPayment::new(
        network,
        secret,
        liberated_payment::min_birthday_height(network),
        None,
        None,
    )?;
    let address = payment.funding_address(&params)?;
    // Defence in depth: refuse to hand out anything but an Orchard-only UA.
    if receivers(&address, network)? != ["orchard"] {
        return Err(Error::NotOrchardOnly);
    }
    Ok(address)
}

/// The receiver kinds (`orchard`, `sapling`, `p2pkh`, `p2sh`, `unknown`) of a Unified Address
/// string, in preference order, read with zcash_address's raw ZIP 316 decoder (independent of
/// which pools this crate is compiled for). Fails if the address is not a UA for `network`.
/// Used to prove the card address has no transparent receiver.
pub fn receivers(address: &str, network: NetworkType) -> Result<Vec<&'static str>, Error> {
    use zcash_address::unified::{self, Container, Encoding, Receiver};
    let (decoded_network, _revision, ua) =
        unified::Address::decode(address).map_err(|_| Error::NotOrchardOnly)?;
    if decoded_network != network {
        return Err(Error::Link(LinkError::NetworkMismatch));
    }
    Ok(ua
        .items()
        .iter()
        .map(|item| match item {
            Receiver::Orchard(_) => "orchard",
            Receiver::Sapling(_) => "sapling",
            Receiver::P2pkh(_) => "p2pkh",
            Receiver::P2sh(_) => "p2sh",
            Receiver::PqP2sh(_) => "pq-p2sh",
            Receiver::Unknown { .. } => "unknown",
        })
        .collect())
}

/// Builds the card link on `https://gift.zodl.com/`. `amount` is decimal ZEC (advisory);
/// `desc` is plain text (advisory, ≤ 512 bytes, must survive ZIP 324 sanitisation unchanged).
/// `height` must be at or above the network's NU5 activation (regtest: 1).
pub fn to_link(
    secret: &[u8; 32],
    network: NetworkType,
    height: u32,
    amount: Option<&str>,
    desc: Option<&str>,
) -> Result<Zeroizing<String>, Error> {
    let amount = amount.map(parse_amount).transpose()?;
    let payment = LiberatedPayment::new(
        network,
        secret,
        BlockHeight::from_u32(height),
        amount,
        desc.map(str::to_owned),
    )?;
    Ok(Zeroizing::new(payment.to_link(HOST)?))
}

/// Parses a decimal ZEC amount with the link's `amount` grammar.
pub fn parse_amount(text: &str) -> Result<Zatoshis, Error> {
    liberated_payment::parse_zec_amount(text.trim()).ok_or(Error::BadAmount)
}

/// Everything a card is, as returned by [`new_card`], [`make_card`] and [`parse_link`].
/// Contains the secret: treat the whole value as secret.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardInfo {
    /// Which encoding the link was read from: `v1`, or `legacy-v1|v2|v3` (Vizor formats).
    pub origin: &'static str,
    /// `mainnet` / `testnet` / `regtest`.
    pub network: &'static str,
    /// The sealed link's `n=` letter: `m` / `t` / `r`.
    pub n: &'static str,
    /// The 32-byte payment secret, lower-case hex. `None` for legacy phrase-only links.
    pub secret_hex: Option<String>,
    /// The Bech32m key. `None` for legacy links whose entropy is not 32 bytes.
    pub key: Option<String>,
    /// Birthday height (scan start).
    pub height: u32,
    /// Advisory amount, decimal ZEC, as the link states it.
    pub amount: Option<String>,
    /// Advisory amount in zatoshis.
    pub amount_zats: Option<u64>,
    /// Advisory description, sanitised.
    pub desc: Option<String>,
    /// Orchard-only Unified Address of the card wallet (fund this; lands in Ironwood after NU6.3).
    pub address: String,
    /// Receiver kinds of `address` (always `["orchard"]`).
    pub receivers: Vec<&'static str>,
    /// The canonical `https://gift.zodl.com/#v=1&…` link. `None` for legacy links that cannot
    /// be re-emitted as `v=1` (phrase-only, or entropy shorter than 32 bytes).
    pub link: Option<String>,
    /// Funding should add this to the face value so the claim fee does not eat it (ZIP 324).
    pub fee_reserve_zats: u64,
}

/// Mints a new card: fresh random secret, link on gift.zodl.com, card address.
pub fn new_card(
    network: NetworkType,
    height: u32,
    amount: Option<&str>,
    desc: Option<&str>,
) -> Result<CardInfo, Error> {
    let secret = new_secret()?;
    make_card(&secret, network, height, amount, desc)
}

/// The card for a known secret (deterministic: same inputs, same link and address).
pub fn make_card(
    secret: &[u8; 32],
    network: NetworkType,
    height: u32,
    amount: Option<&str>,
    desc: Option<&str>,
) -> Result<CardInfo, Error> {
    let link = to_link(secret, network, height, amount, desc)?;
    parse_link(&link)
}

/// Parses any ZIP 324 link (any `https` host, `v=1` or the legacy Vizor forms), derives the
/// card address, and re-emits it on gift.zodl.com when possible.
pub fn parse_link(link: &str) -> Result<CardInfo, Error> {
    let payment = LiberatedPayment::parse(link)?;
    let network = payment.network();
    let params = Params::new(network);
    let address = payment.funding_address(&params)?;
    let receivers = receivers(&address, network)?;
    if receivers != ["orchard"] {
        return Err(Error::NotOrchardOnly);
    }
    let entropy32: Option<Secret> = payment.entropy().and_then(|e| {
        <[u8; 32]>::try_from(e).ok().map(Zeroizing::new)
    });
    let height = u32::from(payment.birthday_height());
    let canonical = match (&entropy32, payment.origin()) {
        (Some(secret), _) => Some(
            to_link(
                secret,
                network,
                height,
                payment
                    .amount()
                    .map(liberated_payment::format_zec_amount)
                    .as_deref(),
                payment.description(),
            )?
            .to_string(),
        ),
        _ => None,
    };
    Ok(CardInfo {
        origin: payment.origin().as_str(),
        network: network_name(network),
        n: network_letter(network),
        secret_hex: entropy32.as_ref().map(|s| secret_to_hex(s).to_string()),
        key: entropy32.as_ref().map(|s| encode_key(s, network).to_string()),
        height,
        amount: payment.amount().map(liberated_payment::format_zec_amount),
        amount_zats: payment.amount().map(Zatoshis::into_u64),
        desc: payment.description().map(str::to_owned),
        address,
        receivers,
        link: canonical,
        fee_reserve_zats: liberated_payment::CLAIM_FEE_RESERVE.into_u64(),
    })
}

/// The card address and its receiver list, for a secret.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressInfo {
    pub network: &'static str,
    pub address: String,
    pub receivers: Vec<&'static str>,
}

/// [`card_address`] plus its receiver list.
pub fn address_info(secret: &[u8; 32], network: NetworkType) -> Result<AddressInfo, Error> {
    let address = card_address(secret, network)?;
    Ok(AddressInfo {
        network: network_name(network),
        receivers: receivers(&address, network)?,
        address,
    })
}

/// The BIP 39 seed of a card wallet (24-word mnemonic of the secret, empty passphrase).
/// Exposed for tests and for wallets that restore the card as an ordinary wallet.
pub fn card_seed(secret: &[u8; 32]) -> Result<Zeroizing<[u8; 64]>, Error> {
    Ok(LiberatedPayment::new(
        NetworkType::Main,
        secret,
        liberated_payment::min_birthday_height(NetworkType::Main),
        None,
        None,
    )?
    .seed()?)
}

/// The card wallet's spending key (ZIP 32 account 0). Exposed for the claim side.
pub fn card_spending_key(
    secret: &[u8; 32],
    network: NetworkType,
) -> Result<UnifiedSpendingKey, Error> {
    let seed = card_seed(secret)?;
    UnifiedSpendingKey::from_seed(&Params::new(network), seed.as_slice(), AccountId::ZERO)
        .map_err(|_| Error::Link(LinkError::KeyDerivation))
}
