import { MAX_MODULE_BYTES } from './validate.js';

/** Snapshot metadata before any asynchronous approval or WebAssembly work. */
export const MAX_MANIFEST_BYTES = 256 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
const domainPattern = /^[a-z][a-z0-9-]*$/;
const singleton = new Set(['projection', 'm', 'x', 'ox', 'size', 'surface', 'title', 'url']);

function requireField(condition, field) {
  if (!condition) throw new TypeError('Invalid WASM manifest ' + field);
}

function text(value) {
  return typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value);
}

/** Parse structure only. Trust is established separately by prepareWasm. */
export function parseManifest(input) {
  requireField(input && typeof input === 'object' && !Array.isArray(input), 'event');
  const { kind, created_at, content, tags, pubkey, id, sig } = input;
  requireField(kind === 1063, 'kind');
  requireField(Number.isSafeInteger(created_at) && created_at >= 0, 'created_at');
  requireField(text(content) && content.trim(), 'description');
  requireField(Array.isArray(tags), 'tags');

  // Do not retain unsigned fields, getters, custom serialization or verification
  // cache symbols. A verifier always sees a fresh copy of the exact signed fields.
  const event = { kind, created_at, content, tags: [] };
  const signed = 'pubkey' in input || 'id' in input || 'sig' in input;
  if (signed) {
    requireField(text(pubkey) && hashPattern.test(pubkey), 'pubkey');
    requireField(text(id) && hashPattern.test(id), 'id');
    requireField(text(sig) && /^[a-f0-9]{128}$/.test(sig), 'signature');
    Object.assign(event, { pubkey, id, sig });
  }

  const fields = new Map();
  const declared = new Set();
  const required = [];
  const optional = [];
  let units = content.length;
  for (const raw of tags) {
    requireField(Array.isArray(raw) && raw.length > 0, 'tag');
    const tag = [];
    for (const item of raw) {
      requireField(text(item), 'tag value');
      units += item.length + 2;
      requireField(units <= MAX_MANIFEST_BYTES, 'length');
      tag.push(item);
    }
    const [key, value] = tag;
    if (singleton.has(key)) {
      requireField(tag.length === 2 && !fields.has(key), key + ' cardinality');
      fields.set(key, value);
    } else if (key === 'R' || key === 'O') {
      requireField(tag.length === 2 && domainPattern.test(value) && !declared.has(value), 'domain declaration');
      declared.add(value);
      (key === 'R' ? required : optional).push(value);
    }
    event.tags.push(Object.freeze(tag));
  }
  Object.freeze(event.tags);
  Object.freeze(event);
  requireField(units <= MAX_MANIFEST_BYTES &&
    new TextEncoder().encode(JSON.stringify(event)).length <= MAX_MANIFEST_BYTES, 'length');
  requireField(fields.get('projection') === 'napplet-wasm/1', 'projection');
  requireField(fields.get('m') === 'application/wasm', 'media type');
  const hash = fields.get('x');
  requireField(hash && hashPattern.test(hash) && fields.get('ox') === hash, 'artifact hash');
  const size = fields.get('size');
  requireField(size && /^[1-9][0-9]*$/.test(size) && Number(size) <= MAX_MODULE_BYTES, 'size');
  const surface = fields.get('surface');
  requireField(surface === 'none' || surface === 'rgba8', 'surface');
  const title = fields.get('title');
  requireField(title?.trim(), 'title');
  if (signed || fields.has('url')) {
    const url = fields.get('url');
    requireField(url && /^https:\/\/[^\s\\]+$/i.test(url) && URL.canParse(url), 'url');
    const location = new URL(url);
    requireField(location.hostname && !location.username && !location.password, 'url');
  }
  return Object.freeze({
    event, hash, size: Number(size), surface, title,
    required: Object.freeze(required), optional: Object.freeze(optional),
    publisher: signed ? pubkey : null, id: signed ? id : null,
  });
}

export async function hashBytes(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifyArtifact(manifest, bytes, { verifyEvent, trustedLocalHash }) {
  if (manifest.publisher !== null) {
    if (trustedLocalHash !== undefined || typeof verifyEvent !== 'function' ||
        await verifyEvent(structuredClone(manifest.event)) !== true) {
      throw new Error('WASM event signature verification failed');
    }
  } else if (verifyEvent !== undefined || trustedLocalHash !== manifest.hash) {
    throw new Error('Unsigned WASM needs an independently trusted local artifact hash');
  }
  if (manifest.size !== bytes.byteLength || await hashBytes(bytes) !== manifest.hash) {
    throw new Error('WASM artifact size or SHA-256 mismatch');
  }
}
