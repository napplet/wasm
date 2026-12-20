import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import { prepareWasm, parseManifest } from '@napplet/wasm';
import { artifact } from './fixtures/artifact.js';

async function signed() {
  const { bytes, manifest } = await artifact(undefined, 'none', [
    ['url', 'https://example.test/guest.wasm'], ['R', 'theme'], ['O', 'identity'],
  ]);
  return { bytes, manifest: finalizeEvent(manifest, generateSecretKey()), verifyEvent };
}

test('verified snapshots isolate async approval from caller mutations', async () => {
  const options = await signed();
  const { id, pubkey } = options.manifest;
  const started = prepareWasm(options);
  options.bytes.fill(0);
  options.manifest.tags[0][1] = 'other';
  const { manifest } = await started;
  assert.equal(manifest.id, id);
  assert.equal(manifest.publisher, pubkey);
  assert.equal(manifest.event.tags[0][1], 'napplet-wasm/1');
  assert.deepEqual(manifest.required, ['theme']);
  assert.deepEqual(manifest.optional, ['identity']);
  assert.throws(() => manifest.event.tags[0].pop(), TypeError);
  assert.throws(() => manifest.required.push('outbox'), TypeError);
});

test('rejects altered events even when the signer cached verification', async () => {
  const options = await signed();
  assert.ok(verifyEvent(options.manifest));
  options.manifest.tags.push(['O', 'storage']);
  await assert.rejects(prepareWasm(options), /signature/);
  const { bytes, manifest } = await signed();
  await assert.rejects(prepareWasm({ bytes, manifest }), /signature/);
  await assert.rejects(prepareWasm({ bytes, manifest, verifyEvent: async () => 'yes' }), /signature/);
  const trustedLocalHash = parseManifest(manifest).hash;
  await assert.rejects(prepareWasm({ bytes, manifest, verifyEvent, trustedLocalHash }), /signature/);
  delete manifest.sig;
  await assert.rejects(prepareWasm({ bytes, manifest, trustedLocalHash }), /signature/);
});

test('exact bytes and explicit local trust are both required', async () => {
  const local = await artifact();
  const { bytes, manifest } = local;
  assert.equal((await prepareWasm(local)).manifest.publisher, null);
  await assert.rejects(prepareWasm({ bytes, manifest, verifyEvent: () => true }), /Unsigned/);
  await assert.rejects(prepareWasm({ bytes, manifest, trustedLocalHash: '0'.repeat(64) }), /trusted/);
  await assert.rejects(prepareWasm({ ...local, bytes: bytes.subarray(1) }), /mismatch/);
  const changed = await signed();
  changed.bytes[6] ^= 1;
  await assert.rejects(prepareWasm(changed), /mismatch/);
  if (typeof SharedArrayBuffer !== 'undefined') {
    await assert.rejects(prepareWasm({ ...local, bytes: new Uint8Array(new SharedArrayBuffer(5)) }), /private/);
  }
});

test('rejects absent, duplicate, inconsistent and ambiguous metadata', async () => {
  const { manifest } = await signed();
  for (const tag of manifest.tags.slice(0, 8)) {
    assert.throws(() => parseManifest({ ...manifest, tags: manifest.tags.filter(t => t !== tag) }));
    assert.throws(() => parseManifest({ ...manifest, tags: [...manifest.tags, tag] }));
  }
  for (const tag of [
    ['R', 'theme'], ['O', 'theme'], ['R', 'identity'], ['O', 'NAP-INC'], ['O', 'inc', 'extra'],
    ['R', 'inc.emit'], ['O', ''], ['R', 'white space'], ['R', 'bad\n'], [], ['q', null],
  ]) assert.throws(() => parseManifest({ ...manifest, tags: [...manifest.tags, tag] }), TypeError);

  for (const [key, value] of [
    ['projection', 'napplet-wasm/2'], ['x', '0'.repeat(64)], ['ox', '1'.repeat(64)],
    ['size', '0005'], ['size', '1e3'], ['surface', 'canvas'], ['m', 'text/html'],
    ['url', 'file:///guest.wasm'], ['url', 'https://user:pass@example.org/'], ['url', 'https://'],
    ['title', '  '], ['title', '\ud800'],
  ]) {
    const tags = manifest.tags.map(tag => tag[0] === key ? [key, value] : tag);
    assert.throws(() => parseManifest({ ...manifest, tags }), TypeError);
  }
  for (const patch of [
    { kind: 1 }, { created_at: 0.1 }, { pubkey: 'X'.repeat(64) }, { content: '' },
    { content: '🐈'.repeat(65536) }, { tags: ['bad'] }, { tags: null },
  ]) assert.throws(() => parseManifest({ ...manifest, ...patch }), TypeError);
});

test('required contracts and surface are checked before worker creation', async () => {
  const prepared = await prepareWasm(await signed());
  let madeWorker = false;
  const options = { domains: ['identity'], onMessage() {}, workerFactory() { madeWorker = true; } };
  await assert.rejects(prepared.start(options), /Missing required domains: theme/);
  const visual = await prepareWasm(await artifact(undefined, 'rgba8'));
  await assert.rejects(visual.start(options), /requires a canvas/);
  const headless = await prepareWasm(await artifact());
  await assert.rejects(headless.start({ ...options, signal: AbortSignal.abort() }), /abort/i);
  assert.equal(madeWorker, false);
});
