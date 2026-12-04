//! The Sapling prover slot of `zcash_primitives`' `Builder::build`.
//!
//! A sweep has no Sapling bundle (the builder is configured with no Sapling anchor, so it
//! cannot add Sapling spends or outputs), yet `build` still takes a Sapling spend and output
//! prover. Loading the real Groth16 parameters (~50 MB) for a prover that is never called
//! would dominate the page's download, so this type fills the slot instead: it creates no
//! circuit (`prepare_circuit` for spends returns `None`, which the builder reports as an
//! error) and its proof type is uninhabited.

use core::convert::Infallible;

use sapling::{
    Diversifier, MerklePath, PaymentAddress, ProofGenerationKey, Rseed,
    bundle::GrothProofBytes,
    circuit,
    keys::EphemeralSecretKey,
    prover::{OutputProver, SpendProver},
    value::{NoteValue, ValueCommitTrapdoor},
};

/// Fills the Sapling prover arguments of `Builder::build` for transactions with no Sapling bundle.
pub struct NoSapling;

impl SpendProver for NoSapling {
    type Proof = Infallible;

    #[allow(clippy::too_many_arguments)]
    fn prepare_circuit(
        _: ProofGenerationKey,
        _: Diversifier,
        _: Rseed,
        _: NoteValue,
        _: jubjub::Fr,
        _: ValueCommitTrapdoor,
        _: bls12_381::Scalar,
        _: MerklePath,
    ) -> Option<circuit::Spend> {
        None
    }

    fn create_proof<R: rand_core::Rng>(&self, _: circuit::Spend, _: &mut R) -> Infallible {
        unreachable!("no Sapling spend circuit is ever prepared")
    }

    fn encode_proof(proof: Infallible) -> GrothProofBytes {
        match proof {}
    }
}

impl OutputProver for NoSapling {
    type Proof = Infallible;

    fn prepare_circuit(
        _: &EphemeralSecretKey,
        _: PaymentAddress,
        _: jubjub::Fr,
        _: NoteValue,
        _: ValueCommitTrapdoor,
    ) -> circuit::Output {
        unreachable!("sweeps have no Sapling bundle (no Sapling anchor is configured)")
    }

    fn create_proof<R: rand_core::Rng>(&self, _: circuit::Output, _: &mut R) -> Infallible {
        unreachable!("sweeps have no Sapling bundle")
    }

    fn encode_proof(proof: Infallible) -> GrothProofBytes {
        match proof {}
    }
}
