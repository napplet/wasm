// The projection's definite-length subset of RFC 8949 and RFC 8746.
export const MAX_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 64;
export const MAX_ITEMS = 262144;
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const types = new Map([
  [64, Uint8Array], [68, Uint8ClampedArray], [72, Int8Array],
  [69, Uint16Array], [77, Int16Array], [70, Uint32Array], [78, Int32Array],
  [85, Float32Array], [86, Float64Array],
]);
const tags = new Map([...types].map(([tag, Type]) => [Type.name, tag]));
const typed = Object.getOwnPropertyDescriptors(Object.getPrototypeOf(Uint8Array.prototype));
const brand = typed[Symbol.toStringTag].get;
const bufferSize = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;

// Read the actual view range. Shadowed properties must never select unrelated
// bytes from the backing store. The ArrayBuffer getter rejects shared memory.
function viewBytes(value) {
  const buffer = typed.buffer.get.call(value);
  bufferSize.call(buffer);
  const size = typed.byteLength.get.call(value);
  if (!size) Uint8Array.prototype.values.call(value); // Reject detached or out-of-bounds views.
  return new Uint8Array(buffer, typed.byteOffset.get.call(value), size);
}

function invalid(message) {
  throw new TypeError('Invalid projection CBOR: ' + message);
}

function checkSize(size) {
  if (size > MAX_BYTES) throw new RangeError('Projection CBOR exceeds 8 MiB');
}

function checkItems(depth, count, limit = MAX_ITEMS) {
  if (depth > MAX_DEPTH || count > limit) {
    throw new RangeError('Projection CBOR exceeds depth or item limit');
  }
}

// Only ever swap an owned copy. This preserves all floating-point bit patterns.
function swap(bytes, width) {
  for (let i = 0; i < bytes.length; i += width) bytes.subarray(i, i + width).reverse();
}

function field(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
    invalid('expected an own enumerable data property');
  }
  return descriptor.value;
}

/** Encode one portable value into a new, exactly sized buffer. */
export function encode(value) {
  let bytes = new Uint8Array(256);
  let view = new DataView(bytes.buffer);
  let used = 0;
  let items = 0;
  const active = new Set();

  function reserve(length) {
    const start = used;
    used += length;
    if (used > bytes.length) {
      checkSize(used);
      const next = new Uint8Array(Math.min(MAX_BYTES, Math.max(used, bytes.length * 2)));
      next.set(bytes);
      bytes = next;
      view = new DataView(bytes.buffer);
    }
    return start;
  }

  function header(major, argument) {
    const code = argument < 24 ? argument : argument <= 0xff ? 24 :
      argument <= 0xffff ? 25 : argument <= 0xffffffff ? 26 : 27;
    const pos = reserve(code < 24 ? 1 : 1 + (1 << (code - 24)));
    bytes[pos] = (major << 5) | code;
    if (code === 24) bytes[pos + 1] = argument;
    if (code === 25) view.setUint16(pos + 1, argument);
    if (code === 26) view.setUint32(pos + 1, argument);
    if (code === 27) view.setBigUint64(pos + 1, BigInt(argument));
  }

  function writeBytes(major, source, width = 1) {
    header(major, source.byteLength);
    const pos = reserve(source.byteLength);
    bytes.set(source, pos);
    if (!littleEndian && width > 1) swap(bytes.subarray(pos, used), width);
  }

  function write(item, depth) {
    checkItems(depth, ++items);
    if (item === null || typeof item === 'boolean') {
      header(7, item === null ? 22 : item ? 21 : 20);
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) invalid('non-finite number');
      if (Number.isSafeInteger(item) && !Object.is(item, -0)) {
        if (item >= 0) header(0, item);
        else header(1, -1 - item);
      } else {
        const pos = reserve(9);
        bytes[pos] = 0xfb;
        view.setFloat64(pos + 1, item);
      }
    } else if (typeof item === 'string') {
      // Short ASCII names dominate envelope traffic. Write them in place
      // instead of allocating an intermediate Uint8Array for every key.
      if (item.length <= 64 && !/[^\x00-\x7f]/.test(item)) {
        header(3, item.length);
        const pos = reserve(item.length);
        for (let i = 0; i < item.length; i++) bytes[pos + i] = item.charCodeAt(i);
        return;
      }
      checkSize(used + item.length);
      // TextEncoder alone would silently replace unpaired surrogates.
      if (/[\ud800-\udfff]/u.test(item)) invalid('unpaired surrogate');
      writeBytes(3, utf8.encode(item));
    } else if (ArrayBuffer.isView(item)) {
      const tag = tags.get(brand.call(item));
      if (!tag) invalid('unsupported view');
      checkItems(depth + 1, ++items);
      header(6, tag);
      writeBytes(2, viewBytes(item), types.get(tag).BYTES_PER_ELEMENT);
    } else if (item instanceof ArrayBuffer) {
      writeBytes(2, new Uint8Array(item, 0, bufferSize.call(item)));
    } else if (typeof item === 'object') {
      if (active.has(item)) invalid('cyclic value');
      active.add(item);
      if (Array.isArray(item)) {
        checkItems(depth, items + item.length);
        if (Reflect.ownKeys(item).length !== item.length + 1) invalid('sparse or extended list');
        header(4, item.length);
        for (let i = 0; i < item.length; i++) write(field(item, i), depth + 1);
      } else {
        const proto = Object.getPrototypeOf(item);
        if (proto !== null && proto !== Object.prototype) invalid('expected a plain record');
        const keys = Reflect.ownKeys(item);
        checkItems(depth, items + 2 * keys.length);
        header(5, keys.length);
        for (const key of keys) {
          if (typeof key !== 'string') invalid('non-text key');
          write(key, depth + 1);
          write(field(item, key), depth + 1);
        }
      }
      active.delete(item);
    } else {
      invalid('unsupported value');
    }
  }

  write(value, 1);
  return used === bytes.length ? bytes : bytes.slice(0, used);
}

// A guest can send binary16 even on engines without DataView.getFloat16.
function half(bits) {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) invalid('non-finite number');
  return sign * (exponent ? (1024 + fraction) * 2 ** (exponent - 25) : fraction * 2 ** -24);
}

/** Decode exactly one value. No output retains views into guest memory. */
export function decode(bytes) {
  return decodeWithBudget(bytes);
}

// Bound aggregate object creation when a turn retains many small messages.
// Only successful decodes consume the caller's remaining item budget.
export function decodeWithBudget(bytes, budget) {
  const remaining = budget === undefined ? MAX_ITEMS : budget.remaining;
  if (!Number.isSafeInteger(remaining) || remaining < 0) throw new RangeError('Invalid item budget');
  const limit = Math.min(remaining, MAX_ITEMS);
  if (brand.call(bytes) !== 'Uint8Array') invalid('expected a byte sequence');
  bytes = viewBytes(bytes);
  checkSize(bytes.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  let items = 0;

  function take(length) {
    if (length > view.byteLength - pos) invalid('truncated item');
    const start = pos;
    pos += length;
    return start;
  }

  function argument(code) {
    if (code < 24) return code;
    if (code === 24) return bytes[take(1)];
    if (code === 25) return view.getUint16(take(2));
    if (code === 26) return view.getUint32(take(4));
    if (code === 27) {
      const value = Number(view.getBigUint64(take(8)));
      if (!Number.isSafeInteger(value)) invalid('unsafe integer');
      return value;
    }
    invalid('reserved or indefinite length');
  }

  function simple(code) {
    if (code === 20) return false;
    if (code === 21) return true;
    if (code === 22) return null;
    if (code === 25) return half(view.getUint16(take(2)));
    if (code !== 26 && code !== 27) invalid('unsupported simple value');
    const number = code === 26 ? view.getFloat32(take(4)) : view.getFloat64(take(8));
    if (!Number.isFinite(number)) invalid('non-finite number');
    return number;
  }

  function read(depth) {
    checkItems(depth, ++items, limit);
    const initial = bytes[take(1)];
    const major = initial >> 5;
    const code = initial & 31;
    if (major === 7) return simple(code);
    const n = argument(code);
    if (major === 0) return n;
    if (major === 1) {
      if (n === Number.MAX_SAFE_INTEGER) invalid('unsafe negative integer');
      return -1 - n;
    }
    if (major === 2 || major === 3) {
      const start = take(n);
      const data = bytes.subarray(start, pos);
      return major === 2 ? new Uint8Array(data).buffer : text.decode(data);
    }
    if (major === 6) {
      const Type = types.get(n);
      if (!Type || (bytes[pos] >> 5) !== 2) invalid('unsupported tag or tag content');
      const buffer = read(depth + 1);
      const width = Type.BYTES_PER_ELEMENT;
      if (buffer.byteLength % width) invalid('misaligned typed array');
      if (!littleEndian && width > 1) swap(new Uint8Array(buffer), width);
      return new Type(buffer);
    }

    // Reject impossible lengths up front. Never preallocate nested containers
    // from guest-declared sizes, even when each size individually fits.
    const children = major === 4 ? n : n * 2;
    checkItems(depth, items + children, limit);
    if (children > view.byteLength - pos) invalid('truncated container');
    if (major === 4) {
      const list = [];
      for (let i = 0; i < n; i++) list.push(read(depth + 1));
      return list;
    }
    const record = {};
    for (let i = 0; i < n; i++) {
      if ((bytes[pos] >> 5) !== 3) invalid('non-text key');
      const key = read(depth + 1);
      if (key in record) {
        if (Object.hasOwn(record, key)) invalid('duplicate key');
        // Shadow inherited names, including "__proto__", without invoking setters.
        Object.defineProperty(record, key, { enumerable: true, writable: true, configurable: true });
      }
      record[key] = read(depth + 1);
    }
    return record;
  }

  const result = read(1);
  if (pos !== view.byteLength) invalid('trailing bytes');
  if (budget !== undefined) budget.remaining = remaining - items;
  return result;
}
