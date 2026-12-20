import type { Envelope, Surface } from './index.js';
export interface TestGuestOptions {
  bytes: Uint8Array;
  domains: readonly string[];
  surface?: Surface;
  onMessage: (message: Envelope) => void;
  onPresent?: (rgba: Uint8Array, width: number, height: number) => void;
  onUi?: (model: Record<string, unknown>) => void;
  onRequestFrame?: () => void;
  width?: number;
  height?: number;
  scale?: number;
  time?: number;
  unixMs?: number;
}
/** Trusted tests only. Never use to run an untrusted guest. */
export function createTestGuest(options: TestGuestOptions): Promise<{
  send(message: Envelope): void;
  input(event: Envelope): void;
  close(): void;
}>;
