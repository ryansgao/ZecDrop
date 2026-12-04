/* tslint:disable */
/* eslint-disable */

/** A card. Contains the payment secret: treat the whole object as secret. */
export interface CardInfo {
    /** "v1", or "legacy-v1" | "legacy-v2" | "legacy-v3" (Vizor formats, read-only). */
    origin: string;
    network: "mainnet" | "testnet" | "regtest";
    /** The sealed link's n= letter. */
    n: "m" | "t" | "r";
    /** 32-byte payment secret, lower-case hex. null only for legacy phrase-only links. */
    secretHex: string | null;
    /** Bech32m zgift / zgifttest / zgiftregtest key. */
    key: string | null;
    /** Birthday height (scan start). */
    height: number;
    /** Advisory amount, decimal ZEC string. */
    amount: string | null;
    amountZats: number | null;
    /** Advisory description, sanitised per ZIP 324. */
    desc: string | null;
    /** Orchard-only Unified Address of the card wallet (fund this). */
    address: string;
    /** Always ["orchard"]. */
    receivers: string[];
    /** Canonical https://gift.zodl.com/#v=1&... link (null for legacy links that cannot be re-emitted). */
    link: string | null;
    /** Add to the face value when funding (ZIP 324 fee reserve, 10000). */
    feeReserveZats: number;
}



/**
 * The card's Orchard-only Unified Address for a secret (64 hex chars).
 */
export function cardAddress(secret_hex: string, network: string): string;

/**
 * Builds the card for a known 32-byte secret (64 hex chars).
 */
export function makeCard(secret_hex: string, network: string, height: number, amount?: string | null, desc?: string | null): CardInfo;

/**
 * Mints a card with a fresh random secret. Returns a CardInfo object (contains the secret).
 */
export function newCard(network: string, height: number, amount?: string | null, desc?: string | null): CardInfo;

/**
 * Parses a ZIP 324 link (any https host). Returns a CardInfo object; `link` in it is the
 * canonical `https://gift.zodl.com/#…` form.
 */
export function parseLink(link: string): CardInfo;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly cardAddress: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly makeCard: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
    readonly newCard: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly parseLink: (a: number, b: number) => [number, number, number];
    readonly rustsecp256k1_v0_14_context_create: (a: number) => number;
    readonly rustsecp256k1_v0_14_context_destroy: (a: number) => void;
    readonly rustsecp256k1_v0_14_default_error_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_14_default_illegal_callback_fn: (a: number, b: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
