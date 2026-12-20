// Independent test binding for the single trusted, hash-pinned draft example.
// No production runtime imports. Run with node test/interop/headless.mjs path/to/wasm-web.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const pin = '864c0a55189a064e48868981d83d3d807105e7c7d53179e468db037aca19586a';

// Just the CBOR values in this fixture. Integers and finite fractions both
// fit in binary64, which the projection permits for numeric values.
function cbor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const data = Buffer.alloc(9, 0xfb);
    data.writeDoubleBE(value, 1);
    return data;
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value);
    assert.ok(bytes.length < 24);
    return Buffer.concat([Buffer.of(0x60 + bytes.length), bytes]);
  }
  const list = Array.isArray(value);
  const items = list ? value : Object.entries(value);
  assert.ok(items.length < 24);
  return Buffer.concat([Buffer.of((list ? 0x80 : 0xa0) + items.length),
    ...(list ? items : items.flat()).map(cbor)]);
}

if (!isMainThread) {
  let inbox;
  function region(ptr, len) {
    return new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0);
  }
  function send(ptr, len) {
    assert.ok(inbox && !inbox.length);
    inbox.push(Buffer.from(region(ptr, len)).toString('hex'));
    return 0;
  }
  const { instance } = await WebAssembly.instantiate(workerData, { napplet_v1: { send } });
  const { memory, napplet_alloc, napplet_receive } = instance.exports;
  parentPort.on('message', ({ kind, data }) => {
    const start = napplet_alloc(data.length);
    region(start, data.length).set(data);
    inbox = [];
    napplet_receive(kind, start, data.length);
    parentPort.postMessage(inbox);
    inbox = undefined;
  });
} else {
  const path = process.argv[2] ?? new URL('../../../naps/projections/wasm-web.md', import.meta.url);
  const draft = (await readFile(path, 'utf8')).split('## Interoperability example')[1];
  const bytes = Buffer.from(draft.match(/```text\s+([0-9a-f\s]+)```/)[1].replace(/\s/g, ''), 'hex');
  const [event, request, reply, push] = [...draft.matchAll(/```json\s+([^\x60]+)```/g)]
    .map(match => JSON.parse(match[1]));
  const expected = draft.match(/one `send` of `([a-f0-9]+)`/)[1];
  assert.deepEqual(request, { type: 'theme.get', id: 'q1' });
  assert.equal(cbor(request).toString('hex'), expected);
  assert.equal(reply.type, 'theme.get.result');
  assert.equal(reply.id, request.id);
  assert.equal(push.type, 'theme.changed');
  assert.equal(event.kind, 1063);
  assert.deepEqual(Object.fromEntries(event.tags), {
    projection: 'napplet-wasm/1', m: 'application/wasm', x: pin, ox: pin,
    size: '162', title: 'Theme reader', surface: 'none', R: 'theme', O: 'identity',
  });
  const required = event.tags.filter(([key]) => key === 'R').map(([, value]) => value);
  const optional = event.tags.filter(([key]) => key === 'O').map(([, value]) => value);
  let starts = 0;
  async function run(source, offered) {
    assert.equal(source.length, 162);
    assert.equal(createHash('sha256').update(source).digest('hex'), pin, 'wrong artifact');
    const domains = [...required, ...optional].filter(name => offered.includes(name));
    if (required.some(name => !domains.includes(name))) throw new Error('missing required contract');
    const worker = new Worker(new URL(import.meta.url), { workerData: source });
    ++starts;
    async function deliver(kind, item) {
      const completed = once(worker, 'message', { signal: AbortSignal.timeout(3000) });
      worker.postMessage({ kind, data: cbor(item) });
      return (await completed)[0];
    }
    try {
      const boot = { domains, surface: 'none', width: 0, height: 0, scale: 1,
        time: performance.now(), unixMs: Date.now() };
      assert.deepEqual(await deliver(0, boot), [expected]);
      assert.deepEqual(await deliver(1, reply), []);
      assert.deepEqual(await deliver(1, push), []);
      console.log('PASS', domains.join('+'), 'sent', expected, 'then received result and push');
      return domains;
    } finally {
      await worker.terminate();
    }
  }

  await assert.rejects(run(bytes, ['identity']), /missing required contract/);
  const modified = Buffer.from(bytes);
  modified[modified.length - 1] ^= 1;
  await assert.rejects(run(modified, ['theme']), /wrong artifact/);
  assert.equal(starts, 0);
  console.log('PASS missing required contract and altered artifact both rejected before worker creation');
  assert.deepEqual(await run(bytes, ['theme']), ['theme']);
  assert.deepEqual(await run(bytes, ['identity', 'theme', 'other']), ['theme', 'identity']);
  assert.equal(starts, 2);
}
