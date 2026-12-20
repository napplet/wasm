import { encode } from './codec.js';
import { domainOf, instantiate } from './instance.js';
import { validateModule } from './validate.js';

/** In-process helper for trusted fixtures only. There is no execution deadline. */
export async function createTestGuest({
  bytes, domains, surface = 'none', onMessage, onPresent, onUi, onRequestFrame,
  width = 320, height = 180, scale = 1, time = 0, unixMs = 0,
}) {
  validateModule(bytes, surface);
  const receive = instantiate(await WebAssembly.compile(bytes), domains);
  const exposed = new Set(domains);
  let closed = false;
  function deliver(kind, value) {
    if (closed) throw new Error('Guest closed');
    const turn = receive(kind, encode(value));
    for (const message of turn.messages) onMessage(message);
    if (turn.frame) onPresent?.(turn.frame.rgba, turn.frame.width, turn.frame.height);
    if (turn.ui) onUi?.(turn.ui);
    if (turn.requestFrame) onRequestFrame?.();
  }
  deliver(0, {
    domains: [...exposed], surface, time, unixMs,
    ...(surface === 'none' ? { width: 0, height: 0, scale: 1 } : { width, height, scale }),
  });
  return {
    send(message) {
      if (!exposed.has(domainOf(message))) throw new Error('Unexpected domain');
      deliver(1, message);
    },
    input(event) {
      if (surface === 'none') throw new Error('No guest surface');
      deliver(2, { time, ...event });
    },
    close() { closed = true; },
  };
}
