import type { SignedEvent, WasmManifest } from './manifest.js';

export { parseManifest, hashBytes } from './manifest.js';
export type { ManifestEvent, SignedEvent, Surface, WasmManifest } from './manifest.js';

export type Envelope = { type: string; [field: string]: unknown };

export type PrepareOptions = {
  bytes: Uint8Array;
  manifest: unknown;
} & (
  | { verifyEvent: (event: SignedEvent) => boolean | Promise<boolean>; trustedLocalHash?: never }
  | { trustedLocalHash: string; verifyEvent?: never }
);

export interface StartOptions {
  /** Domains offered to this instance after shell policy and dependency checks. */
  domains: readonly string[];
  /** A dedicated canvas with a CSS size, required for rgba8. */
  canvas?: HTMLCanvasElement;
  /** Dispatch through the existing shell, always bound to this live endpoint. */
  onMessage: (message: Envelope, endpoint: WasmEndpoint) => void;
  /** Invoked once on close, termination, or abort after startup begins. */
  onClose?: (error?: Error) => void;
  /** Trusted module worker loading @napplet/wasm/worker, if required by the bundler. */
  workerFactory?: () => Worker;
  /** Limit on startup and each delivery, in milliseconds. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WasmEndpoint {
  readonly manifest: WasmManifest;
  readonly domains: readonly string[];
  /** Check exposure, encodability and queue room now. Does not reserve space. */
  canDeliver(message: Envelope): boolean;
  /** A refused INC channel delivery throws without retiring unrelated channels. */
  send(message: Envelope): void;
  close(): void;
}

export interface PreparedWasm {
  readonly manifest: WasmManifest;
  /** Check declarations and encoding before startup. Does not authorize delivery. */
  canDeliver(message: Envelope): boolean;
  start(options: StartOptions): Promise<WasmEndpoint>;
}

/** Validate and compile without executing any guest code. */
export function prepareWasm(options: PrepareOptions): Promise<PreparedWasm>;
