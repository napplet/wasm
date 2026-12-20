import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_MODULE_BYTES, validateModule } from '../src/validate.js';
import { guestBytes } from './fixtures/validation/guest.js';

const send = '(import "napplet_v1" "send" (func (param i32 i32) (result i32)))';
const has = '(import "napplet_v1" "has" (func (param i32 i32) (result i32)))';
const ui = [
  '(import "napplet_v1" "present" (func (param i32 i32 i32) (result i32)))',
  '(import "napplet_v1" "request_frame" (func (result i32)))',
  '(import "napplet_v1" "ui" (func (param i32 i32) (result i32)))',
];

// Confirm a refusal exercises the projection, not the engine's syntax checks.
async function refuse(options, reason, surface = 'rgba8') {
  const bytes = await guestBytes(options);
  assert.ok(WebAssembly.validate(bytes), JSON.stringify(options));
  assert.throws(() => validateModule(bytes, surface), reason, JSON.stringify(options));
}

test('admits both surfaces with any subset of the applicable imports', async () => {
  validateModule(await guestBytes(), 'none');
  validateModule(await guestBytes({ imports: send + has }), 'none');
  validateModule(await guestBytes({
    imports: has + send + ui.join(''),
    extra: `(table 25 65536 funcref)
            (global (export "__heap_base") i32 (i32.const 16))
            (func (param i32 i64 f32 f64 v128 funcref externref))`,
  }), 'rgba8');
  for (const imports of ui) await refuse({ imports }, /requires rgba8/, 'none');
});

test('accepts padded LEBs, multi-byte indexes, custom sections and subarray input', async () => {
  const bytes = await guestBytes({
    imports: send + '(func)'.repeat(140),
  }, { canonicalize_lebs: false, write_debug_names: true });
  const storage = new Uint8Array(bytes.length + 20).fill(0xff);
  storage.set(bytes, 10);
  validateModule(storage.subarray(10, -10), 'none');
});

test('rejects explicit recursion groups and long reference types even on engines supporting them', async () => {
  const bytes = await guestBytes({ extra: '(func (param externref))' });
  // The fixture starts with a short type section. Add alternate encodings
  // that WAT normally reduces to a plain function or a one-byte externref.
  function extendTypes(at, ...prefix) {
    const copy = Uint8Array.of(...bytes.subarray(0, at), ...prefix, ...bytes.subarray(at));
    copy[9] += prefix.length;
    assert.ok(WebAssembly.validate(copy));
    return copy;
  }
  const recursive = extendTypes(11, 0x4e, 1);
  const reference = extendTypes(bytes.indexOf(0x6f), 0x63);
  assert.throws(() => validateModule(recursive, 'none'), /plain function type/);
  assert.throws(() => validateModule(reference, 'none'), /value type/);
});

test('rejects any start before execution, even when the start function traps', async () => {
  await refuse({ extra: '(func $init unreachable) (start $init)' }, /start section/);
});

test('recognizes exact import names, kinds, uniqueness and signatures', async () => {
  for (const imports of [
    send.replace('napplet_v1', 'wasi_snapshot_preview1'),
    send.replace('napplet_v1', '\uFEFFnapplet_v1'),
    send.replace('send', '__proto__'),
    send.replace('send', 'constructor'),
    send.replace('send', '\uFEFFsend'),
    '(import "napplet_v1" "send" (global i32))',
    '(import "napplet_v1" "send" (table 1 1 funcref))',
  ]) await refuse({ imports }, /import/);
  await refuse({ imports: send + send }, /duplicate import/);
  await refuse({
    imports: '(import "napplet_v1" "send" (memory 1 1)) (export "memory" (memory 0))',
    memory: '',
  }, /import/);
  for (const imports of [
    send.replace('i32 i32', 'i32 i64'),
    has.replace('result i32', 'result f32'),
    ui[0].replace('i32 i32 i32', 'i32 i32'),
    ui[1].replace('result i32', 'param i32) (result i32'),
    ui[2].replace('result i32', 'result i32 i32'),
  ]) await refuse({ imports }, /signature/);
});

test('requires defined, correctly typed guest entry points and a real memory export', async () => {
  for (const field of ['memory', 'alloc', 'receive']) {
    await refuse({ [field]: '' }, /missing export/);
  }
  await refuse({ memory: '(global (export "memory") i32 (i32.const 0))' }, /memory export/);
  await refuse({ imports: send, alloc: '(export "napplet_alloc" (func 0))' }, /napplet_alloc/);
  await refuse({ alloc: '(func (export "napplet_alloc") (param f32) (result i32) unreachable)' }, /napplet_alloc/);
  await refuse({ receive: '(func (export "napplet_receive") (param i32 i32 i32) (result i32) unreachable)' }, /napplet_receive/);
  await refuse({ receive: '(func (export "napplet_receive") (param i32 i32 f32))' }, /napplet_receive/);
  await refuse({ receive: '(global (export "napplet_receive") i32 (i32.const 0))' }, /napplet_receive/);
});

test('requires private, bounded wasm32 memory with no second memory', async () => {
  for (const limits of ['1', '1 1025', '1025 1025', '1 2 shared']) {
    await refuse({ memory: `(memory (export "memory") ${limits})` }, /memory/);
  }
  // Some engines already reject these features during core validation.
  for (const memory of [
    '(memory (export "memory") i64 1 2)',
    '(memory (export "memory") 1 2) (memory 1 2)',
  ]) {
    const bytes = await guestBytes({ memory });
    assert.throws(() => validateModule(bytes, 'none'), /memory|unsupported WebAssembly/);
  }
});

test('limits indirect calls to a single bounded funcref table', async () => {
  for (const extra of [
    '(table 1 funcref)', '(table 1 65537 funcref)',
    '(table 1 1 externref)', '(table 1 1 funcref) (table 1 1 funcref)',
  ]) await refuse({ extra }, /table/);
});

test('rejects malformed, oversized and shared input and unknown surfaces', async () => {
  const bytes = await guestBytes();
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  assert.throws(() => validateModule(shared, 'none'), /private Uint8Array/);
  assert.throws(() => validateModule(bytes, 'web'), /unknown surface/);
  assert.throws(() => validateModule(new Uint8Array(MAX_MODULE_BYTES + 1), 'none'), /16 MiB/);
  const overflow = Uint8Array.of(...bytes, 0, 0x80, 0x80, 0x80, 0x80, 0x10);
  for (const invalid of [bytes.subarray(0, 7), bytes.subarray(0, -1), overflow]) {
    assert.throws(() => validateModule(invalid, 'none'), /malformed/);
  }
});
