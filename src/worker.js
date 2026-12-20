import { instantiate } from './instance.js';

// Only trusted package code runs in the worker's JS realm. Guest code runs
// inside its private WebAssembly instance, with no reference to this port.
let receive;
self.onmessage = ({ data: { module, domains, kind, data } }) => {
  try {
    if (kind === 0) receive = instantiate(module, domains);
    const turn = receive(kind, data);
    self.postMessage(turn, turn.frame ? [turn.frame.rgba.buffer] : []);
  } catch (error) {
    self.postMessage({ failure: String(error) });
    self.close();
  }
};
