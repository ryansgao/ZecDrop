/* tslint:disable */
/* eslint-disable */
/**
 * The `ReadableStreamType` enum.
 *
 * *This API requires the following crate features to be activated: `ReadableStreamType`*
 */

export type ReadableStreamType = "bytes";

export type Progress =
| { stage: "connecting" }
| { stage: "scanning"; height: number; start: number; tip: number }
/** At most once, while the scan still runs: the card holds this and nothing up to the tip has spent it. The final
 *  summary may show more (a later payment). Never sent for an empty or claimed card. */
| { stage: "found"; summary: Summary }
| { stage: "scanned"; tip: number; notes: number }
| { stage: "proving"; spends: number }
| { stage: "proved"; txid: string }
| { stage: "broadcasting" }
| { stage: "broadcast"; txid: string };

/** All values in zatoshis. */
export interface Summary {
    network: "mainnet" | "testnet" | "regtest";
    birthday: number; tip: number;
    balanceZats: number; spendableZats: number; pendingZats: number;
    notes: number; spendableNotes: number; unsupportedOrchardZats: number;
    /** Received and spent again since the birthday (0 = nothing ever left the card); the last block that spent. */
    spentZats: number; lastSpentHeight: number | null;
    /** The mined transactions that spent the card's notes (display-hex txid), oldest first. */
    spentBy: { txid: string; height: number }[];
    /** Unix time of the server's tip block; null when the card's birthday is past the tip. */
    tipTime: number | null;
    minConfirmations: number; blocksToWait: number;
    feeZats: number; sweepZats: number;
    /** Face value of a new card made from this sweep; null when it would be dust. */
    passOnFaceZats: number | null;
}

export interface Sweep {
    txid: string; feeZats: number; valueZats: number; spends: number;
    targetHeight: number; expiryHeight: number; rawHex: string;
}

export interface TxStatus { height: number | null; tip: number; confirmations: number }

/** One output of a payment: a Unified Address with an Orchard receiver, and what it receives (zatoshis, > 0).
 *  A card as recipient gets its face value + the 10,000-zat claim reserve: the engine adds nothing. */
export interface PaymentOutput { address: string; zats: number }

/** What buildPayment would do, before any proof. All values in zatoshis. */
export interface PaymentQuote {
    /** Cards with spendable notes (all of them are spent), and the number of notes. */
    cards: number; spends: number;
    spendableZats: number;
    /** Not spendable yet (fewer confirmations than asked), and blocks until all of it is. */
    pendingZats: number; blocksToWait: number;
    outputsZats: number;
    /** ZIP 317 fee of this exact shape (spends, outputs, change output when withChange), at targetHeight. */
    feeZats: number;
    /** outputsZats + feeZats; shortZats = how much more spendable value that needs (0 = covered). */
    neededZats: number; shortZats: number;
    /** spendableZats - neededZats when covered: the change output's value, or (withChange false) what would be left over. */
    changeZats: number;
    withChange: boolean;
    /** buildPayment would go ahead: covered, at least one note, and nothing left over without a change output. */
    ok: boolean;
    targetHeight: number;
}

/** A built (not broadcast) payment. */
export interface Payment {
    txid: string; feeZats: number; spends: number; inputZats: number;
    /** The requested outputs, in the order given (the actions are shuffled on chain). */
    outputs: PaymentOutput[];
    /** inputZats - outputs - feeZats to the change address (0 allowed); null when no change address was given. */
    change: PaymentOutput | null;
    targetHeight: number; expiryHeight: number; rawHex: string;
}



/**
 * Several cards scanned up to one tip, to pay from together (one transaction, each card signs its own spends).
 * Holds every card's spending key: drop it (`free()`) when done.
 */
export class CardSet {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * As `CardWallet.buildPayment`, spending every card's spendable notes in one transaction.
     */
    buildPayment(outputs: PaymentOutput[], change: string | null | undefined, min_confirmations: number | null | undefined, on_progress: (p: Progress) => void): Payment;
    /**
     * As `CardWallet.changeCard` (birthday = the cards' common tip).
     */
    changeCard(): import('./zcard').CardInfo | any;
    /**
     * As `CardWallet.quotePayment`, over every card's notes.
     */
    quotePayment(outputs: PaymentOutput[], with_change: boolean, min_confirmations?: number | null): PaymentQuote;
    /**
     * One summary per card, in the order of the links (default 10 confirmations).
     */
    summaries(min_confirmations?: number | null): Summary[];
}

/**
 * A scanned card. Holds the card's spending key: drop it (`free()`) when done.
 */
export class CardWallet {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Builds and proves a payment from this card: every spendable note to `outputs` (in order) plus,
     * when `change` is an address, the rest minus the fee to it. Throws `funds: short by …` when the
     * card does not cover outputs + fee. Synchronous and CPU heavy: call it from a Web Worker.
     */
    buildPayment(outputs: PaymentOutput[], change: string | null | undefined, min_confirmations: number | null | undefined, on_progress: (p: Progress) => void): Payment;
    /**
     * Builds and proves the sweep of every spendable note to `address` (a Unified Address with
     * an Orchard receiver). Synchronous and CPU heavy: call it from a Web Worker in a page.
     */
    buildSweep(address: string, min_confirmations: number | null | undefined, on_progress: (p: Progress) => void): Sweep;
    /**
     * A fresh card for a payment's change: new secret, birthday = the scanned tip, no amount in the link.
     * Seal and save it BEFORE building the payment that pays into it.
     */
    changeCard(): import('./zcard').CardInfo | any;
    /**
     * A fresh card to pass this one on to: birthday = the scanned tip, face value = the sweep
     * minus the new card's own claim fee reserve. Show or store its link BEFORE sweeping into it.
     */
    passOnCard(min_confirmations?: number | null): import('./zcard').CardInfo | any;
    /**
     * What `buildPayment` would do: fee, shortfall, change. Throws only for a request that can never be built.
     */
    quotePayment(outputs: PaymentOutput[], with_change: boolean, min_confirmations?: number | null): PaymentQuote;
    /**
     * What the card holds and what a sweep would send (default 10 confirmations).
     */
    summary(min_confirmations?: number | null): Summary;
}

declare class IntoUnderlyingByteSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableByteStreamController): Promise<any>;
    start(controller: ReadableByteStreamController): void;
    readonly autoAllocateChunkSize: number;
    readonly type: ReadableStreamType;
}
export type { IntoUnderlyingByteSource };

declare class IntoUnderlyingSink {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    abort(reason: any): Promise<any>;
    close(): Promise<any>;
    write(chunk: any): Promise<any>;
}
export type { IntoUnderlyingSink };

declare class IntoUnderlyingSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableStreamDefaultController): Promise<any>;
}
export type { IntoUnderlyingSource };

/**
 * Sends a built transaction (`Sweep.rawHex`) to the server's mempool.
 */
export function broadcast(endpoint: string, raw_hex: string): Promise<void>;

/**
 * Throws (`recipient: …`) unless `address` can take a fully shielded sweep on `network`
 * (`m|t|r` or a network name): a Unified Address of that network with an Orchard receiver.
 */
export function checkAddress(network: string, address: string): void;

/**
 * Builds the Halo 2 proving key a sweep at `height` will use, ahead of time (optional).
 */
export function prepareProver(network: string, height: number): void;

/**
 * Scans the card of a ZIP 324 link from its birthday to the server's tip.
 */
export function scanCard(link: string, endpoint: string, on_progress: (p: Progress) => void): Promise<CardWallet>;

/**
 * Scans several ZIP 324 links up to the same tip (the server's tip when the first scan starts).
 */
export function scanCards(links: string[], endpoint: string, on_progress: (p: Progress) => void): Promise<CardSet>;

export function start(): void;

/**
 * Mined height, tip and confirmations of a transaction (display-hex txid).
 */
export function txStatus(endpoint: string, txid: string): Promise<TxStatus>;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_cardset_free: (a: number, b: number) => void;
    readonly __wbg_cardwallet_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingbytesource_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsink_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsource_free: (a: number, b: number) => void;
    readonly broadcast: (a: number, b: number, c: number, d: number) => any;
    readonly cardset_buildPayment: (a: number, b: any, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly cardset_changeCard: (a: number) => [number, number, number];
    readonly cardset_quotePayment: (a: number, b: any, c: number, d: number) => [number, number, number];
    readonly cardset_summaries: (a: number, b: number) => [number, number, number];
    readonly cardwallet_buildPayment: (a: number, b: any, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly cardwallet_buildSweep: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly cardwallet_changeCard: (a: number) => [number, number, number];
    readonly cardwallet_passOnCard: (a: number, b: number) => [number, number, number];
    readonly cardwallet_quotePayment: (a: number, b: any, c: number, d: number) => [number, number, number];
    readonly cardwallet_summary: (a: number, b: number) => [number, number, number];
    readonly checkAddress: (a: number, b: number, c: number, d: number) => [number, number];
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: any) => any;
    readonly intounderlyingbytesource_start: (a: number, b: any) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly intounderlyingsink_abort: (a: number, b: any) => any;
    readonly intounderlyingsink_close: (a: number) => any;
    readonly intounderlyingsink_write: (a: number, b: any) => any;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: any) => any;
    readonly prepareProver: (a: number, b: number, c: number) => [number, number];
    readonly scanCard: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly scanCards: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly start: () => void;
    readonly txStatus: (a: number, b: number, c: number, d: number) => any;
    readonly wasm_bindgen_5a2380350bab5903___convert__closures_____invoke___js_sys_2355e4b8eb6ca764___Function_fn_wasm_bindgen_5a2380350bab5903___JsValue_____wasm_bindgen_5a2380350bab5903___sys__Undefined___js_sys_2355e4b8eb6ca764___Function_fn_wasm_bindgen_5a2380350bab5903___JsValue_____wasm_bindgen_5a2380350bab5903___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_5a2380350bab5903___convert__closures_____invoke___wasm_bindgen_5a2380350bab5903___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_5a2380350bab5903___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_5a2380350bab5903___convert__closures_____invoke___wasm_bindgen_5a2380350bab5903___JsValue______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_5a2380350bab5903___convert__closures_____invoke_______true_: (a: number, b: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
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
