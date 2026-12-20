// Compare trusted fixture builds under two independent hosts. Drive the real
// browser worker directly so both receive exactly the same deterministic times.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { preview } from '../../examples/preview/serve.mjs';

const here = path => fileURLToPath(new URL(path, import.meta.url));
const cases = JSON.parse(await readFile(here('./turns.json'), 'utf8'));
const native = JSON.parse(execFileSync(process.env.PYTHON || 'python3', [
  '-B', here('./wasmtime_host.py'),
], { encoding: 'utf8', timeout: 30_000 }));

async function replay(inputs) {
  async function digest(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
  }
  const { encode } = await import('/src/codec.js');
  const bytes = await (await fetch('/app.wasm')).arrayBuffer();
  const module = await WebAssembly.compile(bytes);
  const worker = new Worker('/src/worker.js', { type: 'module' });
  const turns = [];
  try {
    for (const [kind, value] of inputs) {
      const turn = await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('Worker timeout')), 5000);
        worker.onerror = event => reject(new Error(event.message));
        worker.onmessage = ({ data }) => {
          clearTimeout(deadline);
          if (data.failure) reject(new Error(data.failure));
          else resolve(data);
        };
        const packet = { kind, data: encode(value) };
        if (kind === 0) Object.assign(packet, { module, domains: value.domains });
        worker.postMessage(packet);
      });
      if (turn.frame) {
        const { width, height, rgba } = turn.frame;
        turn.frame = { width, height, sha256: await digest(rgba) };
      }
      turns.push(turn);
    }
    return { module: await digest(bytes), turns };
  } finally {
    worker.terminate();
  }
}

const engine = process.argv[2] ?? 'chromium';
const options = new Map([
  ['chromium', [chromium, { args: ['--mute-audio', '--disable-audio-output'] }]],
  ['firefox', [firefox, { firefoxUserPrefs: { 'media.volume_scale': '0.0', 'dom.webaudio.enabled': false } }]],
  ['webkit', [webkit, {}]],
]);
if (!options.has(engine)) throw new Error('Choose chromium, firefox or webkit');
const [launcher, settings] = options.get(engine);
const browser = await launcher.launch({ headless: true, ...settings });
try {
  for (const [name, inputs] of Object.entries(cases)) {
    const distDir = here('../../examples/' + name + '/dist');
    const { server, url } = await preview({ distDir });
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => {
        for (const name of ['Audio', 'AudioContext', 'webkitAudioContext']) {
          Object.defineProperty(globalThis, name, { value: undefined });
        }
      });
      // The preview serves only checked local bytes. Skip the interactive UI.
      await page.route(url + '/preview.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }));
      await page.goto(url);
      const web = await page.evaluate(replay, inputs);
      assert.deepEqual(web, native[name], name + ' disagreed between ' + engine + ' and Wasmtime');
      const frames = web.turns.filter(t => t.frame);
      if (name === 'theme-reader') {
        assert.deepEqual(web.turns.flatMap(t => t.messages), [{ type: 'theme.get', id: 'q1' }]);
        assert.equal(frames.length, 0);
      } else {
        assert.equal(name, 'snake');
        assert.equal(frames.length, 8);
        const messages = web.turns.flatMap(t => t.messages);
        assert.deepEqual(messages.map(m => [m.type, m.id]), [
          ['storage.get', 's1'], ['storage.get', 's2'], ['theme.get', 's3'],
        ]);
        assert.ok(web.turns.some(t => t.ui?.label.includes('Paused. Score 10')));
        assert.ok(web.turns.some(t => t.requestFrame));
        assert.deepEqual([...new Set(frames.map(t => t.frame.width))], [640, 960]);
        assert.ok(new Set(frames.map(t => t.frame.sha256)).size >= 6);
      }
      console.log('PASS', engine, name, web.module, web.turns.length, 'turns,', frames.length, 'matching RGBA frames');
    } finally {
      await page.close();
      server.close();
    }
  }
} finally {
  await browser.close();
}
