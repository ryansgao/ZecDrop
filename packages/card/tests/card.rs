//! Tests of the zcard facade (src/lib.rs). The ZIP 324 parser/encoder itself is covered by the
//! upstream ZODL tests vendored in src/liberated_payment.rs (`cargo test --lib`).
//!
//! Vectors cited below come from zodl-inc/zodl-swift-wallet-sdk tag 8.0.0,
//! rust/src/liberated_payment.rs, tests `link_encoding_is_unchanged` (L907-939 upstream),
//! `reads_legacy_v3` (L831, L1361-1382) and `derivation_vector` (L1327-1338). ZIP 324 PR #1460
//! (pacu/zips@b8c30fc) has no published vectors yet ("TODO: add the actual vectors").

use zcard::{
    HOST, LinkError, card_address, decode_key, encode_key, liberated_payment, make_card,
    new_card, new_secret, parse_link, parse_network, receivers, secret_from_hex, secret_to_hex,
    to_link,
};
use zcash_address::unified::{self, Encoding};
use zcash_protocol::consensus::{NetworkType, TEST_NETWORK};

const NETWORKS: [NetworkType; 3] = [NetworkType::Main, NetworkType::Test, NetworkType::Regtest];

fn hrp(network: NetworkType) -> &'static str {
    match network {
        NetworkType::Main => "zgift",
        NetworkType::Test => "zgifttest",
        NetworkType::Regtest => "zgiftregtest",
    }
}

fn ua_prefix(network: NetworkType) -> &'static str {
    match network {
        NetworkType::Main => "u1",
        NetworkType::Test => "utest1",
        NetworkType::Regtest => "uregtest1",
    }
}

fn floor(network: NetworkType) -> u32 {
    u32::from(liberated_payment::min_birthday_height(network))
}

// ---------------------------------------------------------------------------------------------
// Upstream vectors (ZODL SDK 8.0.0), re-run through the facade with our fixed host.

/// SDK `link_encoding_is_unchanged`, first case: secret 0xA5 x 32, mainnet. The upstream link
/// is on `https://example.com/`; ours is byte-identical apart from the host.
#[test]
fn sdk_vector_mainnet_link() {
    let link = to_link(
        &[0xA5; 32],
        NetworkType::Main,
        3_500_000,
        Some("1.5"),
        Some("Hi from Zcash! \u{1F6E1}\u{FE0F} 100% ~_.-+/"),
    )
    .unwrap();
    assert_eq!(
        link.as_str(),
        "https://gift.zodl.com/#v=1&key=zgift15kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kjsuax7hg&height=3500000&amount=1.5&desc=Hi%20from%20Zcash%21%20%F0%9F%9B%A1%EF%B8%8F%20100%25%20~_.-%2B%2F"
    );
}

/// SDK `link_encoding_is_unchanged`, second case: a testnet secret derived from seed [7; 32]
/// at index 5. Pins the key AND the Orchard-only funding address.
#[test]
fn sdk_vector_testnet_key_and_address() {
    let secret = liberated_payment::derive_payment_secret(&TEST_NETWORK, &[7; 32], 5).unwrap();
    let link = to_link(&secret, NetworkType::Test, 4_000_000, Some("0.1234"), Some("Hi from Zcash!"))
        .unwrap();
    assert_eq!(
        link.as_str(),
        "https://gift.zodl.com/#v=1&key=zgifttest1xzr6q9crzm5zzl6ge2m5ym4wc74ajl96hc6qqy0sh9xhwgvxjfrqlnz3au&height=4000000&amount=0.1234&desc=Hi%20from%20Zcash%21"
    );
    let address = card_address(&secret, NetworkType::Test).unwrap();
    assert_eq!(
        address,
        "utest1t2mdpt5zzhunczjk2cggyz8wt7hh09h9a3rmfmatcgntfmg5kyknca2k3d28val00rs93larmf6yp5ycxwqnrvl5h973efddjs88hggf"
    );
    assert_eq!(receivers(&address, NetworkType::Test).unwrap(), ["orchard"]);
}

/// SDK `derivation_vector` (seed-derived minting, ZIP 32 registered derivation).
#[test]
fn sdk_vector_seed_derived_secrets() {
    use zcash_protocol::consensus::MAIN_NETWORK;
    let seed = [0u8; 32];
    assert_eq!(
        hex::encode(*liberated_payment::derive_payment_secret(&MAIN_NETWORK, &seed, 0).unwrap()),
        "e3d460242ab6029c0665a900cc8622665ed37e8cd10ae5cf6d2a67be86690792"
    );
    assert_eq!(
        hex::encode(*liberated_payment::derive_payment_secret(&TEST_NETWORK, &seed, 1).unwrap()),
        "5c7eeb4332d0d1797b0f25ed998d00779ea692cec9db8741ba20f9c7b383a21a"
    );
}

/// SDK legacy `v3` vector (Vizor format, 32 zero bytes of entropy): we read it and re-emit it
/// as a `v=1` link on gift.zodl.com that derives the same wallet.
#[test]
fn sdk_vector_legacy_v3_is_reemitted_on_gift_zodl() {
    const LEGACY_V3: &str = "https://legacy.example/payment-links/open#v3=WyJtYWluIiwiQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQSIsMzQ4MzE0MSwiMTAwMDAwMCIsImtuaWdodE1hZ2ljIiwxMS4xNzQ3LCJJdCdzIGEgZ3JlYXQgZGF5IHRvIHNoaWVsZCB5b3VyIFpFQyDwn5uh77iPIl0";
    let card = parse_link(LEGACY_V3).unwrap();
    assert_eq!(card.origin, "legacy-v3");
    assert_eq!(card.network, "mainnet");
    assert_eq!(card.height, 3_483_141);
    assert_eq!(card.amount_zats, Some(1_000_000));
    assert_eq!(card.amount.as_deref(), Some("0.01"));
    assert_eq!(card.secret_hex.as_deref(), Some(&"00".repeat(32)[..]));
    let link = card.link.clone().unwrap();
    assert!(link.starts_with("https://gift.zodl.com/#v=1&key=zgift1qqqqqqqq"));
    let again = parse_link(&link).unwrap();
    assert_eq!(again.origin, "v1");
    assert_eq!(again.address, card.address);
    assert_eq!(again.desc, card.desc);
}

// ---------------------------------------------------------------------------------------------
// Independent cross-check of the derivation path, not through zcash_keys.

/// BIP39(entropy) -> seed (empty passphrase) -> orchard ZIP 32 m/32'/coin'/0' -> diversifier
/// index 0 -> UA with that one receiver, assembled by hand with orchard + zcash_address. Must
/// equal what `card_address` (zcash_keys `default_address(ORCHARD)`) produces.
#[test]
fn card_address_matches_direct_orchard_derivation() {
    use bip0039::{English, Mnemonic};
    use orchard::keys::{FullViewingKey, Scope, SpendingKey};
    use zcash_address::unified::{Address, Receiver, Revision};
    use zip32::AccountId;

    for network in NETWORKS {
        for fill in [0u8, 1, 0xA5, 0xFF] {
            let secret = [fill; 32];
            let mnemonic = Mnemonic::<English>::from_entropy(secret.to_vec()).unwrap();
            assert_eq!(mnemonic.phrase().split(' ').count(), 24);
            let seed = mnemonic.to_seed("");
            assert_eq!(seed, *zcard::card_seed(&secret).unwrap());
            let coin_type = if network == NetworkType::Main { 133 } else { 1 };
            let sk = SpendingKey::from_zip32_seed(&seed, coin_type, AccountId::ZERO).unwrap();
            let fvk = FullViewingKey::from(&sk);
            let addr = fvk.address_at(0u32, Scope::External);
            let ua = Address::try_from_items(
                Revision::R0,
                vec![unified::Uitem::Data(Receiver::Orchard(addr.to_raw_address_bytes()))],
            )
            .unwrap();
            assert_eq!(
                ua.encode(&network),
                card_address(&secret, network).unwrap(),
                "{network:?} {fill:#x}"
            );
        }
    }
}

/// The well-known BIP 39 vector: entropy 0x00 x 32 is "abandon" x 23 + "art".
#[test]
fn bip39_mnemonic_of_zero_secret() {
    use bip0039::{English, Mnemonic};
    let mnemonic = Mnemonic::<English>::from_entropy(vec![0u8; 32]).unwrap();
    assert_eq!(mnemonic.phrase(), format!("{} art", ["abandon"; 23].join(" ")));
    // BIP 39 reference vector with passphrase "TREZOR" (trezor/python-mnemonic vectors.json).
    assert_eq!(
        hex::encode(mnemonic.to_seed("TREZOR")),
        "bda85446c68413707090a52022edd26a1c9462295029f2e60cd7c4f2bbd3097170af7a4d73245cafa9c3cca8d561a7c3de6f5d4a10be8ed2a5e608d68f92fcc8"
    );
}

// ---------------------------------------------------------------------------------------------
// Keys and HRPs.

#[test]
fn key_round_trip_and_hrp_per_network() {
    for network in NETWORKS {
        for _ in 0..20 {
            let secret = new_secret().unwrap();
            let key = encode_key(&secret, network);
            assert!(key.starts_with(&format!("{}1", hrp(network))), "{}", key.as_str());
            assert_eq!(key.len(), hrp(network).len() + 1 + 52 + 6);
            assert_eq!(key.to_lowercase(), *key, "producers emit lower case");
            let (decoded_network, decoded) = decode_key(&key).unwrap();
            assert_eq!(decoded_network, network);
            assert_eq!(*decoded, *secret);
            // All upper case is accepted (QR alphanumeric mode).
            let (n2, d2) = decode_key(&key.to_uppercase()).unwrap();
            assert_eq!((n2, *d2), (network, *secret));
        }
    }
}

#[test]
fn key_rejections() {
    use bech32::{Bech32, Bech32m, Hrp};
    let hrp = Hrp::parse_unchecked("zgift");
    // Bech32 (non-m) checksum.
    let bech32 = bech32::encode::<Bech32>(hrp, &[1; 32]).unwrap();
    assert_eq!(decode_key(&bech32).unwrap_err(), LinkError::InvalidField("key").into());
    // 31 and 33 bytes.
    for len in [31, 33] {
        let key = bech32::encode::<Bech32m>(hrp, &vec![1; len]).unwrap();
        assert!(decode_key(&key).is_err(), "{len}");
    }
    // Mixed case.
    let key = encode_key(&[1; 32], NetworkType::Main);
    let mixed = format!("ZGIFT{}", &key[5..]);
    assert!(decode_key(&mixed).is_err());
    // Unknown HRP.
    let other = bech32::encode::<Bech32m>(Hrp::parse_unchecked("zcard"), &[1; 32]).unwrap();
    assert_eq!(decode_key(&other).unwrap_err(), LinkError::UnsupportedNetwork.into());
}

#[test]
fn secrets_are_random_and_hex_round_trips() {
    let a = new_secret().unwrap();
    let b = new_secret().unwrap();
    assert_ne!(*a, *b);
    assert_ne!(*a, [0u8; 32]);
    let hex = secret_to_hex(&a);
    assert_eq!(hex.len(), 64);
    assert_eq!(*secret_from_hex(&hex).unwrap(), *a);
    assert_eq!(*secret_from_hex(&hex.to_uppercase()).unwrap(), *a);
    assert!(secret_from_hex(&hex[..62]).is_err());
    assert!(secret_from_hex(&format!("{}zz", &hex[..62])).is_err());
}

// ---------------------------------------------------------------------------------------------
// The card address: Orchard receiver only, never transparent.

#[test]
fn card_address_is_orchard_only_on_every_network() {
    for network in NETWORKS {
        for _ in 0..25 {
            let secret = new_secret().unwrap();
            let address = card_address(&secret, network).unwrap();
            assert!(address.starts_with(ua_prefix(network)), "{address}");
            let kinds = receivers(&address, network).unwrap();
            assert_eq!(kinds, ["orchard"]);
            assert!(!kinds.iter().any(|k| *k == "p2pkh" || *k == "p2sh"));
            // Raw ZIP 316 decode agrees: one item, Orchard, R0 encoding, right network.
            let (n, revision, ua) = unified::Address::decode(&address).unwrap();
            assert_eq!(n, network);
            assert_eq!(revision, unified::Revision::R0);
            use zcash_address::unified::Container;
            assert_eq!(ua.items().len(), 1);
            assert!(matches!(ua.items()[0], unified::Receiver::Orchard(_)));
            // Deterministic.
            assert_eq!(card_address(&secret, network).unwrap(), address);
        }
    }
}

#[test]
fn receiver_check_flags_transparent() {
    // A UA with an Orchard and a P2PKH receiver must be reported as such.
    use zcash_address::unified::{Address, Receiver, Revision, Uitem};
    let orchard = {
        use orchard::keys::{FullViewingKey, Scope, SpendingKey};
        let sk = SpendingKey::from_zip32_seed(&[9; 32], 133, zip32::AccountId::ZERO).unwrap();
        FullViewingKey::from(&sk).address_at(0u32, Scope::External).to_raw_address_bytes()
    };
    let ua = Address::try_from_items(
        Revision::R0,
        vec![Uitem::Data(Receiver::Orchard(orchard)), Uitem::Data(Receiver::P2pkh([7; 20]))],
    )
    .unwrap()
    .encode(&NetworkType::Main);
    assert_eq!(receivers(&ua, NetworkType::Main).unwrap(), ["orchard", "p2pkh"]);
    assert!(receivers(&ua, NetworkType::Test).is_err(), "wrong network");
}

#[test]
fn coin_type_separates_mainnet_from_testnet() {
    let secret = [3u8; 32];
    let main = card_address(&secret, NetworkType::Main).unwrap();
    let test = card_address(&secret, NetworkType::Test).unwrap();
    let reg = card_address(&secret, NetworkType::Regtest).unwrap();
    let raw = |a: &str| {
        use zcash_address::unified::Container;
        match &unified::Address::decode(a).unwrap().2.items()[0] {
            unified::Receiver::Orchard(bytes) => *bytes,
            _ => unreachable!(),
        }
    };
    // coin_type 133 vs 1: different keys.
    assert_ne!(raw(&main), raw(&test));
    // Testnet and regtest share coin_type 1 (ZIP 324): same receiver, different HRP.
    assert_eq!(raw(&test), raw(&reg));
    assert_ne!(test, reg);
}

// ---------------------------------------------------------------------------------------------
// Links.

#[test]
fn link_round_trip_on_every_network() {
    for network in NETWORKS {
        let height = floor(network) + 123_456;
        let card = new_card(network, height, Some("0.5"), Some("gm from zcard ☕")).unwrap();
        let link = card.link.clone().unwrap();
        assert!(
            link.starts_with(&format!("https://gift.zodl.com/#v=1&key={}1", hrp(network))),
            "{link}"
        );
        assert!(link.ends_with(&format!("&height={height}&amount=0.5&desc=gm%20from%20zcard%20%E2%98%95")));
        assert!(!link.contains('?'), "no query component");
        let parsed = parse_link(&link).unwrap();
        assert_eq!(parsed.origin, "v1");
        assert_eq!(parsed.network, zcard::network_name(network));
        assert_eq!(parsed.n, zcard::network_letter(network));
        assert_eq!(parsed.secret_hex, card.secret_hex);
        assert_eq!(parsed.key, card.key);
        assert_eq!(parsed.height, height);
        assert_eq!(parsed.amount.as_deref(), Some("0.5"));
        assert_eq!(parsed.amount_zats, Some(50_000_000));
        assert_eq!(parsed.desc.as_deref(), Some("gm from zcard ☕"));
        assert_eq!(parsed.address, card.address);
        assert_eq!(parsed.receivers, ["orchard"]);
        assert_eq!(parsed.link.as_deref(), Some(link.as_str()));
        assert_eq!(parsed.fee_reserve_zats, 10_000);
    }
}

#[test]
fn minimal_link_and_field_order() {
    let card = make_card(&[1; 32], NetworkType::Test, 3_000_000, None, None).unwrap();
    let link = card.link.unwrap();
    let fragment = link.split_once('#').unwrap().1;
    let names: Vec<_> = fragment.split('&').map(|p| p.split('=').next().unwrap()).collect();
    assert_eq!(names, ["v", "key", "height"]);
    assert_eq!(card.amount, None);
    assert_eq!(card.desc, None);
}

#[test]
fn other_hosts_are_read_and_reemitted_on_gift_zodl() {
    let card = make_card(&[4; 32], NetworkType::Main, 3_600_000, Some("2"), None).unwrap();
    let link = card.link.clone().unwrap();
    for host in ["https://link.vizor.cash/", "HTTPS://Example.org/claim", "https://gift.zodl.com"] {
        let moved = link.replacen(HOST, host, 1);
        let parsed = parse_link(&moved).unwrap();
        assert_eq!(parsed.link.as_deref(), Some(link.as_str()), "{host}");
        assert_eq!(parsed.address, card.address);
    }
    // Pasted with surrounding whitespace.
    assert!(parse_link(&format!("  {link}\n")).is_ok());
}

#[test]
fn producer_rejections() {
    let s = [5u8; 32];
    // Height below NU5 (mainnet 1,687,104; testnet 1,842,420; regtest 1).
    assert_eq!(floor(NetworkType::Main), 1_687_104);
    assert_eq!(floor(NetworkType::Test), 1_842_420);
    assert_eq!(floor(NetworkType::Regtest), 1);
    for network in NETWORKS {
        assert!(to_link(&s, network, floor(network) - 1, None, None).is_err());
        assert!(to_link(&s, network, floor(network), None, None).is_ok());
    }
    // Bad amounts.
    for amount in ["0", "1.", ".5", "-1", "0.123456789", "abc", "21000001"] {
        assert!(to_link(&s, NetworkType::Main, 3_600_000, Some(amount), None).is_err(), "{amount}");
    }
    // Descriptions that ZIP 324 sanitisation would change, blank, or too long.
    let long = "a".repeat(513);
    for desc in ["", "  ", "line\nbreak", "a\u{202E}b", long.as_str()] {
        assert!(to_link(&s, NetworkType::Main, 3_600_000, None, Some(desc)).is_err(), "{desc:?}");
    }
}

#[test]
fn consumer_rejections() {
    let link = make_card(&[6; 32], NetworkType::Main, 3_600_000, None, None).unwrap().link.unwrap();
    let base_key = link.split("&height").next().unwrap();
    for bad in [
        link.replace("v=1", "v=2"),
        link.replace("https://", "http://"),
        format!("{base_key}&height=0"),
        format!("{base_key}&height=03600000"),
        format!("{base_key}&height=1687103"),
        format!("{link}&height=3600001"),
        link.split_once('#').unwrap().1.to_owned(),
    ] {
        assert!(parse_link(&bad).is_err(), "{bad}");
    }
    // Advisory fields that are malformed are dropped, not fatal.
    let parsed = parse_link(&format!("{link}&amount=0&desc=%ZZ")).unwrap();
    assert_eq!(parsed.amount, None);
    assert_eq!(parsed.desc, None);
}

#[test]
fn network_names() {
    for (name, network) in [
        ("mainnet", NetworkType::Main),
        ("m", NetworkType::Main),
        ("Main", NetworkType::Main),
        ("testnet", NetworkType::Test),
        ("t", NetworkType::Test),
        ("regtest", NetworkType::Regtest),
        ("r", NetworkType::Regtest),
    ] {
        assert_eq!(parse_network(name).unwrap(), network, "{name}");
    }
    assert!(parse_network("signet").is_err());
}
