import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { guestBytes } from './fixtures/validation/guest.js';
import { artifact } from './fixtures/artifact.js';

let browser, server, url;

before(async () => {
  server = createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'");
    if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>');
    if (/^\/src\/[a-z]+\.js$/.test(req.url)) {
      try {
        const source = await readFile(new URL('..' + req.url, import.meta.url));
        res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(source);
        return;
      } catch { /* unknown module */ }
    }
    res.writeHead(404).end();
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  url = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, args: ['--mute-audio', '--disable-audio-output'] });
});

after(async () => {
  await browser?.close();
  server?.close();
});

const echo = {
  imports: '(import "napplet_v1" "send" (func $send (param i32 i32) (result i32)))',
  receive: '(func (export "napplet_receive") (param i32 i32 i32) local.get 0 if local.get 1 local.get 2 call $send drop end)',
};

async function load(t, source, tags = [['R', 'ext']]) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(url);
  const local = await artifact(await guestBytes(source), 'none', tags);
  await page.evaluate(async data => {
    const { prepareWasm } = await import('/src/index.js');
    window.ready = await prepareWasm({ ...data, bytes: Uint8Array.from(data.bytes) });
  }, { ...local, bytes: [...local.bytes] });
  return page;
}

test('admission precedes worker creation, and undeclared domains never reach the worker', async t => {
  const page = await load(t, echo, [['R', 'ext'], ['O', 'theme']]);
  await assert.rejects(page.evaluate(() => window.ready.start({
    domains: ['theme'], workerFactory() { throw new Error('started'); }, onMessage() {},
  })), /Missing required domains: ext/);
  const result = await page.evaluate(async () => {
    const endpoint = await window.ready.start({ domains: ['ext', 'shell'], onMessage() {} });
    const report = { domains: endpoint.domains, denied: [] };
    for (const type of ['shell.ready', 'theme.changed', 'ext..bad']) {
      try { endpoint.send({ type }); } catch { report.denied.push(type); }
    }
    endpoint.close();
    return report;
  });
  assert.deepEqual(result, { domains: ['ext'], denied: ['shell.ready', 'theme.changed', 'ext..bad'] });
  assert.equal(page.frames().length, 1);
});

test('one readiness exchange, synchronous replies, ordered pushes and typed array snapshots', async t => {
  const page = await load(t, echo, [['R', 'ext'], ['O', 'shell']]);
  const result = await page.evaluate(async () => {
    const events = [];
    const done = Promise.withResolvers();
    const endpoint = await window.ready.start({
      domains: ['shell', 'ext', 'theme'],
      onMessage(message, peer) {
        events.push(message);
        if (message.type === 'shell.ready') {
          // A shell may reply in the same call stack, before start() resolves.
          const init = { type: 'shell.init', services: ['example'], capabilities: { domains: [...peer.domains] } };
          try { peer.send({ ...init, id: 'invalid' }); } catch { events.push('invalid init'); }
          peer.send(init);
          peer.send({ ...init, services: ['duplicate'] });
          const samples = new Float32Array([-0, 0.125]);
          peer.send({ type: 'ext.signal', id: 'q', samples });
          samples.fill(4);
          peer.send({ type: 'ext.finish' });
        } else if (message.type === 'ext.finish') done.resolve();
      },
    });
    await done.promise;
    endpoint.close();
    return events.map(event => event.samples ? [event.type, Object.is(event.samples[0], -0),
      event.samples instanceof Float32Array, event.samples[1]] : event);
  });
  assert.deepEqual(result, [
    { type: 'shell.ready' }, 'invalid init',
    { type: 'shell.init', services: ['example'], capabilities: { domains: ['ext', 'shell'] } },
    ['ext.signal', true, true, 0.125], { type: 'ext.finish' },
  ]);
});

test('independent endpoints can reuse request IDs, abort discards late deliveries', async t => {
  const page = await load(t, echo);
  const result = await page.evaluate(async () => {
    const done = Promise.withResolvers();
    const events = [];
    const controller = new AbortController();
    const a = await window.ready.start({
      domains: ['ext'], onMessage() { events.push('late'); },
      onClose(error) { events.push(error.name); }, signal: controller.signal,
    });
    const b = await window.ready.start({
      domains: ['ext'], onMessage(value) { events.push(value); done.resolve(); },
    });
    a.send({ type: 'ext.reply', id: 'q', value: 'first' });
    controller.abort();
    a.close();
    try { a.send({ type: 'ext.reply' }); } catch { events.push('closed'); }
    b.send({ type: 'ext.reply', id: 'q', value: 'second' });
    await done.promise;
    b.close();
    return events;
  });
  assert.deepEqual(result, ['AbortError', 'closed', { type: 'ext.reply', id: 'q', value: 'second' }]);
});

test('traps and infinite boot are terminated and reported exactly once', async t => {
  for (const [body, error] of [['unreachable', /unreachable/], ['loop br 0 end', /timed out/]]) {
    const page = await load(t, { receive: '(func (export "napplet_receive") (param i32 i32 i32) ' + body + ')' });
    const result = await page.evaluate(async () => {
      const events = [];
      try {
        await window.ready.start({
          domains: ['ext'], timeoutMs: 1200, onMessage() {}, onClose(e) { events.push(e.message); },
        });
      } catch (e) { events.push(e.message); }
      return events;
    });
    assert.equal(result.length, 2);
    assert.match(result[0], error);
    assert.equal(result[0], result[1]);
  }
});

test('a stuck delivery cannot outlive its deadline or fill an unbounded queue', async t => {
  const page = await load(t, {
    receive: '(func (export "napplet_receive") (param i32 i32 i32) local.get 0 if loop br 0 end end)',
  });
  const result = await page.evaluate(async () => {
    const run = async count => {
      const done = Promise.withResolvers();
      const endpoint = await window.ready.start({
        domains: ['ext'], timeoutMs: 1200, onMessage() {}, onClose(e) { done.resolve(e.message); },
      });
      let sent = 0;
      try {
        for (; sent < count; sent++) endpoint.send({ type: 'ext.wait' });
      } catch { /* delivery failure is also reported via onClose */ }
      return [sent, await done.promise];
    };
    return [await run(1), await run(500)];
  });
  assert.deepEqual(result, [[1, 'WASM guest timed out'], [257, 'WASM delivery queue full']]);
});

test('a rejected asynchronous dispatch closes its own endpoint without replay', async t => {
  const page = await load(t, echo);
  const result = await page.evaluate(async () => {
    const done = Promise.withResolvers();
    let requests = 0;
    const endpoint = await window.ready.start({
      domains: ['ext'], async onMessage() { requests++; throw new Error('dispatch unavailable'); },
      onClose(error) { done.resolve(error.message); },
    });
    endpoint.send({ type: 'ext.submit' });
    return [await done.promise, requests];
  });
  assert.deepEqual(result, ['dispatch unavailable', 1]);
});

test('INC checks the exact routed payload and a rejected channel leaves its sibling usable', async t => {
  const page = await load(t, echo, [['R', 'inc'], ['O', 'theme']]);
  const result = await page.evaluate(async () => {
    const { ready } = window;
    const done = Promise.withResolvers();
    const seen = [];
    const endpoint = await ready.start({
      domains: ['inc'],
      onMessage(message) {
        seen.push(message);
        if (message.payload === 'still open') done.resolve();
      },
      onClose: error => { if (error) done.reject(error); },
    });
    const topic = { type: 'inc.event', topic: 't', sender: 'host' };
    const probes = [
      { ...topic, payload: new Float32Array([0.75]) },
      { ...topic, payload: new Date() },
      { ...topic, payload: new Uint8Array(8 * 1024 * 1024) },
      { type: 'theme.changed' },
      { type: 'other.message' },
    ];
    const checks = probes.map(m => [ready.canDeliver(m), endpoint.canDeliver(m)]);
    for (const channelId of ['a', 'b']) {
      endpoint.send({ type: 'inc.channel.opened', channelId, peer: 'host' });
    }
    const event = { type: 'inc.channel.event', sender: 'host' };
    let refused = false;
    try { endpoint.send({ ...event, channelId: 'a', payload: new Date() }); }
    catch { refused = true; }
    endpoint.send({ type: 'inc.channel.closed', channelId: 'a', reason: 'delivery failed' });
    endpoint.send({ ...event, channelId: 'b', payload: 'still open' });
    await done.promise;
    endpoint.close();
    return { checks, refused, seen, retired: !endpoint.canDeliver(topic) };
  });
  assert.deepEqual(result, {
    checks: [[true, true], [false, false], [false, false], [true, false], [false, false]],
    refused: true, retired: true,
    seen: [
      { type: 'inc.channel.opened', channelId: 'a', peer: 'host' },
      { type: 'inc.channel.opened', channelId: 'b', peer: 'host' },
      { type: 'inc.channel.closed', channelId: 'a', reason: 'delivery failed' },
      { type: 'inc.channel.event', sender: 'host', channelId: 'b', payload: 'still open' },
    ],
  });
});

test('a full ordinary queue still accepts ordered channel closures', async t => {
  const page = await load(t, echo, [['R', 'inc']]);
  const result = await page.evaluate(async () => {
    const done = Promise.withResolvers();
    const seen = [];
    const endpoint = await window.ready.start({
      domains: ['inc'],
      onMessage(message) {
        seen.push(message.payload ?? message.channelId);
        if (message.channelId === 'closed-31') done.resolve();
      },
      onClose: error => { if (error) done.reject(error); },
    });
    const incoming = { type: 'inc.channel.event', sender: 'host', channelId: 'busy' };
    for (let i = 0; i < 257; i++) endpoint.send({ ...incoming, payload: i });
    const full = !endpoint.canDeliver(incoming);
    const refused = [];
    for (const type of ['inc.channel.event', 'inc.channel.opened']) {
      try { endpoint.send({ ...incoming, type }); } catch { refused.push(type); }
    }
    for (let i = 0; i < 32; i++) {
      endpoint.send({ type: 'inc.channel.closed', channelId: 'closed-' + i, reason: 'delivery failed' });
    }
    await done.promise;
    const drained = endpoint.canDeliver(incoming);
    endpoint.close();
    return { full, refused, seen, drained };
  });
  assert.equal(result.full, true);
  assert.deepEqual(result.refused, ['inc.channel.event', 'inc.channel.opened']);
  assert.deepEqual(result.seen, [
    ...Array.from({ length: 257 }, (_, i) => i),
    ...Array.from({ length: 32 }, (_, i) => 'closed-' + i),
  ]);
  assert.equal(result.drained, true);
});
