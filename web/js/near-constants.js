// Pinned NEAR CKD constants per network (FORMAT-v1 section 3.1, docs/NEAR.md). The ONE place the pages take them from.
// They are code, never read from a server: whoever chooses MPK or GATE chooses who can open every card sealed with
// them. Changing gate, signer, domainId or mpk strands every card sealed before (FORMAT `v` bump); `attestors` only
// decides which sender proofs show as checked. test/unit.test.mjs checks `mpk` against packages/seal NEAR_CKD, the
// gate against docs/NEAR.md, and the attestor key against the one docs/NEAR.md says the gate holds.
//   gate      the gate contract (the predecessor that goes into app_id; provisional testnet gate, not locked yet)
//   signer    the MPC signer contract the gate calls
//   domainId  the CKD domain (2, provisional until the near/mpc maintainers answer)
//   mpk       that domain's master public key, 96-byte compressed G2, hex
//   attestors the attestor keys (Ed25519, hex) a sender proof may be signed with (FORMAT-v1 section 2.1). The gate holds
//             one of them (`attestor_public_key`, rotatable with set_attestor_public_key); the relayer's /config is
//             only a cross-check, never the source, so a hostile relayer cannot make a forged proof show as checked.
//             A rotation is an operator action: add the new key here in the same deploy, drop the old one once its
//             proofs no longer need to show as checked (or at once, if it leaked). Current: the deployed attestor's key,
//             set on the gate 2026-12-04 (docs/NEAR.md, tx Psne7rhV…).
// Mainnet (m) has no gate yet, so mainnet sealed cards are refused (the network picker keeps it disabled).
export const NEAR_SEAL = Object.freeze({
  t: Object.freeze({
    gate: 'zcard-gate-fd10ef.testnet',
    signer: 'v1.signer-prod.testnet',
    domainId: 2,
    mpk: 'a18ae5dd0ddb30510816de1ee82464ab02e0712355e0f4bb7b85b18be73e4aab41fedac4e8f429458689fbdddffa501e0c66c4dec1d33fc7c432797314dd8bc7bffe9ba255f13e46a080769f3302bd724cbd540906c982e7335a0583c83efb84',
    attestors: Object.freeze(['5cc0874b7826ab032bd9d53b91eb2b87500088595223b0220cf171c3bce0bf85']),
  }),
});
