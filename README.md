# Passnote

**Pass someone private Zcash, like passing a note in class** — by link in any chat, or to an X @handle so only that account can open it.

Live testnet demo: https://passnote.ships.sh

Why the name: in Zcash, private money lives in *notes*. A Passnote is one, passed to one person: addressed, private, can be passed on, and it comes back to you if nobody opens it.

Pay ZEC to an X handle. A ZIP 324 payment link (the format Zodl redeems) is sealed with identity-based encryption so
only one X account can open it. Blockchain at Berkeley open-source project, started 2026-12-04.

- Design (human page): `docs/design.html`. Shared format: `docs/FORMAT-v1.md`. Agent rules: `CLAUDE.md`.
- `packages/seal` — envelope encryption to an X id (TypeScript, @noble). 
- `packages/card` — ZIP 324 card: secret, link, card address (Rust, librustzcash; WASM for the browser).
- `services/keyservice` — mock of the NEAR key network + gate (releases d = msk·Q on a valid attestation).
- `services/attestor` — "signed in with X as #id" checker (X OAuth /2/users/me; mock mode).
- `services/bot` — summoned `@zcard` reply bot (mock X client).
- `web/` — send and claim pages (static, strict CSP); `web/probe` — week-0 phone probe.

Status and what is mocked: see `STATUS.md`.
