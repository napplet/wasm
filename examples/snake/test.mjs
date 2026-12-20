// Exercise a trusted local build in process. No relays, network or signing.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createTestGuest } from '@napplet/wasm/testing';

const bytes = await readFile(new URL('./dist/app.wasm', import.meta.url));
// At this seed the first apple is directly ahead of the starting head.
const unixMs = 1700000000532;

async function start(domains) {
  const calls = [];
  const screen = {};
  const guest = await createTestGuest({
    bytes, domains, surface: 'rgba8', width: 320, height: 180, unixMs,
    onMessage(message) { calls.push(message); },
    onUi(ui) { screen.ui = ui; },
    onPresent(rgba, width, height) {
      assert.equal(rgba.length, width * height * 4);
      screen.size = [width, height];
      screen.corner = Array.from(rgba.slice(0, 4));
    },
  });
  const reply = (request, values) => guest.send({
    type: request.type + '.result', id: request.id, ...values,
  });
  const action = id => guest.input({ type: 'action', id });
  const frame = time => guest.input({ type: 'frame', time });
  return { guest, calls, screen, reply, action, frame };
}

test('storage alone supports play, pause, resize and persistent best', async () => {
  const { guest, calls, screen, reply, action, frame } = await start(['storage']);
  assert.deepEqual(calls.map(r => [r.type, r.key]), [
    ['storage.get', 'snake-best-v1'], ['storage.get', 'snake-published-scores-v1'],
  ]);
  for (const r of calls) reply(r, { value: null });
  guest.input({ type: 'resize', width: 200, height: 160, scale: 1 });
  assert.deepEqual(screen.size, [200, 160]);
  assert.match(screen.ui.label, /Ready/);
  action('right');
  frame(112);
  assert.match(screen.ui.label, /Playing. Score 10/);
  guest.input({ type: 'keydown', key: ' ', time: 112 });
  frame(5112);
  assert.match(screen.ui.label, /Paused/);
  guest.input({ type: 'keydown', key: ' ', time: 5112 });
  for (let step = 2; step <= 16; step++) frame(5000 + step * 112);
  assert.match(screen.ui.label, /Over. Score 10. Best 10/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].type, 'storage.set');
  assert.equal(calls[2].key, 'snake-best-v1');
  assert.deepEqual(JSON.parse(calls[2].value), { score: 10, apples: 1, seconds: 2, at: unixMs + 6792 });
  reply(calls[2], {});
  action('scores');
  assert.match(screen.ui.label, /High scores. Local best 10/);
  assert.deepEqual(screen.ui.actions.map(a => a.id), ['close']);
  guest.close();
});

test('theme, identity and score sharing use only shell messages and explicit consent', async () => {
  const { guest, calls, screen, reply, action, frame } = await start([
    'storage', 'theme', 'identity', 'outbox', 'resource',
  ]);
  const user = 'a'.repeat(64);
  const avatar = 'https://example.test/portrait.png';
  for (const r of calls) {
    switch (r.type) {
      case 'storage.get': reply(r, { value: null }); break;
      case 'theme.get': reply(r, { theme: { colors: {
        background: '#eff4eb', text: '#162e2c', primary: '#277b48',
      } } }); break;
      case 'identity.getPublicKey': reply(r, { pubkey: user }); break;
      case 'identity.getProfile': reply(r, { profile: { name: 'Test player', picture: avatar } }); break;
      case 'resource.bytes':
        assert.equal(r.url, avatar);
        guest.send({ type: 'resource.bytes.error', id: r.id, error: 'denied' });
        break;
      case 'outbox.query': reply(r, { events: [] }); break;
      default: assert.fail(r.type);
    }
  }
  assert.equal(calls.filter(r => r.type === 'resource.bytes').length, 1);
  const [all, mine] = calls.filter(r => r.type === 'outbox.query');
  assert.deepEqual(all.filters[0]['#d'], ['snake-scoreboard']);
  assert.equal(all.options.authors, undefined);
  assert.deepEqual(mine.filters[0].authors, [user]);
  frame(0);
  assert.deepEqual(screen.corner, [239, 244, 235, 255]);
  action('play');
  for (let step = 1; step <= 16; step++) frame(step * 112);
  assert.match(screen.ui.label, /Review score. 10 points.*Test player. Share publicly/);
  const published = () => calls.filter(r => r.type === 'outbox.publish');
  assert.equal(published().length, 0);
  // Pressing a button and dragging off it cancels the gesture.
  guest.input({ type: 'pointerdown', x: 255, y: 158 });
  guest.input({ type: 'pointerup', x: 10, y: 10 });
  assert.equal(published().length, 0);
  action('publish');
  action('publish');
  assert.equal(published().length, 1);
  const [request] = published();
  assert.deepEqual(Object.keys(request.event).sort(), ['content', 'created_at', 'kind', 'tags']);
  assert.equal(request.event.kind, 30315);
  assert.deepEqual(request.event.tags[0], ['d', 'snake-scoreboard']);
  assert.deepEqual(JSON.parse(request.event.content), {
    game: 'snake', score: 10, apples: 1, duration: 2, board: '24x24', mode: 'classic',
  });
  reply(request, { ok: false, error: 'policy denied' });
  frame(1800);
  assert.match(screen.ui.label, /Not published/);
  assert.equal(published().length, 1);
  guest.close();
});

test('fresh outbox results distinguish cached rows and protect better scores', async () => {
  const { guest, calls, screen, reply, action, frame } = await start([
    'storage', 'outbox', 'identity',
  ]);
  const user = 'b'.repeat(64);
  const event = {
    id: 'f'.repeat(64), pubkey: user, kind: 30315, created_at: 1700000000,
    tags: [['d', 'snake-scoreboard'], ['mode', 'classic'], ['board', '24x24'],
      ['score', '30'], ['apples', '3'], ['duration', '15']],
  };
  const cached = JSON.stringify([{
    id: event.id, author: user, createdAt: event.created_at, score: 30, seconds: 15,
    apples: 3, live: true,
  }]);
  for (const r of calls) {
    if (r.type === 'storage.get') reply(r, { value: r.key === 'snake-best-v1' ? null : cached });
    if (r.type === 'identity.getPublicKey') reply(r, { pubkey: user });
    if (r.type === 'identity.getProfile') reply(r, { profile: null });
  }
  action('scores');
  assert.match(screen.ui.label, /30 points. Cached/);
  const results = () => calls.filter(r => r.type === 'outbox.query');
  assert.equal(results().length, 2);
  for (const r of results()) reply(r, { events: [{ event }] });
  frame(0);
  assert.match(screen.ui.label, /30 points. Nostr/);
  assert.equal(screen.ui.label.match(/30 points/g).length, 1);
  action('refresh');
  assert.match(screen.ui.label, /30 points. Cached/);
  assert.equal(results().length, 4);
  for (const r of results().slice(2)) reply(r, { events: [], incomplete: true });
  action('close');
  action('play');
  for (let step = 1; step <= 16; step++) frame(step * 112);
  assert.match(screen.ui.label, /Review score. 10 points.*Best kept/);
  assert.equal(screen.ui.actions.find(a => a.id === 'publish').disabled, true);
  action('publish');
  assert.equal(calls.some(r => r.type === 'outbox.publish'), false);
  guest.close();
});

test('both licenses travel with the standalone guest', async () => {
  const mod = await WebAssembly.compile(bytes);
  for (const [section, file] of [['license.MIT', 'LICENSE'], ['license.OFL', 'font/OFL.txt']]) {
    const [license] = WebAssembly.Module.customSections(mod, section);
    assert.deepEqual(Buffer.from(license), await readFile(new URL(file, import.meta.url)));
  }
});
