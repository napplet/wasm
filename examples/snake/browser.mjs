// Exercise the real isolated worker and DOM input bridge with a local build.
// Optional argument: write screenshots to this directory.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { preview } from '../preview/serve.mjs';

const destination = process.argv[2];
if (destination) await mkdir(destination, { recursive: true });
const { server, url } = await preview();
let browser;
try {
  browser = await chromium.launch({ headless: true, args: ['--mute-audio', '--disable-audio-output'] });
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  // Reuse the preview server's assets and integrity check, with a fullscreen fixture.
  await page.route('**/*', route => {
    const target = route.request().url();
    if (target === url + '/') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><style>body{margin:0}canvas{display:block;width:100vw;height:100vh;outline:none}</style><canvas></canvas>',
    });
    return new URL(target).origin === url ? route.continue() : route.abort();
  });
  await page.goto(url);
  await page.evaluate(async () => {
    const { prepareWasm } = await import('/src/index.js');
    const config = await (await fetch('/local.json')).json();
    const bytes = new Uint8Array(await (await fetch('/app.wasm')).arrayBuffer());
    const prepared = await prepareWasm({ ...config, bytes });
    const calls = [];
    window.endpoint = await prepared.start({
      domains: ['storage', 'theme'],
      canvas: document.querySelector('canvas'),
      onMessage(msg) { calls.push(msg); },
      onClose(error) { if (error) console.error(error.message); },
    });
    for (const { id, type, key } of calls) {
      if (type === 'storage.get') {
        const best = { score: 85, apples: 7, seconds: 19, at: 1 };
        const value = key === 'snake-best-v1' ? JSON.stringify(best) : null;
        endpoint.send({ type: 'storage.get.result', id, value });
      } else if (type === 'theme.get') {
        const colors = { background: '#101917', text: '#eff8eb', primary: '#b0f668' };
        endpoint.send({ type: 'theme.get.result', id, theme: { colors } });
      } else throw new Error('Unexpected request ' + type);
    }
  });

  const label = text => page.waitForFunction(
    part => document.querySelector('canvas').getAttribute('aria-label')?.includes(part),
    text, { timeout: 8000 },
  );
  const screen = async name => {
    if (destination) await page.screenshot({ path: join(destination, 'snake-' + name + '.png') });
  };
  const resize = async (width, height, rgb) => {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(([w, h, expected]) => {
      const canvas = document.querySelector('canvas');
      if (canvas.width !== w || canvas.height !== h) return false;
      const pixel = canvas.getContext('2d').getImageData(0, 0, 1, 1).data;
      return pixel[3] === 255 && expected.every((channel, i) => pixel[i] === channel);
    }, [width, height, rgb], { timeout: 8000 });
  };
  await label('Best 85');
  for (const theme of ['dark', 'light']) {
    if (theme === 'light') await page.evaluate(() => {
      const colors = { background: '#eff4eb', text: '#162e2c', primary: '#277b48' };
      endpoint.send({ type: 'theme.changed', theme: { colors } });
    });
    for (const [w, h] of [[900, 600], [320, 560], [200, 160], [420, 420], [1080, 350], [2400, 1200]]) {
      await resize(w, h, theme === 'dark' ? [16, 25, 23] : [239, 244, 235]);
      assert.equal(await page.locator('canvas button').first().textContent(), 'Start');
      await screen(theme + '-' + w);
    }
  }
  await resize(900, 600, [239, 244, 235]);
  await page.touchscreen.tap(200, 200);
  await label('Playing');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await label('Paused');
  await screen('paused');
  await page.locator('canvas button').first().evaluate(button => button.click());
  await label('Playing');
  await label('Over');
  await screen('over');
  await page.mouse.click(815, 220);
  await label('High scores');
  await page.keyboard.press('Escape');
  await label('Over');
  await page.evaluate(() => endpoint.close());
  assert.deepEqual(errors, []);
  console.log('Snake Scoreboard passed in muted headless Chromium');
} finally {
  await browser?.close();
  server.close();
}
