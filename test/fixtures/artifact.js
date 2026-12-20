import { hashBytes } from '../../src/manifest.js';
import { guestBytes } from './validation/guest.js';

export async function artifact(bytes, surface = 'none', extra = []) {
  bytes ??= await guestBytes();
  const hash = await hashBytes(bytes);
  const manifest = {
    kind: 1063, created_at: 1700000000, content: 'Projection fixture',
    tags: [
      ['projection', 'napplet-wasm/1'], ['m', 'application/wasm'],
      ['x', hash], ['ox', hash], ['size', String(bytes.byteLength)],
      ['surface', surface], ['title', 'Fixture'], ...extra,
    ],
  };
  return { bytes, manifest, trustedLocalHash: hash };
}

// Embed a data segment without introducing a second text encoding for CBOR.
export function segment(offset, bytes) {
  return '(data (i32.const ' + offset + ') "' + Array.from(bytes,
    byte => '\\' + byte.toString(16).padStart(2, '0')).join('') + '")';
}
