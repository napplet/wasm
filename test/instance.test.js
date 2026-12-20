import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import wabt from 'wabt';
import { createTestGuest } from '@napplet/wasm/testing';
import { encode } from '@napplet/wasm/codec';
import { hashBytes } from '@napplet/wasm';
import { guestBytes } from './fixtures/validation/guest.js';
import { segment } from './fixtures/artifact.js';

const send = '(import "napplet_v1" "send" (func $send (param i32 i32) (result i32)))';
const receive = body => '(func (export "napplet_receive") (param i32 i32 i32) ' + body + ')';
const assertCode = (code, expected) => code + ' i32.const ' + expected + ' i32.ne if unreachable end\n';

test('WAT reference builds the exact standalone bytes from the draft', async () => {
  const source = await readFile(new URL('../examples/theme-reader/theme.wat', import.meta.url), 'utf8');
  const mod = (await wabt()).parseWat('theme.wat', source);
  const bytes = mod.toBinary({}).buffer;
  mod.destroy();
  assert.equal(bytes.length, 162);
  assert.equal(await hashBytes(bytes), '864c0a55189a064e48868981d83d3d807105e7c7d53179e468db037aca19586a');
  const messages = [];
  const guest = await createTestGuest({ bytes, domains: ['theme'], onMessage: msg => messages.push(msg) });
  guest.send({ type: 'theme.get.result', id: 'q1', theme: { colors: {
    background: '#ffffff', text: '#111111', primary: '#663399',
  } } });
  assert.deepEqual(messages, [{ type: 'theme.get', id: 'q1' }]);
});

test('exposure is local, acceptance copies bytes and memory growth invalidates no host views', async () => {
  const message = { type: 'theme.get', id: 'q1' };
  const submit = encode(message);
  const bytes = await guestBytes({
    imports: send + '(import "napplet_v1" "has" (func $has (param i32 i32) (result i32)))',
    alloc: '(func (export "napplet_alloc") (param i32) (result i32) i32.const 1 memory.grow i32.const 16 i32.shl)',
    extra: '(data (i32.const 0) "themeshell\\ff")' + segment(50, submit),
    receive: receive(
      assertCode('i32.const 0 i32.const 5 call $has', 1) +
      assertCode('i32.const 5 i32.const 5 call $has', 0) +
      assertCode('i32.const 10 i32.const 1 call $has', 0) +
      assertCode('i32.const 50 i32.const ' + submit.length + ' call $send', 0) +
      'i32.const 50 i32.const 0 i32.const 128 memory.fill i32.const 1 memory.grow drop'
    ),
  });
  const messages = [];
  await createTestGuest({ bytes, domains: ['theme'], onMessage: msg => messages.push(msg) });
  assert.deepEqual(messages, [message]);
});

test('invalid submissions have no effect and application-specific payloads remain opaque', async () => {
  const topic = { type: 'inc.emit', topic: 'ordinary?text+#', payload: { type: 'private.record', bytes: new Uint8Array([0, 3]) } };
  const request = { type: 'intent.invoke', id: 'i1', request: {
    archetype: 'note', action: 'open', convention: 'napplet:note/open', payload: { value: '01+2' },
  } };
  const cases = [
    [encode({ type: 'identity.getPublicKey', id: 'q' }), 1],
    [encode({ type: 'shell.ready' }), 2],
    [encode({ type: '.inc' }), 2],
    [encode({ type: 'inc.emit', topic: 'napplet:note/open?q=x' }), 2],
    [encode({ type: 'inc.subscribe', topic: 'napplet:note/open#bad', id: 'q' }), 2],
    [encode({ ...request, request: { ...request.request, action: 'other' } }), 2],
    [encode({ type: 'inc..emit' }), 2],
    [Uint8Array.of(0xff), 2],
    [encode(topic), 0],
    [encode(request), 0],
  ];
  let offset = 2048;
  let extra = '';
  let body = '';
  for (const [data, status] of cases) {
    extra += segment(offset, data);
    body += assertCode('i32.const ' + offset + ' i32.const ' + data.length + ' call $send', status);
    offset += data.length;
  }
  const bytes = await guestBytes({ imports: send, extra, receive: receive(body) });
  const messages = [];
  await createTestGuest({ bytes, domains: ['inc', 'shell', 'intent'], onMessage: msg => messages.push(msg) });
  assert.deepEqual(messages, [{ type: 'shell.ready' }, topic, request]);
});

test('a guest cannot submit during allocation or address outside current memory', async () => {
  const bad = [
    { alloc: '(func (export "napplet_alloc") (param i32) (result i32) i32.const -1)' },
    { alloc: '(func (export "napplet_alloc") (param i32) (result i32) i32.const 0 i32.const 0 call $send)' },
    { receive: receive('i32.const 65535 i32.const 2 call $send drop') },
    { receive: receive('i32.const 100 i32.const -1 call $send drop') },
  ];
  for (const params of bad) {
    const bytes = await guestBytes({ imports: send, ...params });
    await assert.rejects(createTestGuest({ bytes, domains: ['inc'], onMessage: assert.fail }), /out of bounds|outside/);
  }
});

test('guest output backpressure returns status 3 without dispatching the excess', async () => {
  const packet = encode({ type: 'inc.emit', topic: 'burst' });
  const request = 'i32.const 500 i32.const ' + packet.length + ' call $send';
  const bytes = await guestBytes({
    imports: send, extra: segment(500, packet),
    receive: receive(assertCode(request, 0).repeat(128) + assertCode(request, 3)),
  });
  const messages = [];
  await createTestGuest({ bytes, domains: ['inc'], onMessage: msg => messages.push(msg) });
  assert.equal(messages.length, 128);
});

test('UI and pixel imports copy valid output and reject invalid dimensions or markup', async () => {
  const model = encode({ label: 'One pixel', cursor: 'crosshair' });
  const forbidden = encode({ html: '<b>markup</b>' });
  const pixels = Uint8Array.of(1, 123, 200, 255);
  const bytes = await guestBytes({
    imports: '(import "napplet_v1" "present" (func $present (param i32 i32 i32) (result i32)))' +
      '(import "napplet_v1" "ui" (func $ui (param i32 i32) (result i32)))',
    extra: segment(1024, model) + segment(1200, forbidden) + segment(1600, pixels),
    receive: receive(
      assertCode('i32.const 1024 i32.const ' + model.length + ' call $ui', 0) +
      assertCode('i32.const 1200 i32.const ' + forbidden.length + ' call $ui', 2) +
      assertCode('i32.const 1600 i32.const 4096 i32.const 4096 call $present', 2) +
      assertCode('i32.const 1600 i32.const 1 i32.const 1 call $present', 0) +
      assertCode('i32.const 1600 i32.const 1 i32.const 1 call $present', 3) +
      'i32.const 1600 i32.const 0 i32.store'
    ),
  });
  const frames = [];
  const actions = [];
  await createTestGuest({
    bytes, domains: [], surface: 'rgba8', onMessage: assert.fail,
    onPresent: (...frame) => frames.push(frame), onUi: value => actions.push(value),
  });
  assert.deepEqual(frames, [[pixels, 1, 1]]);
  assert.deepEqual(actions, [{ label: 'One pixel', cursor: 'crosshair', textInput: false, actions: [] }]);
});

test('a topic that cannot fit a routed event fails before emission', async () => {
  // Incoming and outgoing CBOR have room for the guest's submission, but
  // the recipient also needs to fit the authenticated sender field.
  const bytes = await guestBytes({
    imports: send,
    memory: '(memory (export "memory") 128 1024)',
    receive: receive('local.get 0 if ' + assertCode('local.get 1 local.get 2 call $send', 3) + 'end'),
  });
  const guest = await createTestGuest({ bytes, domains: ['inc'], onMessage: assert.fail });
  guest.send({ type: 'inc.emit', topic: 'bulk', payload: new Uint8Array(8 * 1024 * 1024 - 64) });
  guest.send({ type: 'inc.emit', topic: 'bulk', payload: Array(262136).fill(null) });
});
