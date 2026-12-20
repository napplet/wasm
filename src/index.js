import { encode, MAX_BYTES } from './codec.js';
import { domainOf } from './instance.js';
import { parseManifest, verifyArtifact } from './manifest.js';
import { createSurface } from './surface.js';
import { validateModule, MAX_MODULE_BYTES } from './validate.js';

export { parseManifest, hashBytes } from './manifest.js';

// The router checks every subscriber before starting a topic fan-out. A
// preflight never posts to a worker, grants a domain or reserves a queue slot.
function canDeliver(message, domains, room) {
  try {
    if (!domains.includes(domainOf(message))) return false;
    const size = encode(message).byteLength;
    return !room || room(message, size);
  } catch {
    return false;
  }
}

export async function prepareWasm(options) {
  const { bytes, manifest: input } = options;
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) ||
      bytes.byteLength > MAX_MODULE_BYTES) {
    throw new TypeError('Expected a private Uint8Array of at most 16 MiB');
  }
  // Take an owned copy, including when bytes is a Buffer or subarray.
  const snapshot = new Uint8Array(bytes);
  const manifest = parseManifest(input);
  await verifyArtifact(manifest, snapshot, options);
  validateModule(snapshot, manifest.surface);
  const module = await WebAssembly.compile(snapshot);
  const declared = [...manifest.required, ...manifest.optional];
  return Object.freeze({
    manifest,
    canDeliver: message => canDeliver(message, declared),
    async start(options) {
      const offered = new Set(options.domains);
      const missing = manifest.required.filter(domain => !offered.has(domain));
      if (missing.length) throw new Error('Missing required domains: ' + missing.join(', '));
      const domains = Object.freeze([...manifest.required, ...manifest.optional.filter(d => offered.has(d))]);
      if (manifest.surface === 'rgba8' && !options.canvas) throw new Error('Guest requires a canvas');
      if (typeof options.onMessage !== 'function') throw new TypeError('Missing onMessage handler');
      return start(module, manifest, domains, options);
    },
  });
}

function createWorker() {
  return new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
}

function validEnvironment(message, domains) {
  const list = message.capabilities?.domains;
  return Array.isArray(list) && list.length === domains.length &&
    domains.every(domain => list.includes(domain)) &&
    Array.isArray(message.services) && message.services.every(service => typeof service === 'string') &&
    !Object.hasOwn(message, 'id');
}

// A turn holds exactly one delivery. Waiting for its completion bounds the
// worker's own message queue and gives each invocation a separate watchdog.
function start(module, manifest, domains, {
  onMessage, onClose, workerFactory = createWorker, signal, canvas, timeoutMs = 3000,
}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
    throw new RangeError('Invalid WASM timeout');
  }
  signal?.throwIfAborted();
  const worker = workerFactory();
  const queue = [];
  let queuedBytes = 0;
  let pending = 0;
  let receivedInit = false;
  let closed = false;
  let busy = true;
  let booting = true;
  let surface;
  let watchdog;
  let resolveStart, rejectStart;
  const started = new Promise((resolve, reject) => {
    resolveStart = resolve;
    rejectStart = reject;
  });

  function stop(error) {
    if (closed) return;
    closed = true;
    clearTimeout(watchdog);
    signal?.removeEventListener('abort', abort);
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    queue.length = 0;
    surface?.dispose();
    if (booting) rejectStart(error ?? new Error('Guest closed during startup'));
    onClose?.(error);
  }

  function fail(reason) {
    stop(reason instanceof Error ? reason : new Error(String(reason)));
  }

  function abort() {
    fail(signal.reason);
  }

  function post(turn) {
    busy = true;
    watchdog = setTimeout(() => fail(new Error('WASM guest timed out')), timeoutMs);
    worker.postMessage(turn, [turn.data.buffer]);
  }

  function room(message, size) {
    // Preserve ordering when ordinary capacity runs out. Reserve a bounded
    // tail for 32 channel closures, including a reason, after a failed handoff.
    const terminal = message.type === 'inc.channel.closed';
    return !busy || (queue.length < 256 + (terminal ? 32 : 0) &&
      queuedBytes + size <= 2 * MAX_BYTES + (terminal ? 65536 : 0));
  }

  function enqueue(kind, value) {
    if (closed) throw new Error('WASM endpoint closed');
    let data;
    try {
      data = encode(value);
      if (!room(value, data.length)) throw new Error('WASM delivery queue full');
    } catch (error) {
      // A refused open or channel event is reported synchronously so the
      // router can fail the open or close only the affected channel. A topic
      // router should have already checked every recipient with canDeliver.
      const refused = kind === 1 && (value.type === 'inc.channel.event' ||
        value.type === 'inc.channel.opened' || value.type === 'inc.event');
      if (!refused) fail(error);
      if (kind === 1) throw error;
      return;
    }
    if (busy) {
      queue.push({ kind, data });
      queuedBytes += data.length;
      return;
    }
    try {
      post({ kind, data });
    } catch (error) {
      // A broken worker port makes every delivery impossible.
      fail(error);
      if (kind === 1) throw error;
    }
  }

  const endpoint = Object.freeze({
    domains, manifest, close: () => stop(),
    canDeliver: message => !closed && canDeliver(message, domains, room),
    send(message) {
      if (closed) throw new Error('WASM endpoint closed');
      if (!domains.includes(domainOf(message))) throw new Error('Unexpected WASM delivery domain');
      if (message.type === 'shell.init') {
        if (receivedInit) return;
        if (!validEnvironment(message, domains)) throw new TypeError('Invalid shell.init');
        receivedInit = true;
      }
      enqueue(1, message);
    },
  });

  worker.onerror = event => {
    event.preventDefault();
    fail(event.message || 'WASM worker failed');
  };
  worker.onmessageerror = () => fail('WASM worker message could not be decoded');
  worker.onmessage = ({ data: turn }) => {
    if (closed) return;
    clearTimeout(watchdog);
    try {
      if (turn.failure) throw new Error(turn.failure);
      if (turn.frame) surface.present(turn.frame.rgba, turn.frame.width, turn.frame.height);
      if (turn.ui) surface.ui(turn.ui);
      if (turn.requestFrame) surface.requestFrame();
      for (const message of turn.messages) {
        if (closed) return;
        if (pending >= 256) throw new Error('Too many outstanding WASM dispatches');
        const result = onMessage(message, endpoint);
        // Dispatches can involve user approval. Do not block subsequent turns.
        if (result?.then) {
          pending++;
          Promise.resolve(result).then(() => { pending--; }, fail);
        }
      }
      if (closed) return;
      if (booting) {
        booting = false;
        resolveStart(endpoint);
      }
      const next = queue.shift();
      if (next) {
        queuedBytes -= next.data.length;
        post(next);
      } else {
        busy = false;
      }
    } catch (error) {
      fail(error);
    }
  };

  try {
    signal?.addEventListener('abort', abort, { once: true });
    signal?.throwIfAborted();
    if (manifest.surface === 'rgba8') {
      surface = createSurface(canvas, event => {
        if (!closed) enqueue(2, event);
      });
    }
    const size = surface?.size() ?? { width: 0, height: 0, scale: 1 };
    const data = encode({ domains, surface: manifest.surface, ...size, time: performance.now(), unixMs: Date.now() });
    post({ module, domains, kind: 0, data });
  } catch (error) {
    fail(error);
  }
  return started;
}
