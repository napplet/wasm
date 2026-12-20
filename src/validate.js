// WebAssembly.validate checks the core binary, including function bodies and
// index spaces. Reflection in browsers omits signatures, limits and start, so
// inspect those declarations directly. Nothing here instantiates the module.
export const MAX_MODULE_BYTES = 16 * 1024 * 1024;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid(reason) {
  throw new TypeError(`Invalid WASM napplet: ${reason}`);
}

class Reader {
  offset = 0;
  constructor(bytes) { this.bytes = bytes; }
  get remaining() { return this.bytes.length - this.offset; }

  byte() {
    if (!this.remaining) invalid('truncated section');
    return this.bytes[this.offset++];
  }

  take(length) {
    if (length > this.remaining) invalid('truncated section');
    const start = this.offset;
    this.offset += length;
    return this.bytes.subarray(start, this.offset);
  }

  u32() {
    // Unsigned LEB128 may have valid padding, but at most five bytes.
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28 && byte > 15) invalid('u32 overflow');
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
  }

  name() { return utf8.decode(this.take(this.u32())); }

  signatures() {
    const count = this.u32();
    if (count > this.remaining) invalid('truncated declaration vector');
    return new Int8Array(count);
  }
}

// Keep one byte per type and function. Nonnegative values are the number
// of i32 inputs to a function returning one i32. Only the receiver is void.
const RECEIVE = -1;
const OTHER = -2;
const imports = new Map([
  ['has', 2], ['send', 2], ['present', 3], ['request_frame', 0], ['ui', 2],
]);

function i32Arity(section) {
  const count = section.u32();
  let allI32 = true;
  for (let i = 0; i < count; i++) {
    const t = section.byte();
    // Only the single-byte numeric, vector, funcref and externref types.
    if ((t < 0x7b || t > 0x7f) && t !== 0x70 && t !== 0x6f) invalid('unsupported value type');
    if (t !== 0x7f) allI32 = false;
  }
  return allI32 ? count : -1;
}

function readSignature(section) {
  if (section.byte() !== 0x60) invalid('expected a plain function type');
  const params = i32Arity(section);
  const results = i32Arity(section);
  if (params === 3 && results === 0) return RECEIVE;
  if (params >= 0 && params <= 3 && results === 1) return params;
  return OTHER;
}

function readImports(section, types, surface) {
  const seen = new Set();
  const count = section.u32();
  for (let i = 0; i < count; i++) {
    const namespace = section.name();
    const name = section.name();
    if (namespace !== 'napplet_v1' || !imports.has(name) || section.byte() !== 0) {
      invalid('unknown import or non-function import');
    }
    if (seen.has(name)) invalid(`duplicate import ${name}`);
    if (surface === 'none' && name !== 'has' && name !== 'send') invalid(`${name} requires rgba8`);
    if (types[section.u32()] !== imports.get(name)) invalid(`wrong signature for ${name}`);
    seen.add(name);
  }
  return count;
}

function checkLimits(section, kind, max) {
  // Flags 1 means an explicit maximum, 32-bit addressing and no sharing.
  if (section.byte() !== 1) invalid(`${kind} must be 32-bit, unshared and bounded`);
  const initial = section.u32();
  const maximum = section.u32();
  if (initial > max || maximum > max) invalid(`${kind} exceeds limit of ${max}`);
}

function checkExports(section, functions, imported, required) {
  const count = section.u32();
  for (let i = 0; i < count; i++) {
    const name = section.name();
    const kind = section.byte();
    const index = section.u32();
    if (!required.delete(name)) continue;
    if (name === 'memory') {
      if (kind !== 2 || index !== 0) invalid('memory export must be memory 0');
      continue;
    }
    // Imported functions precede the locally defined ones in the index space.
    const expected = name === 'napplet_alloc' ? 1 : RECEIVE;
    if (kind !== 0 || index < imported || functions[index - imported] !== expected) {
      invalid(`${name} must be a defined function with the correct signature`);
    }
  }
}

export function validateModule(bytes, surface) {
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer)) {
    invalid('expected private Uint8Array bytes');
  }
  if (bytes.length > MAX_MODULE_BYTES) invalid('module exceeds 16 MiB');
  if (surface !== 'none' && surface !== 'rgba8') invalid('unknown surface');
  if (!WebAssembly.validate(bytes)) invalid('malformed or unsupported WebAssembly module');

  const module = new Reader(bytes.subarray(8)); // Skip validated magic and version.
  let types = new Int8Array();
  let functions = new Int8Array();
  let imported = 0;
  const required = new Set(['memory', 'napplet_alloc', 'napplet_receive']);

  while (module.remaining) {
    const id = module.byte();
    const body = module.take(module.u32());
    if (id === 8) invalid('start section is forbidden');
    if (id === 0 || id === 6 || id > 7) continue;

    const section = new Reader(body);
    if (id === 1) {
      types = section.signatures();
      for (let i = 0; i < types.length; i++) types[i] = readSignature(section);
    } else if (id === 2) {
      imported = readImports(section, types, surface);
    } else if (id === 3) {
      functions = section.signatures();
      for (let i = 0; i < functions.length; i++) functions[i] = types[section.u32()];
    } else if (id === 4) {
      const count = section.u32();
      if (count > 1 || (count && section.byte() !== 0x70)) invalid('expected at most one funcref table');
      if (count) checkLimits(section, 'table', 65536);
    } else if (id === 5) {
      if (section.u32() !== 1) invalid('expected one memory');
      checkLimits(section, 'memory', 1024);
    } else if (id === 7) {
      checkExports(section, functions, imported, required);
    }
    if (section.remaining) invalid('unrecognized declaration');
  }
  if (required.size) invalid(`missing export: ${[...required].join(', ')}`);
}
