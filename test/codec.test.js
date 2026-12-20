import assert from 'node:assert/strict';
import test from 'node:test';
import { decode, decodeWithBudget, encode, MAX_BYTES, MAX_ITEMS } from '../src/codec.js';
import vectors from './codec-vectors.json' with { type: 'json' };

const fromHex = (hex) => new Uint8Array(Buffer.from(hex, 'hex'));
const toHex = (bytes) => Buffer.from(bytes).toString('hex');
const roundTrip = (value) => decode(encode(value));

test('shared CBOR vectors preserve the NAP values, including omitted and null fields', () => {
  const values = {
    'theme-request': { type: 'theme.get', id: 'q1' },
    'storage-null': { type: 'storage.get.result', id: 'q1', value: null },
    'inc-omitted': { type: 'inc.emit', topic: 'napplet:note/open' },
    'inc-floats': {
      type: 'inc.channel.emit', channelId: 'a', payload: { samples: new Float32Array([1, -0.5]) },
    },
    'safe-integers': [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
    'signed-zeros': [0, -0],
    floats: [1.5, -2.5, Number.MAX_VALUE],
    'leading-bom': '\ufeff🌱',
    binary: [fromHex('0001ff').buffer, fromHex('0001ff')],
  };
  for (const { name, hex } of vectors.valid) {
    const bytes = fromHex(hex);
    assert.deepEqual(decode(bytes), values[name], name);
    assert.deepEqual(roundTrip(values[name]), values[name], name);
    for (let i = 0; i < bytes.length; i++) {
      assert.throws(() => decode(bytes.subarray(0, i)), name);
    }
  }
  for (const { name, hex } of vectors.invalid) {
    assert.throws(() => decode(fromHex(hex)), name);
  }
});

test('accepts all finite scalar widths, subnormals, integer boundaries and signed zero', () => {
  const values = [false, true, null, 0, -0, Number.MIN_VALUE, Math.PI, 1e30, -Number.MAX_VALUE];
  for (const n of [23, 24, 255, 256, 65535, 65536, 2 ** 32 - 1, 2 ** 32, 2 ** 53 - 2]) {
    values.push(n, -1 - n);
  }
  assert.deepEqual(roundTrip(values), values);
  assert.equal(decode(fromHex('f90001')), 2 ** -24);
  assert.equal(decode(fromHex('f903ff')), 1023 * 2 ** -24);
  assert.equal(decode(fromHex('f90400')), 2 ** -14);
  assert.equal(decode(fromHex('f97bff')), 65504);
  assert.equal(decode(fromHex('fa80000000')), -0);
  assert.equal(decode(fromHex('fb8000000000000000')), -0);
  assert.equal(toHex(encode(Number.MIN_SAFE_INTEGER)), '3b001ffffffffffffe');
  assert.equal(toHex(encode(Number.MAX_SAFE_INTEGER)), '1b001fffffffffffff');
  for (const hex of ['1c', '1d', '1e', '1f', '5f40ff', 'f814', 'f9fc00', 'f97e00',
    'fa7f800000', 'fb7ff0000000000000', 'fbfff8000000000000']) {
    assert.throws(() => decode(fromHex(hex)), TypeError, hex);
  }
});

test('RFC 8746 tags keep element width, little-endian bytes and NaN bits', () => {
  const samples = [
    [new Uint8Array([255]), 'd84041ff'], [new Uint8ClampedArray([255]), 'd84441ff'],
    [new Int8Array([-1]), 'd84841ff'], [new Int16Array([-2]), 'd84d42feff'],
    [new Uint16Array([0x1234]), 'd845423412'], [new Int32Array([-2]), 'd84e44feffffff'],
    [new Uint32Array([0x12345678]), 'd8464478563412'],
    [new Float32Array([1]), 'd855440000803f'], [new Float64Array([-0]), 'd856480000000000000080'],
  ];
  for (const [value, hex] of samples) {
    assert.equal(toHex(encode(value)), hex);
    assert.deepEqual(decode(fromHex(hex)), value);
  }
  const nan = 'd855440100807f';
  assert.equal(toHex(encode(decode(fromHex(nan)))), nan);
});

test('binary data uses only the visible range and neither side retains mutable aliases', () => {
  const input = new Float32Array([99, 1, -2, 99]);
  const encoded = encode(input.subarray(1, 3));
  assert.equal(encoded.buffer.byteLength, encoded.length);
  input.fill(0);
  const wrapped = Buffer.concat([Buffer.of(1), encoded, Buffer.of(2)]);
  const copy = decode(wrapped.subarray(1, -1));
  wrapped.fill(0);
  assert.deepEqual(copy, new Float32Array([1, -2]));
  const raw = fromHex('420102');
  const bytes = decode(raw);
  raw.fill(0);
  assert.deepEqual(bytes, fromHex('0102').buffer);
});

test('shadowed view properties cannot expand the visible range or substitute a buffer', () => {
  const view = Uint8Array.of(255, 0x41, 12, 255).subarray(1, 3);
  Object.defineProperties(view, {
    byteOffset: { value: 0 }, byteLength: { value: 4 },
    buffer: { get() { throw new Error('unexpected getter'); } },
    [Symbol.toStringTag]: { value: 'Int16Array' },
  });
  assert.deepEqual(roundTrip(view), Uint8Array.of(0x41, 12));
  assert.deepEqual(decode(view), Uint8Array.of(12).buffer);
  assert.throws(() => encode(Object.create(ArrayBuffer.prototype)), TypeError);
  const resizable = new ArrayBuffer(4, { maxByteLength: 8 });
  const fixed = new Uint8Array(resizable, 0, 4);
  resizable.resize(1);
  assert.throws(() => encode(fixed), TypeError);
  assert.deepEqual(roundTrip(new Uint8Array(0)), new Uint8Array(0));
});

test('map keys are exact text and cannot change the prototype', () => {
  const value = { ['__proto__']: { test: true }, constructor: false, '': 1, e: 2, '\ufeffe': 3 };
  const decoded = roundTrip(value);
  assert.deepEqual(decoded, value);
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  assert.equal(decoded.test, undefined);
  const ref = Object.assign(Object.create(null), { value: '🌱' });
  assert.deepEqual(roundTrip([ref, ref]), [{ value: '🌱' }, { value: '🌱' }]);
  assert.throws(() => decode(fromHex('62c0af')), TypeError);
});

test('unsupported inputs fail before getters or silent conversions', () => {
  let accessed = false;
  const getter = { get key() { accessed = true; return 'value'; } };
  const cycle = {};
  cycle.self = cycle;
  const detached = new ArrayBuffer(8);
  structuredClone(detached, { transfer: [detached] });
  for (const value of [
    undefined, Infinity, NaN, 1n, '\ud800', '\udfff', ['\ud800a'], Symbol('s'), () => 1,
    getter, cycle, new Map(), new Set(), new Date(), new DataView(new ArrayBuffer(1)),
    new BigUint64Array(0), new Uint8Array(new SharedArrayBuffer(1)), detached,
    { [Symbol('s')]: 1 }, { omitted: undefined }, Object.defineProperty({}, 'hidden', { value: 1 }),
    Array(2), Object.assign([1], { extra: 'lost' }),
  ]) assert.throws(() => encode(value), TypeError);
  assert.equal(accessed, false);
  assert.throws(() => decode(new Uint8Array(new SharedArrayBuffer(1))), TypeError);
});

test('8 MiB limit includes headers and rejects impossible lengths before allocation', () => {
  assert.equal(MAX_BYTES, 8388608);
  const largest = new ArrayBuffer(MAX_BYTES - 5);
  const encoded = encode(largest);
  assert.equal(encoded.length, MAX_BYTES);
  assert.equal(decode(encoded).byteLength, largest.byteLength);
  assert.throws(() => encode(new ArrayBuffer(MAX_BYTES - 4)), RangeError);
  assert.throws(() => decode(new Uint8Array(MAX_BYTES + 1)), RangeError);
  for (const hex of ['5b001fffffffffffff', '7affffffff', '9b001fffffffffffff', 'ba80000000']) {
    assert.throws(() => decode(fromHex(hex)), hex);
  }
});

test('a shared turn budget counts only complete decodes and never relaxes the frame limit', () => {
  const budget = { remaining: 6 };
  const tagged = { data: new Uint8Array(0) };
  assert.deepEqual(decodeWithBudget(encode(tagged), budget), tagged);
  assert.equal(budget.remaining, 2);
  assert.throws(() => decodeWithBudget(fromHex('0001'), budget), TypeError);
  assert.throws(() => decodeWithBudget(encode(tagged), budget), RangeError);
  assert.equal(budget.remaining, 2);
  assert.deepEqual(decodeWithBudget(encode([null]), budget), [null]);
  assert.equal(budget.remaining, 0);
  assert.throws(() => decodeWithBudget(encode(null), budget), RangeError);
  const large = { remaining: 2 * MAX_ITEMS };
  assert.throws(() => decodeWithBudget(fromHex('9a00040000'), large), RangeError);
  assert.equal(large.remaining, 2 * MAX_ITEMS);
});

test('the root, each key and each tagged byte string count against structural limits', () => {
  const nest = (levels, value) => {
    for (let i = 0; i < levels; i++) value = [value];
    return value;
  };
  assert.deepEqual(roundTrip(nest(63, 1)), nest(63, 1));
  assert.throws(() => encode(nest(64, 1)), RangeError);
  assert.throws(() => encode(nest(63, new Uint8Array(0))), RangeError);
  assert.throws(() => decode(fromHex('81'.repeat(64) + '01')), RangeError);
  assert.throws(() => decode(fromHex('81'.repeat(63) + 'd84040')), RangeError);

  // The list plus 262140 nulls and one single-pair map consume exactly 262144 items.
  const list = Array(262140).fill(null);
  list.push({ k: true });
  const bytes = encode(list);
  assert.deepEqual(decode(bytes).at(-1), { k: true });
  list.at(-1).k = new Uint8Array(0);
  assert.throws(() => encode(list), RangeError);
  const extra = new Uint8Array(bytes.length + 2);
  extra.set(bytes);
  extra.set(fromHex('d84040'), bytes.length - 1);
  assert.throws(() => decode(extra), RangeError);
});
