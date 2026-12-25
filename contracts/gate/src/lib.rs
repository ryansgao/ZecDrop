//! Sealed cards gate contract (FORMAT-v1 sections 3.1 and 4, "NEAR version").
//!
//! `claim` checks an attestation from the X attestor ("this browser is signed in to X as the account behind this
//! identity"), then asks the NEAR MPC signer for the identity key with confidential key derivation:
//!
//! ```text
//! v1.signer.request_app_private_key({ request: { derivation_path: identity,
//!     app_public_key: { AppPublicKeyPV: { pk1: a·G1, pk2: a·G2 } }, domain_id } })   1 yoctoNEAR, >= 15 Tgas
//! ```
//!
//! The signer derives `d = msk·H(MPK || app_id)` with `app_id = SHA3-256(prefix + <this account> + "," + identity)`,
//! so only this account can obtain `d` for our identities. It answers `{ big_y, big_c }` (EC-ElGamal on G1 under the
//! claimant's one-time key `a`); `claim` returns that answer unchanged and the claim page computes `d = C - a·Y`.
//!
//! Attestation (Ed25519 by the attestor key fixed at init, verified with the NEAR host function):
//!
//! ```text
//! msg = utf8("zcard-attest-v1:real") || 0x00 || utf8(identity) || pk1[48] || pk2[96] || u64_be(expiry)
//! ```
//!
//! `expiry` is unix seconds; it must be in the future and at most 600 s ahead of the block time.
//!
//! The contract holds no secrets. Its one owner method is `set_attestor_public_key`, which only this account itself
//! can call (`#[private]`: predecessor must equal the contract account, so a transaction signed with a full-access key
//! of this account). It rotates the attestor key on testnet without changing the gate account, which would strand every
//! card sealed to it (the account id is part of the identity point mapping). Nothing can change the signer, the domain
//! or the network after `new`. A locked gate (no access keys) can never call `set_attestor_public_key`, nor be
//! redeployed; until it is locked, whoever holds a full-access key can do both, so a production gate must have its keys
//! removed (FORMAT-v1 section 3.1, "What must hold").

use near_sdk::serde_json::json;
use near_sdk::{env, near, require, AccountId, Gas, GasWeight, NearToken, PanicOnDefault, Promise};

/// Domain tag of real-mode attestations (FORMAT-v1 section 4). The NUL byte ends the tag.
pub const ATTEST_TAG: &[u8] = b"zcard-attest-v1:real\0";
/// The attestor issues `now + 300`; anything further than this ahead is refused.
pub const MAX_EXPIRY_AHEAD_S: u64 = 600;
/// Live `ckd_call_gas_attachment_requirement_tera_gas` on both networks (2026-12-04). Leftover gas is forwarded too.
pub const CKD_STATIC_GAS: Gas = Gas::from_tgas(15);
/// Smallest prepaid gas `claim` accepts: our own work plus `CKD_STATIC_GAS` with headroom for the yield callback.
pub const MIN_CLAIM_GAS: Gas = Gas::from_tgas(50);
/// `MINIMUM_CKD_REQUEST_DEPOSIT` of the signer contract. Paid from the gate's own balance.
pub const CKD_DEPOSIT: NearToken = NearToken::from_yoctonear(1);
pub const CKD_METHOD: &str = "request_app_private_key";

const IDENTITY_LEN: usize = 77; // "zcard:v1:<n>:<x|d>:" (15) + 64 hex
const APP_PK_LEN: usize = 48 + 96;

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Gate {
    attestor_public_key: [u8; 32],
    signer: AccountId,
    domain_id: u64,
    /// FORMAT-v1 network letter this gate serves: "t" (testnet) or "m" (mainnet).
    network: String,
}

#[near(serializers = [json])]
pub struct GateConfig {
    pub attestor_public_key: String,
    pub signer: AccountId,
    pub domain_id: u64,
    pub network: String,
    pub attest_tag: String,
    pub max_expiry_ahead_s: u64,
}

fn decode_hex<const N: usize>(s: &str, what: &str) -> [u8; N] {
    let mut out = [0u8; N];
    if s.len() != 2 * N || hex::decode_to_slice(s, &mut out).is_err() || s.bytes().any(|b| b.is_ascii_uppercase()) {
        env::panic_str(&format!("{what} must be {N} bytes of lowercase hex"));
    }
    out
}

fn check_identity(identity: &str, network: &str) {
    // x = an X account, d = a Discord account (FORMAT-v1 section 3, rev 10). Bytes throughout: a slice at a fixed offset
    // of a string that is not ASCII would panic with a worse message.
    let id = identity.as_bytes();
    let prefix = format!("zcard:v1:{network}:");
    let ok = id.len() == IDENTITY_LEN
        && id.starts_with(prefix.as_bytes())
        && matches!(&id[prefix.len()..prefix.len() + 2], b"x:" | b"d:")
        && id[prefix.len() + 2..].iter().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b));
    require!(ok, format!("identity must be zcard:v1:{network}:<x|d>:<64 lowercase hex>"));
}

/// The bytes the attestor signs (FORMAT-v1 section 4, NEAR version).
pub fn attestation_message(identity: &str, app_pk: &[u8; APP_PK_LEN], expiry: u64) -> Vec<u8> {
    let mut m = Vec::with_capacity(ATTEST_TAG.len() + identity.len() + APP_PK_LEN + 8);
    m.extend_from_slice(ATTEST_TAG);
    m.extend_from_slice(identity.as_bytes());
    m.extend_from_slice(app_pk);
    m.extend_from_slice(&expiry.to_be_bytes());
    m
}

#[near]
impl Gate {
    /// `attestor_public_key`: 32-byte Ed25519 key, hex. `signer_account_id`: `v1.signer-prod.testnet` or
    /// `v1.signer`. `domain_id`: the CKD domain whose MPK the seal uses. `network`: "t" or "m".
    /// Callable only by this contract account itself (deploy and init in one transaction signed with the gate's own
    /// key, `with-init-call new`): with init in a separate transaction, anyone watching the chain could call `new`
    /// first with their own attestor key, and the gate could never be initialised again (G2 review).
    #[init]
    #[private]
    pub fn new(attestor_public_key: String, signer_account_id: AccountId, domain_id: u64, network: String) -> Self {
        // As in `set_attestor_public_key`: `#[private]` guards the exported entry point; this keeps it true for
        // direct (unit-test) calls too.
        require!(env::predecessor_account_id() == env::current_account_id(), "Method new is private");
        require!(network == "t" || network == "m", "network must be \"t\" or \"m\"");
        Self {
            attestor_public_key: decode_hex::<32>(&attestor_public_key, "attestor_public_key"),
            signer: signer_account_id,
            domain_id,
            network,
        }
    }

    /// Replace the attestor key (32-byte Ed25519 key, lowercase hex, checked like in `new`). Callable only by this
    /// contract account itself; claims signed by the old key are refused from the next call on.
    #[private]
    pub fn set_attestor_public_key(&mut self, attestor_public_key: String) {
        // `#[private]` makes the exported wasm entry point refuse other callers; the same check here keeps it true for
        // direct (unit-test) calls and documents the rule next to the code.
        require!(
            env::predecessor_account_id() == env::current_account_id(),
            "Method set_attestor_public_key is private"
        );
        let key = decode_hex::<32>(&attestor_public_key, "attestor_public_key");
        env::log_str(&format!(
            "attestor_public_key changed from {} to {}",
            hex::encode(self.attestor_public_key),
            attestor_public_key
        ));
        self.attestor_public_key = key;
    }

    pub fn config(&self) -> GateConfig {
        GateConfig {
            attestor_public_key: hex::encode(self.attestor_public_key),
            signer: self.signer.clone(),
            domain_id: self.domain_id,
            network: self.network.clone(),
            attest_tag: String::from_utf8_lossy(&ATTEST_TAG[..ATTEST_TAG.len() - 1]).into_owned(),
            max_expiry_ahead_s: MAX_EXPIRY_AHEAD_S,
        }
    }

    /// Check the attestation, then request the CKD key for `identity` encrypted to `app_public_key`.
    ///
    /// - `identity`: the 77-character identity string (used verbatim as the CKD derivation path).
    /// - `expiry`: unix seconds, signed by the attestor.
    /// - `attestation`: 64-byte Ed25519 signature, lowercase hex.
    /// - `app_public_key`: pk1 (a·G1, 48 B compressed) || pk2 (a·G2, 96 B compressed), lowercase hex.
    ///
    /// Returns the signer's `{ big_y, big_c }` (both `bls12381g1:<base58>`). Attach at least 50 Tgas (300 is safe).
    pub fn claim(&self, identity: String, expiry: u64, attestation: String, app_public_key: String) -> Promise {
        require!(env::prepaid_gas() >= MIN_CLAIM_GAS, "attach at least 50 Tgas");
        check_identity(&identity, &self.network);
        let now_s = env::block_timestamp_ms() / 1000;
        require!(expiry > now_s, "attestation expired");
        require!(expiry <= now_s + MAX_EXPIRY_AHEAD_S, "attestation expiry too far ahead");
        let sig = decode_hex::<64>(&attestation, "attestation");
        let app_pk = decode_hex::<APP_PK_LEN>(&app_public_key, "app_public_key");
        let msg = attestation_message(&identity, &app_pk, expiry);
        require!(env::ed25519_verify(&sig, &msg, &self.attestor_public_key), "attestation signature is not valid");

        let pk1 = format!("bls12381g1:{}", bs58::encode(&app_pk[..48]).into_string());
        let pk2 = format!("bls12381g2:{}", bs58::encode(&app_pk[48..]).into_string());
        let args = json!({
            "request": {
                "derivation_path": identity,
                "app_public_key": { "AppPublicKeyPV": { "pk1": pk1, "pk2": pk2 } },
                "domain_id": self.domain_id,
            }
        });
        // function_call forwards the static gas plus a share (weight 1) of whatever gas is left unused.
        Promise::new(self.signer.clone()).function_call_weight(
            CKD_METHOD.to_string(),
            near_sdk::serde_json::to_vec(&args).unwrap_or_else(|_| env::abort()),
            CKD_DEPOSIT,
            CKD_STATIC_GAS,
            GasWeight(1),
        )
    }
}

#[cfg(test)]
mod tests;
