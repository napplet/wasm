import { decodeWithBudget, encode, MAX_BYTES, MAX_ITEMS } from './codec.js';
import { validateUi } from './ui.js';
import { MAX_MANIFEST_BYTES } from './manifest.js';

const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ACCEPTED = 0, UNAVAILABLE = 1, MALFORMED = 2, BUSY = 3;

export function domainOf(message) {
  const type = message && Object.getOwnPropertyDescriptor(message, 'type')?.value;
  return typeof type === 'string' && !Array.isArray(message)
    ? /^([a-z][a-z0-9-]*)(?:\.[A-Za-z0-9_-]+)+$/.exec(type)?.[1]
    : undefined;
}

// Only normalized identities cross this boundary. Domain handlers still
// own direction, schema, routing and authorization. Ordinary INC topics
// are opaque and can legitimately contain punctuation.
function normalized(message) {
  switch (message.type) {
    case 'inc.emit':
    case 'inc.subscribe':
    case 'inc.unsubscribe':
      return typeof message.topic === 'string' &&
        (!message.topic.startsWith('napplet:') || !/[?#]/.test(message.topic));
    case 'intent.invoke': {
      const { archetype, action, convention } = message.request ?? {};
      return typeof archetype === 'string' && typeof action === 'string' &&
        /^[^/?#]+$/.test(archetype) && /^[^/?#]+$/.test(action) &&
        convention === 'napplet:' + archetype + '/' + action;
    }
    default:
      return true;
  }
}

// A routed topic adds a sender and may expand narrow scalar floats when the
// shell re-encodes the delivery. Allow 256 UTF-8 bytes for the endpoint ID.
// For smaller packets even expanding every binary16 number to binary64 fits.
function checkTopic(value, size, items) {
  if (items <= MAX_ITEMS - 2 && size + 6 * items + 270 <= MAX_BYTES) return;
  const event = { type: 'inc.event', topic: value.topic, sender: 'x'.repeat(256) };
  if (Object.hasOwn(value, 'payload')) event.payload = value.payload;
  encode(event);
}

/**
 * The caller validates the module and controls the execution deadline. Only
 * used inside the dedicated worker or the explicitly trusted test harness.
 */
export function instantiate(module, domains) {
  const exposed = new Set(domains);
  let turn;
  let sentBytes;
  let budget;

  function view(ptr, len) {
    if (!turn) throw new Error('Guest import outside napplet_receive');
    const buffer = guest.memory.buffer;
    const offset = ptr >>> 0;
    const size = len >>> 0;
    if (offset > buffer.byteLength || size > buffer.byteLength - offset) {
      throw new RangeError('Guest memory access out of bounds');
    }
    return new Uint8Array(buffer, offset, size);
  }

  function submit(ptr, len, ui) {
    const bytes = view(ptr, len);
    if (bytes.length > MAX_BYTES - sentBytes || (!ui && turn.messages.length >= 128)) return BUSY;
    try {
      const remaining = budget.remaining;
      const value = decodeWithBudget(bytes, budget);
      if (ui) {
        turn.ui = validateUi(value);
      } else {
        const domain = domainOf(value);
        if (!domain) return MALFORMED;
        if (!exposed.has(domain)) return UNAVAILABLE;
        if (value.type === 'shell.ready' || !normalized(value)) return MALFORMED;
        if (value.type === 'inc.emit') checkTopic(value, bytes.length, remaining - budget.remaining);
        turn.messages.push(value);
      }
      sentBytes += bytes.length;
      return ACCEPTED;
    } catch (error) {
      if (error instanceof RangeError) return BUSY;
      if (error instanceof TypeError) return MALFORMED;
      throw error;
    }
  }

  const guest = new WebAssembly.Instance(module, {
    napplet_v1: {
      has(ptr, len) {
        const name = view(ptr, len);
        if (name.length > MAX_MANIFEST_BYTES) return 0;
        try { return Number(exposed.has(text.decode(name))); }
        catch { return 0; }
      },
      send: (ptr, len) => submit(ptr, len, false),
      ui: (ptr, len) => submit(ptr, len, true),
      request_frame() {
        if (!turn) throw new Error('Frame request outside napplet_receive');
        turn.requestFrame = true;
        return ACCEPTED;
      },
      present(ptr, width, height) {
        if (!turn) throw new Error('Frame outside napplet_receive');
        if (width <= 0 || width > 4096 || height <= 0 || height > 4096 ||
            width * height > 4194304) return MALFORMED;
        const pixels = view(ptr, width * height * 4);
        if (turn.frame) return BUSY;
        turn.frame = { width, height, rgba: pixels.slice() };
        return ACCEPTED;
      },
    },
  }).exports;

  return function receive(kind, data) {
    // Allocation may grow memory. Only the guest owns the scratch allocation.
    const ptr = guest.napplet_alloc(data.length);
    budget = { remaining: MAX_ITEMS };
    sentBytes = 0;
    turn = { messages: [] };
    try {
      view(ptr, data.length).set(data);
      guest.napplet_receive(kind, ptr, data.length);
      if (kind === 0 && exposed.has('shell')) turn.messages.unshift({ type: 'shell.ready' });
      return turn;
    } finally {
      turn = undefined;
    }
  };
}
