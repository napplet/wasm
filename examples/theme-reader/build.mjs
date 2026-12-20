import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import wabt from 'wabt';
import { buildWasm } from '@napplet/wasm/build';

const source = await readFile(new URL('theme.wat', import.meta.url), 'utf8');
const mod = (await wabt()).parseWat('theme.wat', source);
try {
  mod.validate();
  await writeFile(new URL('theme.wasm', import.meta.url), mod.toBinary({}).buffer);
} finally {
  mod.destroy();
}
const result = await buildWasm({ projectDir: fileURLToPath(new URL('.', import.meta.url)) });
console.log(result.hash, result.artifactPath);
