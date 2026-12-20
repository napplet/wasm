import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { validateUi } from '../src/ui.js';

test('UI is a bounded, closed data model', () => {
  const valid = { label: 'α'.repeat(512), cursor: 'crosshair', textInput: true,
    actions: [{ id: '𐍈'.repeat(32), label: 'Copy', disabled: false }] };
  assert.deepEqual(validateUi(valid), valid);
  assert.deepEqual(validateUi(Object.create(null)), { actions: [], cursor: 'default', textInput: false });
  for (const invalid of [
    null, [], 42, { label: ' ' }, { label: 'α'.repeat(513) }, { textInput: 'true' },
    { cursor: 'url(https://example.invalid)' }, { html: '<b>' }, { actions: {} },
    { actions: [null] }, { actions: [{ id: 'x' }] }, { actions: [{ id: '', label: 'X' }] },
    { actions: [{ id: 'α'.repeat(65), label: 'X' }] },
    { actions: [{ id: 'x', label: 'X', onclick: 'alert(1)' }] },
    { actions: [{ id: 'x', label: 'X', disabled: 0 }] },
    { actions: [{ id: 'x', label: 'X' }, { id: 'x', label: 'Y' }] },
    { actions: Array.from({ length: 129 }, (_, i) => ({ id: String(i), label: 'x' })) },
  ]) assert.throws(() => validateUi(invalid), TypeError);
});

test('browser surfaces', async t => {
  const browser = await chromium.launch({ headless: true, args: ['--mute-audio', '--disable-audio-output'] });
  t.after(() => browser.close());
  const files = new Map();
  for (const name of ['surface.js', 'ui.js']) {
    files.set('/' + name, await readFile(new URL('../src/' + name, import.meta.url)));
  }
  async function setup(t) {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
    t.after(() => page.close());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.route('**/*', route => {
      const path = new URL(route.request().url()).pathname;
      if (files.has(path)) return route.fulfill({ contentType: 'text/javascript', body: files.get(path) });
      if (path !== '/') return route.abort();
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <style>body{margin:0}canvas{display:block;width:200px;height:120px}</style>
        <canvas aria-label="Shell" style="cursor:help"></canvas><button id="outside">Outside</button>
        <script type="module">
          import { createSurface } from './surface.js'
          window.canvas = document.querySelector('canvas')
          window.events = []
          window.mount = () => createSurface(canvas, event => events.push(event))
          window.surface = mount()
        </script>` });
    });
    await page.goto('https://surface.test/');
    assert.deepEqual(errors, []);
    return page;
  }

  await t.test('independent pixel resolution, viewport, lifecycle and frame demand', async t => {
    const page = await setup(t);
    const result = await page.evaluate(() => {
      const frame = Uint8Array.of(1, 200, 80, 10, 255, 0).subarray(1, 5);
      surface.present(frame, 1, 1);
      let duplicate;
      try { mount(); } catch (error) { duplicate = error.message; }
      surface.requestFrame();
      surface.requestFrame();
      return { duplicate, size: surface.size(), pixel: [...canvas.getContext('2d').getImageData(0, 0, 1, 1).data] };
    });
    assert.deepEqual(result, { duplicate: 'Canvas already has a surface',
      size: { width: 400, height: 240, scale: 2 }, pixel: [200, 80, 10, 255] });
    await page.waitForFunction(() => events.some(event => event.type === 'frame'));
    await page.evaluate(() => { canvas.style.display = 'none'; });
    await page.waitForFunction(() => surface.size().width === 1);
    await page.evaluate(() => surface.requestFrame());
    assert.equal(await page.evaluate(() => events.filter(event => event.type === 'frame').length), 1);
    await page.evaluate(() => { canvas.style.cssText = 'width:4000px;height:4000px'; });
    await page.waitForFunction(() => events.filter(event => event.type === 'frame').length >= 2);
    assert.deepEqual(await page.evaluate(() => surface.size()), { width: 2048, height: 2048, scale: 0.512 });
    const disposed = await page.evaluate(async () => {
      surface.ui({ label: 'Guest', textInput: true, actions: [{ id: 'x', label: 'One' }] });
      surface.requestFrame();
      surface.dispose();
      surface.dispose();
      const before = events.length;
      canvas.style.width = '200px';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const attrs = [canvas.style.cursor, canvas.getAttribute('aria-label'), canvas.tabIndex, canvas.width, canvas.height];
      mount().dispose();
      return { attrs, newEvents: events.length - before, controls: document.querySelectorAll('textarea, canvas button').length };
    });
    assert.deepEqual(disposed, { attrs: ['help', 'Shell', -1, 300, 150], newEvents: 0, controls: 0 });
  });

  await t.test('captures drags, scales pointer/wheel and scopes keys to the focused surface', async t => {
    const page = await setup(t);
    await page.mouse.move(10, 20);
    await page.mouse.down();
    await page.mouse.move(250, 50);
    await page.mouse.up();
    await page.mouse.move(20, 32);
    await page.evaluate(() => canvas.addEventListener('wheel', e => { window.nativeWheel = [e.deltaX, e.deltaY]; }));
    await page.mouse.wheel(4, 12);
    await page.waitForFunction(() => events.some(event => event.type === 'wheel'));
    await page.keyboard.press('ArrowDown');
    await page.locator('#outside').focus();
    await page.keyboard.press('x');
    const events = await page.evaluate(() => window.events);
    const down = events.find(event => event.type === 'pointerdown');
    const up = events.find(event => event.type === 'pointerup');
    const wheel = events.find(event => event.type === 'wheel');
    assert.deepEqual([down.x, down.y, down.buttons, down.pointerType], [20, 40, 1, 'mouse']);
    assert.deepEqual([up.x, up.y, up.buttons], [500, 100, 0]);
    assert.deepEqual([wheel.x, wheel.y, wheel.deltaMode], [40, 64, 0]);
    assert.deepEqual([wheel.deltaX, wheel.deltaY], await page.evaluate(() => window.nativeWheel));
    assert.deepEqual(events.filter(event => event.type === 'keydown').map(event => event.key), ['ArrowDown']);
    assert.deepEqual(events.filter(event => ['focus', 'blur'].includes(event.type)).map(event => event.type), ['focus', 'blur']);
    assert.ok(events.every((event, i) => event.time >= (events[i - 1]?.time ?? 0)));
  });

  await t.test('actions are accessible, text only and stable across updates', async t => {
    const page = await setup(t);
    await page.evaluate(() => {
      surface.ui({ label: 'Game', cursor: 'grab',
        actions: [{ id: 'first', label: '<img src=x>' }, { id: 'last', label: 'Stop', disabled: true }] });
      canvas.focus();
    });
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    assert.ok(nodes.some(node => node.role.value === 'button' && node.name?.value === '<img src=x>'));
    assert.equal(await page.locator('img').count(), 0);
    await page.keyboard.press('Tab');
    await page.evaluate(() => {
      surface.ui({ actions: [{ id: 'first', label: 'Play' }, { id: 'last', label: 'Stop', disabled: true }] });
      canvas.querySelector('button[disabled]').click();
    });
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Play');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'outside');
    assert.deepEqual(await page.evaluate(() => events.filter(e => ['focus', 'blur', 'action'].includes(e.type))
      .map(e => e.id ?? e.type)), ['focus', 'first', 'blur']);
    assert.deepEqual(await page.evaluate(() => [canvas.style.cursor, canvas.getAttribute('aria-label')]), ['default', 'Shell']);
  });

  await t.test('opted-in input commits IME text once, preserves outside focus and releases Tab', async t => {
    const page = await setup(t);
    await page.locator('#outside').focus();
    await page.evaluate(() => surface.ui({ label: 'Chat', textInput: true }));
    assert.equal(await page.evaluate(() => document.activeElement.id), 'outside');
    await page.mouse.click(50, 20);
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'TEXTAREA');
    await page.keyboard.type('a');
    await page.keyboard.insertText('é');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'て', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '手' });
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'outside');
    await page.keyboard.type('q');
    assert.deepEqual(await page.evaluate(() => events.filter(e => e.type === 'text').map(e => e.text)), ['a', 'é', '手']);
    assert.ok(await page.evaluate(() => events.some(e => e.type === 'composition' && e.text === 'て')));
    await page.evaluate(() => surface.ui({}));
    assert.equal(await page.locator('textarea').count(), 0);
  });

  await t.test('a guest cannot claim another surface’s focus or retain input after it is hidden', async t => {
    const page = await setup(t);
    await page.evaluate(async () => {
      const second = document.createElement('canvas');
      second.id = 'second';
      canvas.after(second);
      const { createSurface } = await import('./surface.js');
      window.otherEvents = [];
      window.other = createSurface(second, event => otherEvents.push(event));
    });
    await page.mouse.click(10, 10);
    await page.evaluate(() => {
      surface.ui({ textInput: true });
      other.ui({ textInput: true });
    });
    await page.keyboard.type('x');
    await page.mouse.click(10, 130);
    await page.keyboard.type('y');
    await page.evaluate(() => { document.querySelector('#second').style.visibility = 'hidden'; });
    await page.keyboard.type('z');
    const result = await page.evaluate(() => {
      const sample = log => log.filter(e => ['text','keydown'].includes(e.type)).map(e => e.key ?? e.text);
      return [sample(events), sample(otherEvents)];
    });
    assert.deepEqual(result, [['x', 'x'], ['y', 'y']]);
    await page.evaluate(() => { other.dispose(); surface.dispose(); });
    assert.equal(await page.locator('textarea').count(), 0);
  });

  await t.test('size follows the shell, including DPI changes, even for an intrinsic canvas', async t => {
    const page = await setup(t);
    await page.evaluate(() => {
      canvas.style.width = 'auto';
      canvas.style.height = 'auto';
      surface.present(new Uint8Array(4 * 17 * 811), 17, 811);
    });
    await page.waitForFunction(() => surface.size().width === 600);
    assert.deepEqual(await page.evaluate(() => surface.size()), { width: 600, height: 300, scale: 2 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 800, height: 600, deviceScaleFactor: 3, mobile: false,
    });
    // CDP can change DPR without firing either resize or a media query.
    await page.evaluate(() => surface.requestFrame());
    await page.waitForFunction(() => surface.size().scale === 3);
    assert.deepEqual(await page.evaluate(() => surface.size()), { width: 900, height: 450, scale: 3 });
    assert.equal(await page.evaluate(() => canvas.getBoundingClientRect().width), 300);
    await page.evaluate(() => {
      document.body.style.transform = 'scale(0.5)';
      surface.requestFrame();
    });
    await page.waitForFunction(() => surface.size().width === 450);
    assert.deepEqual(await page.evaluate(() => surface.size()), { width: 450, height: 225, scale: 3 });
  });

  await t.test('native touch contacts, cancellations and lost capture stay scoped to the guest', async t => {
    const page = await setup(t);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    const first = { x: 10, y: 30, id: 1, force: 0.25 };
    const second = { x: 90, y: 90, id: 2, force: 0.75 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first, second] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    const pointers = await page.evaluate(() => events.filter(e => e.pointerType === 'touch'));
    assert.deepEqual(pointers.map(e => e.type), ['pointerdown', 'pointerdown', 'pointercancel', 'pointercancel']);
    assert.notEqual(pointers[0].pointerId, pointers[1].pointerId);
    assert.deepEqual(pointers.slice(0, 2).map(e => [e.x, e.y]), [[20, 60], [180, 180]]);
  });
});
