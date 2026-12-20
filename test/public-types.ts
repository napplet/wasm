// Check the public entry points as consumed by an application.
import { verifyEvent } from 'nostr-tools/pure';
import { prepareWasm, type Envelope, type WasmEndpoint } from '@napplet/wasm';
import { buildWasm, checkWasm } from '@napplet/wasm/build';
import { parseManifest, hashBytes } from '@napplet/wasm/manifest';
import { encode, decode } from '@napplet/wasm/codec';
import { createTestGuest } from '@napplet/wasm/testing';

declare const bytes: Uint8Array;
declare const canvas: HTMLCanvasElement;
declare function dispatch(message: Envelope, peer: WasmEndpoint): Promise<void>;

const build = await buildWasm({ projectDir: 'example' });
const release = await checkWasm({ distDir: 'release', verifyEvent });
const manifest = release.manifest;
const prepared = await prepareWasm({ bytes, manifest, verifyEvent });
const endpoint = await prepared.start({
  domains: prepared.manifest.required,
  canvas, onMessage: dispatch, workerFactory: () => new Worker('trusted.js', { type: 'module' }),
});
const update: Envelope = { type: 'theme.changed', theme: {} };
if (prepared.canDeliver(update) && endpoint.canDeliver(update)) endpoint.send(update);
endpoint.close();

const local = await prepareWasm({ bytes, manifest: build.manifest, trustedLocalHash: build.hash });
const declared = parseManifest(local.manifest.event);
const ok: boolean = declared.hash === await hashBytes(bytes);
const data: unknown = decode(encode({ ok }));
const guest = await createTestGuest({ bytes, domains: [], onMessage(message) { console.log(message.type, data); } });
guest.close();

// @ts-expect-error a verification method is required
await prepareWasm({ bytes, manifest });
// @ts-expect-error the two trust paths are disjoint
await prepareWasm({ bytes, manifest, verifyEvent, trustedLocalHash: build.hash });
// @ts-expect-error negotiated domains are immutable
endpoint.domains.push('other');
