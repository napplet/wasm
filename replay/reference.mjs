// Local additional check. Use only a reviewed Wubl checkout, at 5a889b4.
// Load the shipped Web device's pure core and the actual seeded event generator.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const root = resolve(import.meta.dirname, '../../wubl');
const req = createRequire(join(root, 'package.json'));
const { build } = req('esbuild');
assert.equal(
  new Uint8Array(new Uint16Array([1]).buffer)[0],
  1,
  'The Web reference hashes little-endian Float32 bytes',
);
const dir = join(root, 'devices/acid-wasm/test');
const suite = readFileSync(join(dir, 'parity.mjs'), 'utf8');
// Refuse changes to the source sections embedded by this revision-specific replay.
assert.equal(
  createHash('sha256').update(suite).digest('hex'),
  'd0f04b014fd6bf4a2523d91a6bf6a6f45ea480b69e386e85a34599fb09ca9cc7',
  'Use the reviewed Wubl parity suite at 5a889b44 with LF line endings.',
);
const generator = suite.slice(
  suite.indexOf('function stressEvents('),
  suite.indexOf("test('seeded note and automation stress"),
);
const seed = suite.slice(
  suite.indexOf('  let seed = 12345678;'),
  suite.indexOf('  let samples = 0;', suite.indexOf('  let seed = 12345678;')),
);
assert.ok(generator.length > 200 && seed.length > 50);
const source = [
  "import { definition } from '../../acid/src/device.ts';",
  "export { createDeviceCore } from '../../../packages/device/src/core.ts';",
  'export { definition };',
  seed,
  generator,
  'export { random, stressEvents };',
].join('\n');
const { outputFiles } = await build({
  stdin: { resolveDir: dir, contents: source },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
});
const { definition, createDeviceCore, random, stressEvents } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);
const data = [];
const peer = 'instrument-host', channelId = 'c0';
const msg = (payload) => [1, { type: 'inc.channel.event', channelId, sender: peer, payload }];
let count = 0, samples = 0;
for (const sampleRate of [32000, 44100, 48000, 88200, 96000, 192000]) {
  const turns = [[0, {
    surface: 'rgba8',
    domains: ['inc'],
    width: 320,
    height: 120,
    scale: 1,
    time: 0,
    unixMs: 0,
  }], [1, { type: 'inc.channel.opened', channelId, peer }]];
  const blocks = [];
  let reply;
  const core = createDeviceCore(definition, (r) => {
    reply = r;
  });
  const conf = {
    type: 'configure',
    protocol: core.hello.protocol,
    channels: 2,
    sampleRate,
    blockFrames: 512,
    encoding: 'f32',
  };
  core.handle(conf);
  assert.equal(reply.type, 'ready');
  turns.push(msg(conf));
  let t0 = Number.MAX_SAFE_INTEGER - 100_000_000;
  const digest = createHash('sha256');
  for (let b = 0; b < 1200; b++) {
    const frames = 1 + Math.floor(random() * 1300);
    const events = stressEvents(t0, frames, random);
    const request = { type: 'render', t0, frames, events, bpm: 120, playing: true };
    core.handle(request);
    turns.push(msg(request));
    assert.equal(reply.t0, t0);
    assert.equal(reply.pcm.length, frames * 2);
    for (const f of reply.pcm) assert.ok(Number.isFinite(f));
    const pcm = Buffer.from(reply.pcm.buffer, reply.pcm.byteOffset, reply.pcm.byteLength);
    digest.update(pcm);
    blocks.push(createHash('sha256').update(pcm).digest('hex'));
    count += events.length;
    samples += reply.pcm.length;
    t0 += frames;
  }
  data.push({ sampleRate, turns, blocks, sha256: digest.digest('hex') });
}
assert.equal(samples, 9386374);
assert.equal(count, 55848);
mkdirSync(join(import.meta.dirname, 'out'), { recursive: true });
writeFileSync(join(import.meta.dirname, 'out/trials.json'), JSON.stringify(data));
console.log('PASS', samples, 'samples from the reference Web core,', count, 'events');
