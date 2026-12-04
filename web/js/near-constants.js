// Pinned NEAR CKD constants per network (FORMAT-v1 section 3.1, docs/NEAR.md). The ONE place the pages take them from.
// They are code, never read from a server: whoever chooses MPK or GATE chooses who can open every card sealed with
// them. Changing any of them strands every card sealed before (FORMAT `v` bump). test/unit.test.mjs checks `mpk`
// against packages/seal NEAR_CKD and the gate against docs/NEAR.md.
//   gate      the gate contract (the predecessor that goes into app_id; provisional testnet gate, not locked yet)
//   signer    the MPC signer contract the gate calls
//   domainId  the CKD domain (2, provisional until the near/mpc maintainers answer)
//   mpk       that domain's master public key, 96-byte compressed G2, hex
// Mainnet (m) has no gate yet, so mainnet sealed cards are refused (the network picker keeps it disabled).
export const NEAR_SEAL = Object.freeze({
  t: Object.freeze({
    gate: 'zcard-gate-fd10ef.testnet',
    signer: 'v1.signer-prod.testnet',
    domainId: 2,
    mpk: 'a18ae5dd0ddb30510816de1ee82464ab02e0712355e0f4bb7b85b18be73e4aab41fedac4e8f429458689fbdddffa501e0c66c4dec1d33fc7c432797314dd8bc7bffe9ba255f13e46a080769f3302bd724cbd540906c982e7335a0583c83efb84',
  }),
});
