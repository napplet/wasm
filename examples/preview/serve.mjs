// A loopback-only shell for the developer's own local build. Its public files
// are fixed at startup. No directory listing, remote loader or signer.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWasm } from '@napplet/wasm/build';

const base = fileURLToPath(new URL('.', import.meta.url));

export async function preview({ distDir = join(base, '../snake/dist'), port = 0 } = {}) {
  const local = await checkWasm({ distDir });
  if (local.signature !== 'unsigned') throw new Error('Preview accepts trusted local builds only');
  const pages = new Map([
    ['/', ['text/html', await readFile(join(base, 'index.html'))]],
    ['/preview.js', ['text/javascript', await readFile(join(base, 'preview.js'))]],
    ['/preview.css', ['text/css', await readFile(join(base, 'preview.css'))]],
    ['/app.wasm', ['application/wasm', await readFile(local.artifactPath)]],
    ['/local.json', ['application/json', JSON.stringify({
      manifest: local.manifest, trustedLocalHash: local.hash,
    })]],
  ]);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self'", "worker-src 'self'", "connect-src 'self'",
      "base-uri 'none'", "frame-ancestors 'none'",
    ].join('; '));
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address()?.port) {
      res.writeHead(403).end();
      return;
    }
    try {
      const file = pages.get(req.url);
      if (file) res.writeHead(200, { 'Content-Type': file[0] + (req.url === '/app.wasm' ? '' : '; charset=utf-8') }).end(file[1]);
      else if (/^\/src\/[a-z]+\.js$/.test(req.url)) {
        const content = await readFile(join(base, '../..', req.url));
        res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(content);
      } else res.writeHead(404).end();
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url } = await preview({ distDir: process.argv[2], port: Number(process.env.PORT ?? 4176) });
  console.log('Local WASM preview at ' + url);
}
