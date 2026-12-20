// Local integration fixture using two trusted outputs, one real Kehto shell and no audio APIs.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { chromium } from '../../wasm/node_modules/playwright/index.mjs';
process.chdir(resolve(import.meta.dirname, '../..'));
const output = resolve(import.meta.dirname, 'out');
const root = realpathSync('kehto/tests/e2e/harness/wasm');
const r = createRequire(resolve(root, 'run.mjs'));
const { build } = await import(r.resolve('vite'));
const wasmFiles = new Map();
const fixtures = {};
for (
  const [name, path, trustedLocalHash] of [
    [
      'snake',
      'wasm/examples/snake',
      process.env.SNAKE_SHA256 ?? 'c151453432ddaf0418922e50ad6781aaac9cd873e34fae6c19f4df0d226162d5',
    ],
    [
      'acid',
      'wubl/devices/acid-wasm',
      process.env.ACID_SHA256 ?? '33dab57494fc60bb748a27154159145cf1e43afba36f78e8678e72ae1a84bf45',
    ],
  ]
) {
  const buffer = readFileSync(path + '/dist/app.wasm');
  assert.equal(createHash('sha256').update(buffer).digest('hex'), trustedLocalHash);
  fixtures[name] = {
    manifest: JSON.parse(readFileSync(path + '/dist/manifest.json')),
    trustedLocalHash,
  };
  wasmFiles.set('/' + name + '.wasm', buffer);
}
const data = JSON.parse(readFileSync(resolve(output, 'trials.json'))).find((row) =>
  row.sampleRate === 48000
);
assert.equal(data.blocks.length, 1200);
const workload = { packets: data.turns.slice(2).map((t) => t[1].payload), digests: data.blocks };
async function run(bridge, prepareWasm, fixtures, theme, requests) {
  function check(v, msg) {
    if (!v) throw new Error(msg);
  }
  check(!window.AudioContext && !window.webkitAudioContext && !window.Audio, 'Audio not disabled');
  const get = (id) => document.getElementById(id);
  const failures = [];
  const sessions = () => bridge.runtime.sessionRegistry.getAllEntries().length;
  async function mount(name, domains) {
    return bridge.mountWasm({
      ...fixtures[name],
      bytes: new Uint8Array(await (await fetch('/' + name + '.wasm')).arrayBuffer()),
      prepareWasm,
      canvas: get(name),
      domains,
      onFailure(e) {
        failures.push(e.message);
      },
    });
  }
  async function wait(fn, msg) {
    const by = performance.now() + 4000;
    while (!fn() && performance.now() < by && !failures.length) {
      await new Promise((r) => setTimeout(r, 4));
    }
    check(fn() && !failures.length, msg + ' ' + JSON.stringify(failures));
  }
  const rejected = [];
  for (const [name, domains] of [['snake', ['inc', 'theme']], ['acid', ['storage', 'theme']]]) {
    try {
      const x = await mount(name, domains);
      x.close();
      throw new Error('admitted a guest with unsatisfied requirements');
    } catch (e) {
      check(e.message.includes('Required domains unavailable'), e.message);
      rejected.push(e.message);
    }
  }
  check(!sessions() && !requests.size, 'invalid guests started');
  const [snake, acid] = await Promise.all([
    mount('snake', ['storage', 'theme']),
    mount('acid', ['inc']),
  ]);
  const projection = (guest) => [...guest.domains].sort().join(' + ');
  check(
    snake.windowId !== acid.windowId && sessions() === 2 && projection(snake) === 'storage + theme' &&
      projection(acid) === 'inc',
    'wrong contract or session',
  );
  const peer = await bridge.attachHostPeer({ dTag: 'offline-parity', aggregateHash: 'd'.repeat(64) });
  const events = [];
  let wake;
  peer.port.onmessage = (e) => {
    events.push(e.data);
    wake?.();
  };
  async function next(type) {
    if (!events.length) {
      await new Promise((ok, fail) => {
        const timer = setTimeout(() => fail(new Error('waiting for ' + type + ' ' + failures)), 4000);
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          ok();
        };
      });
    }
    const first = events.shift();
    check(first?.type === type, JSON.stringify({ want: type, got: first?.type, failures }));
    return first;
  }
  const target = bridge.runtime.getIncEndpointId(acid.windowId);
  peer.port.postMessage({ type: 'inc.channel.open', target, id: 'open' });
  const { channelId } = await next('inc.channel.open.result');
  check(typeof channelId === 'string', 'channel not opened');
  async function receive() {
    const msg = await next('inc.channel.event');
    check(msg.sender === target && msg.channelId === channelId, 'source identity changed');
    return msg.payload;
  }
  const hello = await receive();
  const { packets, digests } = await (await fetch('/workload.json')).json();
  const send = async (payload) => {
    peer.port.postMessage({ type: 'inc.channel.emit', channelId, payload });
    return receive();
  };
  check(hello.type === 'hello' && hello.protocol === packets[0].protocol, 'hello mismatch');
  const ready = await send(packets[0]);
  check(ready.type === 'ready', 'not configured');
  const rgb = (id) => Array.from(get(id).getContext('2d').getImageData(0, 0, 1, 1).data).join();
  await wait(
    () =>
      get('snake').querySelector('button') && requests.has('storage.get') && requests.has('theme.get') &&
      !rgb('acid').endsWith(',0'),
    'no visible frame',
  );
  const before = rgb('snake');
  const dark = { colors: { background: '#101917', text: '#eff8eb', primary: '#b0f668' } };
  const light = { colors: { background: '#eff4eb', text: '#162e2c', primary: '#277b48' } };
  theme.publishTheme(light);
  await wait(() => rgb('snake') !== before, 'snake did not receive new palette');
  theme.publishTheme(dark);
  await wait(() => rgb('snake') === before, 'snake did not restore dark palette');
  const hex = (data) => Array.from(data, (n) => n.toString(16).padStart(2, '0')).join('');
  let frames = 0, matched = 0, peak = 0;
  async function replay(end) {
    while (matched < end) {
      const packet = packets[matched + 1];
      const block = await send(packet);
      check(
        block.t0 === packet.t0 && block.frames === packet.frames && block.pcm instanceof Float32Array &&
          block.pcm.length === block.frames * 2,
        'PCM envelope changed',
      );
      const dig = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', block.pcm)));
      check(dig === digests[matched], 'reference mismatch at block ' + matched);
      for (const value of block.pcm) peak = Math.max(peak, Math.abs(value));
      frames += block.frames;
      matched++;
    }
  }
  await replay(600);
  check(sessions() === 3 && peak > 0.01, 'inactive guest');
  check(requests.get('theme.get') === 1 && requests.get('storage.get') >= 1, 'domain scope');
  for (const [name, guest] of [['snake', snake], ['acid', acid]]) {
    const digest = fixtures[name].trustedLocalHash;
    get(name + '-domains').textContent = digest.slice(0, 9) + '…' + digest.slice(-7);
    get(name + '-contracts').textContent = projection(guest);
  }
  get('format').textContent = packets[0].sampleRate / 1000 + ' kHz · Stereo Float32';
  get('matches').textContent = matched + ' / ' + matched;
  get('count').textContent = frames.toLocaleString('en-US');
  get('status').textContent = 'Both guests running';
  get('summary').textContent = 'Two local modules · Independent workers · One Kehto bridge';
  get('sound').textContent = 'In-memory comparison · Audio disabled';
  window.captureReady = true;
  await wait(() => window.proceed, 'screenshot not requested');
  snake.close();
  check(sessions() === 2, 'first instance cleanup');
  await replay(digests.length);
  acid.close();
  await next('inc.channel.closed');
  peer.close();
  const remaining = sessions();
  bridge.destroy();
  return { rejected, matched, frames, peak, remaining, failures };
}
// Reuse the reviewed Kehto bridge setup without starting its single-guest demo.
const harness = readFileSync(resolve(root, 'guest.js'), 'utf8');
assert.equal(
  createHash('sha256').update(harness).digest('hex'),
  '20e28894477b7ae9df2155072b29e2fc45a5e85407912a923711589363fb819d',
  'Use the reviewed Kehto fixture at c3d6b88b with LF line endings.',
);
const script = harness.split('const bytes = new Uint8Array')[0] +
  '\nwindow.result = (' + run.toString() + ')(bridge,prepareWasm,' + JSON.stringify(fixtures) +
  ',theme,requests).catch(e=>{window.failure=e.message;throw e;});';
const bundle = await build({
  configFile: false,
  root,
  publicDir: false,
  logLevel: 'error',
  plugins: [{
    name: 'test-mixed-guests',
    enforce: 'pre',
    load(id) {
      if (id === resolve(root, 'guest.js')) return script;
    },
    transformIndexHtml: {
      order: 'pre',
      handler() {
        return readFileSync(resolve(import.meta.dirname, 'index.html'), 'utf8');
      },
    },
  }],
  resolve: {
    alias: {
      '@napplet/wasm': resolve('wasm/src/index.js'),
      ...(process.env.CHECK_SOURCE
        ? { '@kehto/shell': realpathSync('kehto/packages/shell/src/index.ts') }
        : {}),
    },
  },
  build: { target: 'esnext', write: false },
});
const files = new Map(
  bundle.output.map((x) => ['/' + x.fileName, x.type === 'asset' ? x.source : x.code]),
);
for (const [file, buffer] of wasmFiles) files.set(file, buffer);
files.set('/workload.json', JSON.stringify(workload));
const server = createServer(({ url }, res) => {
  const path = url === '/' ? '/index.html' : url;
  if (!files.has(path)) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': path.endsWith('.html')
      ? 'text/html'
      : path.endsWith('.wasm')
      ? 'application/wasm'
      : path.endsWith('.json')
      ? 'application/json'
      : 'text/javascript',
  }).end(files.get(path));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ headless: true, args: ['--mute-audio', '--disable-audio-output'] });
  const page = await browser.newPage({ viewport: { width: 1412, height: 770 }, deviceScaleFactor: 1.5 });
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  await page.addInitScript(() => {
    for (const key of ['Audio', 'AudioContext', 'webkitAudioContext']) {
      Object.defineProperty(globalThis, key, { value: undefined });
    }
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value() {
        throw new Error('Audio disabled');
      },
    });
  });
  await page.route(
    '**/*',
    (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.goto(origin);
  await page.waitForFunction(() => window.captureReady || window.failure, null, { timeout: 15000 });
  const failure = await page.evaluate(() => window.failure);
  if (failure) throw new Error(failure);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.locator('canvas').count(), 2);
  await page.screenshot({ path: resolve(output, 'kehto-together.png'), fullPage: true });
  const actual = await page.evaluate(() => {
    window.proceed = true;
    return window.result;
  });
  console.log(actual);
  assert.equal(actual.frames, 786101);
  assert.equal(actual.matched, 1200);
  assert.deepEqual(actual.rejected, [
    'Required domains unavailable: storage',
    'Required domains unavailable: inc',
  ]);
  assert.equal(actual.frames, workload.packets.slice(1).reduce((a, p) => a + p.frames, 0));
  assert.equal(actual.remaining, 0);
  assert.deepEqual(actual.failures, []);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server.close();
}
