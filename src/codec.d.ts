/** Maximum size, in bytes, of a complete encoded value. */
export declare const MAX_BYTES: number;
/** Encode one portable value. Throws for unsupported values and limit violations. */
export declare function encode(value: unknown): Uint8Array<ArrayBuffer>;
/** Decode one complete value, copying binary data out of the input buffer. */
export declare function decode(bytes: Uint8Array): unknown;
