import type { ManifestEvent, SignedEvent, Surface } from './manifest.js';

export interface BuildOptions {
  /** Directory containing napplet.json. Defaults to the current working directory. */
  projectDir?: string;
  /** Resolved against the caller's working directory. Defaults to projectDir/dist. */
  outDir?: string;
}

export interface CheckOptions {
  /** Defaults to dist in the current working directory. */
  distDir?: string;
  /** If supplied, reject unsigned templates and require a verified signed event. */
  verifyEvent?: (event: SignedEvent) => boolean | Promise<boolean>;
}

export interface WasmBuildResult {
  readonly artifactPath: string;
  readonly manifestPath: string;
  readonly manifest: ManifestEvent | SignedEvent;
  readonly hash: string;
  readonly size: number;
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly surface: Surface;
  readonly signature: 'unsigned' | 'unchecked' | 'verified';
}

/** Build trusted local source and emit an unsigned manifest template. */
export function buildWasm(options?: BuildOptions): Promise<WasmBuildResult>;
/** Inspect the emitted pair without compiling or executing guest code. */
export function checkWasm(options?: CheckOptions): Promise<WasmBuildResult>;
