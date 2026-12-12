# ZecDrop

**Drop private Zcash on anyone** — by link in any chat, or to an X @handle so only that account can open it.

Live testnet demo: https://zecdrop.ships.sh

Pay ZEC to an X handle. A ZIP 324 payment link (the format Zodl redeems) is sealed with identity-based encryption so
only one X account can open it. Blockchain at Berkeley open-source project, started 2026-12-04.

- Design (human page): `docs/design.html`. Shared format: `docs/FORMAT-v1.md`. Agent rules: `CLAUDE.md`.
- `packages/seal` — envelope encryption to an X id (TypeScript, @noble). 
- `packages/card` — ZIP 324 card: secret, link, card address (Rust, librustzcash; WASM for the browser).
- `services/keyservice` — mock of the NEAR key network + gate (releases d = msk·Q on a valid attestation).
- `services/attestor` — "signed in with X as #id" checker (X OAuth /2/users/me; mock mode).
- `services/bot` — summoned `@zecdrop` reply bot (mock X client).
- `web/` — send (`/s`), claim (`/c`) and kept-cards (`/k`) pages (static, strict CSP); `web/probe` — week-0 phone probe.

No wallet? "Keep it with my X account" on the claim page moves the money into a new card sealed only to your X account;
the site keeps its sealed copy (never its key), and "Your kept cards" (`/k`) opens it on any device after an X sign-in
(`docs/KEEP.md`).

Status and what is mocked: see `STATUS.md`.
