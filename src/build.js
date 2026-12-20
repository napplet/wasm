import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { MAX_MANIFEST_BYTES, hashBytes, parseManifest } from './manifest.js';
import { MAX_MODULE_BYTES, validateModule } from './validate.js';

const exec = promisify(execFile);
const fields = new Set(['title', 'description', 'requires', 'optional', 'surface', 'url', 'crate', 'module']);

// Bound reads even when a file grows after stat(). Checking an artifact never runs it.
async function readBytes(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) {
      throw new Error(`${path} must be a regular file of at most ${limit} bytes`);
    }
    const bytes = new Uint8Array(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== stat.size) throw new Error(`${path} changed while reading`);
    return bytes.subarray(0, read);
  } finally {
    await file.close();
  }
}

async function readJson(path) {
  const bytes = await readBytes(path, MAX_MANIFEST_BYTES);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(`Invalid UTF-8 JSON in ${path}: ${error.message}`, { cause: error });
  }
}

function validateProject(project) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) {
    throw new Error('napplet.json must contain a project object');
  }
  for (const key of Object.keys(project)) {
    if (!fields.has(key)) throw new Error(`Unknown napplet.json field: ${key}`);
  }
  for (const key of ['title', 'description', 'surface', 'url', 'crate', 'module']) {
    if (project[key] === undefined && ['url', 'crate', 'module'].includes(key)) continue;
    if (typeof project[key] !== 'string' || !project[key].trim()) {
      throw new Error(`napplet.json ${key} must be a non-empty string`);
    }
  }
  if (!Array.isArray(project.requires) || !Array.isArray(project.optional)) {
    throw new Error('napplet.json requires and optional must be arrays of bare domains');
  }
  if (project.module && project.crate) throw new Error('Choose either module or crate in napplet.json');
}

async function cargo(cwd, args, env = process.env) {
  try {
    const { stdout } = await exec('cargo', args, { cwd, env, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const reason = error.code === 'ENOENT'
      ? 'Install Rust, Cargo and the wasm32-unknown-unknown target'
      : error.stderr?.trim() || error.message;
    throw new Error(`cargo ${args[0]} failed: ${reason}`, { cause: error });
  }
}

// Apply remaps to dependencies, too. Panic locations in an rlib are already
// fixed by the time Cargo calls rustc for the final guest.
function rustEnvironment(projectDir, metadata, pkg) {
  const home = homedir();
  const paths = new Map([
    [home, '/user'],
    [resolve(projectDir, process.env.CARGO_HOME || join(home, '.cargo')), '/cargo'],
    [metadata.target_directory, '/target'],
    [metadata.workspace_root, '/workspace'],
    ...pkg.dependencies.filter(dep => dep.path).map(dep => [dep.path, '/deps/' + dep.name]),
    [projectDir, '/app'],
  ]);
  // rustc uses the last matching prefix. Encode each argument separately so
  // spaces in source paths and previously encoded user flags stay intact.
  const remaps = [...paths].sort(([a], [b]) => a.length - b.length)
    .map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
  if (remaps.some(flag => flag.includes('\x1f'))) throw new Error('Unsupported unit separator in Rust source path');
  const existing = process.env.CARGO_ENCODED_RUSTFLAGS
    ?? (process.env.RUSTFLAGS ?? '').split(/\s+/).filter(Boolean).join('\x1f');
  return { ...process.env, CARGO_ENCODED_RUSTFLAGS: [existing, ...remaps].filter(Boolean).join('\x1f') };
}

async function compileRust(projectDir, crate) {
  const path = await realpath(join(projectDir, 'Cargo.toml'));
  const metadata = JSON.parse(await cargo(projectDir, [
    'metadata', '--no-deps', '--format-version=1', '--manifest-path', path,
  ]));
  const candidates = metadata.packages.filter(pkg =>
    (crate ? pkg.name === crate : pkg.manifest_path === path || metadata.workspace_default_members.includes(pkg.id))
    && pkg.targets.some(target => target.crate_types.includes('cdylib')));
  if (candidates.length !== 1) {
    throw new Error('Expected one Cargo cdylib package. Select a workspace member with crate in napplet.json.');
  }
  const [pkg] = candidates;
  // Only the guest needs the linker flag. Cargo reports the actual output
  // even with a custom CARGO_TARGET_DIR or a cache hit.
  const messages = await cargo(projectDir, [
    'rustc', '--release', '--lib', '--target', 'wasm32-unknown-unknown',
    '--manifest-path', pkg.manifest_path, '--message-format=json-render-diagnostics',
    ...(existsSync(join(metadata.workspace_root, 'Cargo.lock')) ? ['--locked'] : []),
    '--', '-C', 'link-arg=--max-memory=67108864',
  ], rustEnvironment(projectDir, metadata, pkg));
  const artifacts = [];
  for (const line of messages.split('\n')) {
    if (!line.startsWith('{')) continue;
    const message = JSON.parse(line);
    if (message.reason === 'compiler-artifact' && message.package_id === pkg.id &&
        message.target.crate_types.includes('cdylib')) {
      artifacts.push(...message.filenames.filter(file => file.endsWith('.wasm')));
    }
  }
  if (artifacts.length !== 1) throw new Error('Cargo did not produce exactly one cdylib WASM artifact');
  return artifacts[0];
}

async function modulePath(projectDir, { module, crate }) {
  if (!module) return compileRust(projectDir, crate);
  if (isAbsolute(module)) throw new Error('module must be a path relative to the project');
  const path = await realpath(join(projectDir, module));
  const name = relative(projectDir, path);
  if (name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) {
    throw new Error('module must stay inside the project directory');
  }
  return path;
}

function template(project, hash, size) {
  const epoch = process.env.SOURCE_DATE_EPOCH;
  if (epoch !== undefined && (!/^\d+$/.test(epoch) || !Number.isSafeInteger(Number(epoch)))) {
    throw new Error('SOURCE_DATE_EPOCH must be a non-negative integer number of seconds');
  }
  return {
    kind: 1063,
    created_at: epoch === undefined ? Math.floor(Date.now() / 1000) : Number(epoch),
    content: project.description,
    tags: [
      ['projection', 'napplet-wasm/1'], ['m', 'application/wasm'], ['x', hash], ['ox', hash],
      ['size', String(size)], ['surface', project.surface], ['title', project.title],
      ...(project.url ? [['url', project.url]] : []),
      ...project.requires.map(name => ['R', name]),
      ...project.optional.map(name => ['O', name]),
    ],
  };
}

function result(dir, parsed, size, signature) {
  const { event, hash, required, optional, surface } = parsed;
  return {
    artifactPath: join(dir, 'app.wasm'), manifestPath: join(dir, 'manifest.json'),
    // Give authoring tools an independent event they can pass to a signer.
    manifest: structuredClone(event), hash, size, required, optional, surface, signature,
  };
}

export async function buildWasm({ projectDir = '.', outDir = join(projectDir, 'dist') } = {}) {
  const dir = await realpath(projectDir);
  const project = await readJson(join(dir, 'napplet.json'));
  validateProject(project);
  const bytes = await readBytes(await modulePath(dir, project), MAX_MODULE_BYTES);
  const manifest = parseManifest(template(project, await hashBytes(bytes), bytes.length));
  validateModule(bytes, manifest.surface);
  const json = JSON.stringify(manifest.event, null, 2) + '\n';
  if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw new Error('Generated manifest.json is too large');

  const destination = resolve(outDir);
  const built = result(destination, manifest, bytes.length, 'unsigned');
  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(join(destination, '.napplet-wasm-'));
  try {
    await writeFile(join(staging, 'app.wasm'), bytes);
    await writeFile(join(staging, 'manifest.json'), json);
    await rename(join(staging, 'app.wasm'), built.artifactPath);
    await rename(join(staging, 'manifest.json'), built.manifestPath);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return built;
}

export async function checkWasm({ distDir = 'dist', verifyEvent } = {}) {
  const dir = resolve(distDir);
  const manifest = parseManifest(await readJson(join(dir, 'manifest.json')));
  let signature = manifest.publisher === null ? 'unsigned' : 'unchecked';
  if (verifyEvent !== undefined) {
    if (signature === 'unsigned') throw new Error('A signed manifest is required for verification');
    if (await verifyEvent(structuredClone(manifest.event)) !== true) throw new Error('Invalid manifest signature');
    signature = 'verified';
  }
  const bytes = await readBytes(join(dir, 'app.wasm'), MAX_MODULE_BYTES);
  if (bytes.length !== manifest.size || await hashBytes(bytes) !== manifest.hash) {
    throw new Error('app.wasm size or SHA-256 does not match manifest.json');
  }
  validateModule(bytes, manifest.surface);
  return result(dir, manifest, bytes.length, signature);
}
