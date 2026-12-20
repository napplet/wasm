import { prepareWasm } from '/src/index.js';

const find = id => document.getElementById(id);
const canvas = document.querySelector('canvas');
const log = find('log');
const storage = new Map();
const available = new Set(['storage', 'theme']);
const enabled = new Set(available);
let light = false;
let current;
let generation;

function theme() {
  const colors = light
    ? { background: '#eff4eb', text: '#162e2c', primary: '#277b48' }
    : { background: '#101917', text: '#eff8eb', primary: '#b0f668' };
  return { colors };
}

function record({ type, id }, outgoing) {
  const line = document.createElement('li');
  const direction = document.createElement('b');
  direction.className = outgoing ? 'out' : '';
  direction.textContent = outgoing ? '→' : '←';
  direction.title = outgoing ? 'Guest to shell' : 'Shell to guest';
  const correlation = document.createElement('small');
  correlation.textContent = id ?? '';
  line.append(direction, type, correlation);
  log.append(line);
  if (log.children.length > 8) log.firstElementChild.remove();
}

function deliver(endpoint, message) {
  endpoint.send(message);
  record(message, false);
}

// Implements only the local demo's theme and storage profile. An embedding
// shell passes its own authenticated dispatch callback at the same seam.
function dispatch(message, endpoint) {
  const { type, id, key, value, scope = 'shared' } = message;
  record(message, true);
  if (typeof id !== 'string') throw new Error('Expected request ID');
  function reply(fields) {
    deliver(endpoint, { type: type + '.result', id, ...fields });
  }
  if (type === 'theme.get') return reply({ theme: theme() });
  if (!['instance', 'shared'].includes(scope)) throw new Error('Invalid storage scope');
  const items = scope === 'instance' ? generation.items : storage;
  if (type === 'storage.keys') return reply({ keys: [...items.keys()] });
  if (typeof key !== 'string') throw new Error('Expected storage key');
  switch (type) {
    case 'storage.get': return reply({ value: items.get(key) ?? null });
    case 'storage.remove': items.delete(key); return reply({});
    case 'storage.set':
      if (typeof value !== 'string') throw new Error('Expected storage value');
      items.set(key, value);
      return reply({});
    default: throw new Error('Unsupported preview request');
  }
}

function status(state, message = '') {
  find('state').textContent = state;
  find('state').toggleAttribute('data-live', state === 'Running');
  find('notice').textContent = message;
  if (message) canvas.hidden = true;
}

async function setup() {
  const [config, file] = await Promise.all([fetch('/local.json'), fetch('/app.wasm')]);
  const prepared = await prepareWasm({ ...await config.json(), bytes: new Uint8Array(await file.arrayBuffer()) });
  const { title, hash, size, required, optional, surface } = prepared.manifest;
  find('title').textContent = title;
  canvas.setAttribute('aria-label', title);
  find('meta').textContent = (size / 1024).toFixed(1) + ' KiB · ' + surface + ' · SHA-256';
  find('digest').textContent = hash;

  async function restart() {
    generation?.abort.abort();
    const session = { abort: new AbortController(), items: new Map() };
    generation = session;
    current = undefined;
    log.replaceChildren();
    find('theme').disabled = true;
    canvas.hidden = surface === 'none';
    status('Starting');
    try {
      const guest = await prepared.start({
        canvas, domains: [...enabled], signal: session.abort.signal, onMessage: dispatch,
        onClose(error) {
          if (session !== generation) return;
          current = undefined;
          find('theme').disabled = true;
          status('Stopped', error?.message ?? 'Guest closed');
        },
      });
      if (session !== generation) return guest.close();
      current = guest;
      find('theme').disabled = !guest.domains.includes('theme');
      status('Running', surface === 'none' ? 'Headless guest' : '');
    } catch (error) {
      if (session === generation) status('Stopped', error.message);
    }
  }

  for (const domain of [...required, ...optional]) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    const detail = document.createElement('small');
    box.type = 'checkbox';
    box.checked = enabled.has(domain);
    box.disabled = !available.has(domain);
    box.addEventListener('change', () => {
      if (box.checked) enabled.add(domain);
      else enabled.delete(domain);
      restart();
    });
    detail.textContent = required.includes(domain) ? 'Required' : 'Optional';
    label.append(domain, detail, box);
    find('contracts').append(label);
  }
  find('restart').onclick = restart;
  find('theme').onclick = () => {
    light = !light;
    find('theme').textContent = light ? 'Dark theme' : 'Light theme';
    deliver(current, { type: 'theme.changed', theme: theme() });
  };
  window.addEventListener('pagehide', () => generation?.abort.abort());
  await restart();
}

setup().catch(error => status('Stopped', error.message));
