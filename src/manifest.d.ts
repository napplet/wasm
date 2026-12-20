export type Surface = 'none' | 'rgba8';
export interface ManifestEvent {
  kind: 1063;
  created_at: number;
  content: string;
  tags: string[][];
}
export interface SignedEvent extends ManifestEvent {
  pubkey: string;
  id: string;
  sig: string;
}
export interface WasmManifest {
  readonly event: Readonly<Omit<ManifestEvent, 'tags'> & Partial<Pick<SignedEvent, 'pubkey' | 'id' | 'sig'>>> & {
    readonly tags: readonly (readonly string[])[];
  };
  readonly hash: string;
  readonly size: number;
  readonly title: string;
  readonly surface: Surface;
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly publisher: string | null;
  readonly id: string | null;
}
export const MAX_MANIFEST_BYTES: number;
/** Structural checks only. Use prepareWasm to admit an artifact. */
export function parseManifest(input: unknown): WasmManifest;
export function hashBytes(bytes: Uint8Array): Promise<string>;
