// Run against the actual, freshly compiled Rust guest examples.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decode } from '../../src/codec.js';
import { createTestGuest } from '../../src/testing.js';

const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../target', import.meta.url));
const bytes = name => readFileSync(join(target, 'wasm32-unknown-unknown/release/examples', name + '.wasm'));

test('swatch requests its optional theme and repaints on demand', async () => {
  for (const domains of [[], ['theme']]) {
    const messages = [];
    let frame, action, requested = 0;
    const guest = await createTestGuest({
      bytes: bytes('swatch'), domains, surface: 'rgba8',
      onMessage: message => messages.push(message),
      onPresent(pixels, width, height) {
        assert.equal(width, 96);
        assert.equal(height, 96);
        frame = pixels;
      },
      onUi: model => { action = model.actions[0].id; },
      onRequestFrame: () => requested++,
    });
    assert.deepEqual(messages, domains.length ? [{ type: 'theme.get', id: 'colors' }] : []);
    assert.equal(action, 'flip');
    const ink = domains.length ? [221, 51, 34, 255] : [124, 235, 186, 255];
    if (domains.length) {
      guest.send({
        type: 'theme.get.result', id: 'colors',
        theme: { colors: { background: '#112233', text: '#ffff00', primary: '#dd3322' } },
      });
    }
    const before = frame;
    guest.input({ type: 'action', id: action });
    assert.equal(requested, 1);
    assert.equal(frame, before);
    guest.input({ type: 'frame', time: 50 });
    assert.deepEqual([...frame.slice(0, 4)], ink);
    assert.deepEqual([...before.slice(0, 4)], [23, 24, 40, 255]);
    guest.close();
  }
});

test('headless INC echo round trips projection values without a shell dependency', async () => {
  const { valid } = JSON.parse(readFileSync(new URL('../../test/codec-vectors.json', import.meta.url)));
  const module = await WebAssembly.compile(bytes('echo'));
  assert.deepEqual(WebAssembly.Module.imports(module).map(i => i.name), ['send']);
  for (const domains of [['inc'], ['inc', 'shell']]) {
    const messages = [];
    const guest = await createTestGuest({
      bytes: bytes('echo'), domains, onMessage: message => messages.push(message),
    });
    assert.deepEqual(messages.splice(0), domains.includes('shell') ? [{ type: 'shell.ready' }] : []);
    function echo(value, ready) {
      guest.send({
        type: 'inc.channel.event', channelId: 'c1', sender: 'peer',
        payload: { type: 'echo', value },
      });
      assert.deepEqual(messages.splice(0), [{
        type: 'inc.channel.emit', channelId: 'c1', payload: { type: 'response', value, ready },
      }]);
    }
    for (const { hex } of valid) echo(decode(Buffer.from(hex, 'hex')), false);
    if (domains.includes('shell')) {
      guest.send({ type: 'shell.init', capabilities: { domains }, services: [] });
      echo(new Float32Array([1, -0, 0.125]), true);
    }
    guest.close();
  }
});

test('guest memory growth and reuse preserve typed arrays and submitted byte ownership', async () => {
  const values = [];
  const guest = await createTestGuest({
    bytes: bytes('echo'), domains: ['inc'],
    onMessage: message => values.push(message.payload.value),
  });
  const echo = value => guest.send({
    type: 'inc.channel.event', channelId: 'c1', sender: 'peer',
    payload: { type: 'echo', value },
  });
  const bits = new Uint32Array([0x7fc00001, 0x80000000, 0x3f800000]);
  echo(new Float32Array(bits.buffer));
  const large = new Uint8Array(1024 * 1024);
  large[0] = 9;
  large[large.length - 1] = 231;
  echo(large);
  large.fill(0);
  for (const Type of [Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array,
    Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array]) {
    const input = new Type([4, 5, 6, 7]).subarray(1, 3);
    echo(input);
    assert.deepEqual(values.at(-1), input);
  }
  assert.deepEqual(new Uint32Array(values[0].buffer), bits);
  assert.equal(values[1][0], 9);
  assert.equal(values[1].at(-1), 231);
  guest.close();
});
