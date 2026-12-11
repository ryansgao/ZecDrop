/** Every failure in this package throws a SealError with a stable `code`. */
export type SealErrorCode =
  | 'bad-input' // malformed argument (id, network, hex, lengths)
  | 'bad-version' // envelope or link version is not 1 or 2
  | 'bad-length' // envelope / blob has the wrong size
  | 'bad-point' // a curve point failed to decode or is not in the prime-order subgroup
  | 'key-mismatch' // d does not belong to this identity under the given MPK (only checked when mpk is supplied)
  | 'decrypt-failed' // AEAD tag check failed: wrong key, wrong identity, or tampered bytes
  | 'bad-link'; // sealed link failed to parse

export class SealError extends Error {
  readonly code: SealErrorCode;
  constructor(code: SealErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SealError';
    this.code = code;
  }
}
