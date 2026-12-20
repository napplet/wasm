#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildWasm, checkWasm } from '../src/build.js';

const help = `Usage:
  napplet-wasm build [project-dir] [--out-dir DIR] [--json]
  napplet-wasm check [dist-dir] [--json]

Build trusted source from napplet.json into app.wasm and manifest.json.
Check artifact size, SHA-256, ABI and manifest structure. Verify the signed
event in your shell before execution. The CLI has no signing credentials.`;

const args = process.argv.slice(2);
try {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      'out-dir': { type: 'string', multiple: true },
    },
  });
  const [command, dir] = positionals;
  const destinations = values['out-dir'] ?? [];
  if (values.help) {
    console.log(values.json ? JSON.stringify({ help }) : help);
  } else {
    if (!['build', 'check'].includes(command) || positionals.length > 2 || dir === '') {
      throw new Error(help);
    }
    if (destinations.length && (command !== 'build' || destinations.length > 1 || !destinations[0])) {
      throw new Error('Supply --out-dir once, with a directory, to build only');
    }
    const info = command === 'build'
      ? await buildWasm({ projectDir: dir, outDir: destinations[0] })
      : await checkWasm({ distDir: dir });
    if (values.json) console.log(JSON.stringify(info));
    else {
      console.log(`${command === 'build' ? 'Built' : 'Checked'} ${info.artifactPath} (${info.size} bytes)`);
      console.log(`SHA-256 ${info.hash}`);
      console.log(`Manifest ${info.manifestPath} (signature ${info.signature})`);
      console.log(`Surface ${info.surface}   Required ${info.required.join(', ') || '—'}   Optional ${info.optional.join(', ') || '—'}`);
    }
  }
} catch (error) {
  console.error(args.includes('--json') ? JSON.stringify({ error: error.message }) : error.message);
  process.exitCode = 1;
}
