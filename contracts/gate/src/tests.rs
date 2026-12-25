//! Unit tests on near-sdk's mocked blockchain (real host functions for ed25519_verify, mocked chain).
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use near_sdk::mock::MockAction;
use near_sdk::test_utils::{get_created_receipts, VMContextBuilder};
use near_sdk::testing_env;

const SIGNER: &str = "v1.signer-prod.testnet";
const NOW_S: u64 = 1_796_000_000; // block time used by the tests (2026-12)
// A real identity from the seal: identityString('1234', 0x00..0f, 't')-shaped, 64 lowercase hex.
const IDENTITY: &str = "zcard:v1:t:x:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn attestor() -> SigningKey {
    SigningKey::from_bytes(&[7u8; 32])
}

fn app_pk() -> [u8; 144] {
    let mut pk = [0u8; 144];
    for (i, b) in pk.iter_mut().enumerate() {
        *b = i as u8;
    }
    pk
}

fn set_context(prepaid_tgas: u64) {
    set_context_from("relayer.testnet", prepaid_tgas);
}

fn set_context_from(predecessor: &str, prepaid_tgas: u64) {
    let ctx = VMContextBuilder::new()
        .current_account_id("gate.testnet".parse().unwrap())
        .predecessor_account_id(predecessor.parse().unwrap())
        .block_timestamp(NOW_S * 1_000_000_000)
        .prepaid_gas(Gas::from_tgas(prepaid_tgas))
        .build();
    testing_env!(ctx);
}

fn gate() -> Gate {
    // Initialised by the gate account itself (deploy + init in one transaction), then called by the relayer.
    set_context_from("gate.testnet", 300);
    let g = Gate::new(hex::encode(attestor().verifying_key().to_bytes()), SIGNER.parse().unwrap(), 2, "t".into());
    set_context(300);
    g
}

fn sign(tag: &[u8], identity: &str, pk: &[u8; 144], expiry: u64, key: &SigningKey) -> String {
    let mut m = Vec::new();
    m.extend_from_slice(tag);
    m.extend_from_slice(identity.as_bytes());
    m.extend_from_slice(pk);
    m.extend_from_slice(&expiry.to_be_bytes());
    hex::encode(key.sign(&m).to_bytes())
}

fn good_sig(expiry: u64) -> String {
    sign(ATTEST_TAG, IDENTITY, &app_pk(), expiry, &attestor())
}

#[test]
fn config_reports_init_values() {
    let g = gate();
    let c = g.config();
    assert_eq!(c.attestor_public_key, hex::encode(attestor().verifying_key().to_bytes()));
    assert_eq!(c.signer.as_str(), SIGNER);
    assert_eq!(c.domain_id, 2);
    assert_eq!(c.network, "t");
    assert_eq!(c.attest_tag, "zcard-attest-v1:real");
    assert_eq!(c.max_expiry_ahead_s, 600);
}

#[test]
fn attestation_message_layout() {
    let m = attestation_message(IDENTITY, &app_pk(), 0x0102030405);
    assert_eq!(m.len(), 21 + 77 + 144 + 8);
    assert_eq!(&m[..21], b"zcard-attest-v1:real\0");
    assert_eq!(&m[21..98], IDENTITY.as_bytes());
    assert_eq!(&m[98..242], &app_pk()[..]);
    assert_eq!(&m[242..], &[0, 0, 0, 1, 2, 3, 4, 5]);
}

#[test]
fn claim_with_valid_attestation_calls_the_signer() {
    let g = gate();
    let expiry = NOW_S + 300;
    let _ = g.claim(IDENTITY.into(), expiry, good_sig(expiry), hex::encode(app_pk()));
    let receipts = get_created_receipts();
    assert_eq!(receipts.len(), 1);
    let r = &receipts[0];
    assert_eq!(r.receiver_id.as_str(), SIGNER);
    assert_eq!(r.actions.len(), 1);
    match &r.actions[0] {
        MockAction::FunctionCallWeight { method_name, args, attached_deposit, prepaid_gas, gas_weight, .. } => {
            assert_eq!(method_name, b"request_app_private_key");
            assert_eq!(*attached_deposit, NearToken::from_yoctonear(1));
            assert_eq!(*prepaid_gas, Gas::from_tgas(15));
            assert_eq!(gas_weight.0, 1);
            let v: near_sdk::serde_json::Value = near_sdk::serde_json::from_slice(args).unwrap();
            let pk = app_pk();
            let expected = near_sdk::serde_json::json!({
                "request": {
                    "derivation_path": IDENTITY,
                    "app_public_key": { "AppPublicKeyPV": {
                        "pk1": format!("bls12381g1:{}", bs58::encode(&pk[..48]).into_string()),
                        "pk2": format!("bls12381g2:{}", bs58::encode(&pk[48..]).into_string()),
                    } },
                    "domain_id": 2,
                }
            });
            assert_eq!(v, expected);
        }
        other => panic!("unexpected action {other:?}"),
    }
}

#[test]
fn expiry_at_the_limit_is_accepted() {
    let g = gate();
    let expiry = NOW_S + 600;
    let _ = g.claim(IDENTITY.into(), expiry, good_sig(expiry), hex::encode(app_pk()));
    assert_eq!(get_created_receipts().len(), 1);
}

#[test]
#[should_panic(expected = "attestation expired")]
fn expired_attestation_is_refused() {
    let g = gate();
    let _ = g.claim(IDENTITY.into(), NOW_S, good_sig(NOW_S), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "attestation expiry too far ahead")]
fn expiry_too_far_ahead_is_refused() {
    let g = gate();
    let e = NOW_S + 601;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn signature_over_other_expiry_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e + 1), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn signature_over_other_app_key_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let mut other = app_pk();
    other[143] ^= 1;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e), hex::encode(other));
}

#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn signature_over_other_identity_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let other = IDENTITY.replace("0123", "4567");
    let _ = g.claim(other, e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn mock_mode_attestation_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let sig = sign(b"zcard-attest-v1:mock\0", IDENTITY, &app_pk(), e, &attestor());
    let _ = g.claim(IDENTITY.into(), e, sig, hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn other_signing_key_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let sig = sign(ATTEST_TAG, IDENTITY, &app_pk(), e, &SigningKey::from_bytes(&[8u8; 32]));
    let _ = g.claim(IDENTITY.into(), e, sig, hex::encode(app_pk()));
}

/// FORMAT-v1 rev 10: a Discord account's identity (tag `d`) is claimed like an X one.
#[test]
fn discord_identity_is_accepted() {
    let g = gate();
    let e = NOW_S + 300;
    let id = IDENTITY.replace(":x:", ":d:");
    let sig = sign(ATTEST_TAG, &id, &app_pk(), e, &attestor());
    let _ = g.claim(id, e, sig, hex::encode(app_pk()));
}

/// An X attestation cannot be replayed as the Discord account with the same hash: the tag is in the signed bytes.
#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn x_attestation_does_not_open_the_discord_identity() {
    let g = gate();
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.replace(":x:", ":d:"), e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "identity must be zcard:v1:t:<x|d>:<64 lowercase hex>")]
fn other_platform_tags_are_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let id = IDENTITY.replace(":x:", ":g:");
    let sig = sign(ATTEST_TAG, &id, &app_pk(), e, &attestor());
    let _ = g.claim(id, e, sig, hex::encode(app_pk()));
}

/// 77 bytes, but a two-byte character sits where the hash starts: refused with the same message, no slicing panic.
#[test]
#[should_panic(expected = "identity must be zcard:v1:t:<x|d>:<64 lowercase hex>")]
fn non_ascii_identity_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let id = IDENTITY.replace("t:x:01", "t:x:\u{e9}");
    let _ = g.claim(id, e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "identity must be zcard:v1:t:<x|d>:<64 lowercase hex>")]
fn mainnet_identity_on_testnet_gate_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let id = IDENTITY.replace("zcard:v1:t:", "zcard:v1:m:");
    let sig = sign(ATTEST_TAG, &id, &app_pk(), e, &attestor());
    let _ = g.claim(id, e, sig, hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "identity must be zcard:v1:t:<x|d>:<64 lowercase hex>")]
fn uppercase_identity_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.to_uppercase().replace("ZCARD:V1:T:X:", "zcard:v1:t:x:"), e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "identity must be zcard:v1:t:<x|d>:<64 lowercase hex>")]
fn short_identity_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY[..76].into(), e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "app_public_key must be 144 bytes of lowercase hex")]
fn short_app_key_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e), hex::encode(&app_pk()[..48]));
}

#[test]
#[should_panic(expected = "attestation must be 64 bytes of lowercase hex")]
fn uppercase_attestation_hex_is_refused() {
    let g = gate();
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e).to_uppercase(), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "attach at least 50 Tgas")]
fn too_little_gas_is_refused() {
    let g = gate();
    set_context(30);
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "network must be")]
fn init_rejects_regtest_network() {
    set_context_from("gate.testnet", 300);
    let _ = Gate::new(hex::encode([1u8; 32]), SIGNER.parse().unwrap(), 2, "r".into());
}

#[test]
#[should_panic(expected = "attestor_public_key must be 32 bytes of lowercase hex")]
fn init_rejects_bad_attestor_key() {
    set_context_from("gate.testnet", 300);
    let _ = Gate::new("00".into(), SIGNER.parse().unwrap(), 2, "t".into());
}

fn new_attestor() -> SigningKey {
    SigningKey::from_bytes(&[9u8; 32])
}

#[test]
fn owner_can_rotate_the_attestor_key() {
    let mut g = gate();
    set_context_from("gate.testnet", 300);
    let new_hex = hex::encode(new_attestor().verifying_key().to_bytes());
    g.set_attestor_public_key(new_hex.clone());
    assert_eq!(g.config().attestor_public_key, new_hex);
    let logs = near_sdk::test_utils::get_logs();
    let old_hex = hex::encode(attestor().verifying_key().to_bytes());
    assert_eq!(logs, vec![format!("attestor_public_key changed from {old_hex} to {new_hex}")]);

    // A claim signed by the new key goes through.
    set_context(300);
    let e = NOW_S + 300;
    let sig = sign(ATTEST_TAG, IDENTITY, &app_pk(), e, &new_attestor());
    let _ = g.claim(IDENTITY.into(), e, sig, hex::encode(app_pk()));
    assert_eq!(get_created_receipts().len(), 1);
}

#[test]
#[should_panic(expected = "attestation signature is not valid")]
fn old_attestor_key_is_refused_after_rotation() {
    let mut g = gate();
    set_context_from("gate.testnet", 300);
    g.set_attestor_public_key(hex::encode(new_attestor().verifying_key().to_bytes()));
    set_context(300);
    let e = NOW_S + 300;
    let _ = g.claim(IDENTITY.into(), e, good_sig(e), hex::encode(app_pk()));
}

#[test]
#[should_panic(expected = "Method set_attestor_public_key is private")]
fn other_accounts_cannot_rotate_the_attestor_key() {
    let mut g = gate();
    set_context_from("relayer.testnet", 300);
    g.set_attestor_public_key(hex::encode(new_attestor().verifying_key().to_bytes()));
}

#[test]
#[should_panic(expected = "Method set_attestor_public_key is private")]
fn signer_contract_cannot_rotate_the_attestor_key() {
    let mut g = gate();
    set_context_from(SIGNER, 300);
    g.set_attestor_public_key(hex::encode(new_attestor().verifying_key().to_bytes()));
}

#[test]
#[should_panic(expected = "attestor_public_key must be 32 bytes of lowercase hex")]
fn rotation_rejects_short_key() {
    let mut g = gate();
    set_context_from("gate.testnet", 300);
    g.set_attestor_public_key("00".into());
}

#[test]
#[should_panic(expected = "attestor_public_key must be 32 bytes of lowercase hex")]
fn rotation_rejects_uppercase_hex() {
    let mut g = gate();
    set_context_from("gate.testnet", 300);
    g.set_attestor_public_key(hex::encode(new_attestor().verifying_key().to_bytes()).to_uppercase());
}

#[test]
#[should_panic(expected = "attestor_public_key must be 32 bytes of lowercase hex")]
fn rotation_rejects_non_hex() {
    let mut g = gate();
    set_context_from("gate.testnet", 300);
    g.set_attestor_public_key("zz".repeat(32));
}

#[test]
fn refused_rotation_keeps_the_old_key() {
    let mut g = gate();
    set_context_from("gate.testnet", 300);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| g.set_attestor_public_key("00".into())));
    assert!(r.is_err());
    assert_eq!(g.config().attestor_public_key, hex::encode(attestor().verifying_key().to_bytes()));
}

#[test]
#[should_panic(expected = "Method new is private")]
fn init_by_another_account_is_refused() {
    // G2 review: with init in a separate transaction, a watcher could call `new` first with its own attestor key.
    set_context_from("watcher.testnet", 300);
    let mine = SigningKey::from_bytes(&[9u8; 32]);
    Gate::new(hex::encode(mine.verifying_key().to_bytes()), SIGNER.parse().unwrap(), 2, "t".into());
}
