import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { finalizeEvent, generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import { buildWasm, checkWasm } from '@napplet/wasm/build';
import { guestBytes } from './fixtures/validation/guest.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/napplet-wasm.mjs', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const config = {
  title: 'Notebook', description: 'Read and write local notes.', surface: 'rgba8',
  requires: ['storage'], optional: ['theme', 'identity'], module: 'notes.wasm',
};

async function directory(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'napplet build ')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t, overrides = {}) {
  const projectDir = await directory(t);
  const bytes = await guestBytes();
  const distDir = join(projectDir, 'dist');
  const configure = changes => writeFile(join(projectDir, 'napplet.json'),
    JSON.stringify({ ...config, ...changes }));
  await writeFile(join(projectDir, config.module), bytes);
  await configure(overrides);
  return { projectDir, distDir, bytes, configure };
}

function invoke(cwd, args, env = {}) {
  return exec(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...env } });
}

test('packages the exact prebuilt artifact with distinct R and O tags', async t => {
  const { projectDir, distDir, bytes } = await setup(t);
  const built = await buildWasm({ projectDir });
  assert.equal(built.artifactPath, join(distDir, 'app.wasm'));
  assert.equal(built.manifestPath, join(distDir, 'manifest.json'));
  assert.deepEqual((await readdir(distDir)).sort(), ['app.wasm', 'manifest.json']);
  assert.deepEqual(await readFile(built.artifactPath), Buffer.from(bytes));
  assert.deepEqual(JSON.parse(await readFile(built.manifestPath, 'utf8')), built.manifest);
  assert.equal(built.signature, 'unsigned');
  assert.equal(built.hash, sha256(bytes));
  assert.equal(built.size, bytes.length);
  assert.deepEqual(built.manifest.tags, [
    ['projection', 'napplet-wasm/1'], ['m', 'application/wasm'], ['x', built.hash], ['ox', built.hash],
    ['size', String(bytes.length)], ['surface', 'rgba8'], ['title', 'Notebook'],
    ['R', 'storage'], ['O', 'theme'], ['O', 'identity'],
  ]);
  assert.deepEqual(await checkWasm({ distDir }), built);
  await assert.rejects(checkWasm({ distDir, verifyEvent }), /signed manifest/);
});

test('check distinguishes signed event inspection from verified publisher identity', async t => {
  const { projectDir, distDir } = await setup(t, { url: 'https://example.org/notes.wasm' });
  const built = await buildWasm({ projectDir });
  const event = finalizeEvent(built.manifest, generateSecretKey());
  await writeFile(built.manifestPath, JSON.stringify(event));
  assert.equal((await checkWasm({ distDir })).signature, 'unchecked');
  assert.equal((await checkWasm({ distDir, verifyEvent })).signature, 'verified');
  const { stdout } = await invoke(projectDir, ['check']);
  assert.match(stdout, /signature unchecked/);
  await writeFile(built.manifestPath, JSON.stringify({ ...event, content: 'Different content' }));
  await assert.rejects(checkWasm({ distDir, verifyEvent: async e => verifyEvent(e) }), /Invalid manifest signature/);
});

test('check rejects a changed artifact and a matching hash over an invalid module', async t => {
  const { projectDir, distDir, bytes } = await setup(t);
  const built = await buildWasm({ projectDir });
  bytes[0] ^= 1;
  await writeFile(built.artifactPath, bytes);
  await assert.rejects(checkWasm({ distDir }), /SHA-256/);
  for (const tag of built.manifest.tags) if (tag[0] === 'x' || tag[0] === 'ox') tag[1] = sha256(bytes);
  await writeFile(built.manifestPath, JSON.stringify(built.manifest));
  await assert.rejects(checkWasm({ distDir }), /Invalid WASM/);
  await truncate(built.artifactPath, 17 * 1024 * 1024);
  await assert.rejects(checkWasm({ distDir }), /at most/);
});

test('config and ABI failures preserve the previous output', async t => {
  const { projectDir, distDir, configure } = await setup(t);
  const built = await buildWasm({ projectDir });
  for (const [changes, error] of [
    [{ command: 'ignored' }, /Unknown napplet.json field/],
    [{ requires: 'storage' }, /arrays/],
    [{ requires: ['NAP-STORAGE'] }, /domain/],
    [{ optional: ['storage'] }, /domain/],
    [{ optional: ['theme', 'theme'] }, /domain/],
    [{ url: 'http://example.org/' }, /url/],
    [{ surface: 'dom' }, /surface/],
    [{ crate: 'guest' }, /either module or crate/],
    [{ module: join(projectDir, 'notes.wasm') }, /relative/],
  ]) {
    await configure(changes);
    await assert.rejects(buildWasm({ projectDir }), error);
  }
  await configure({ surface: 'none' });
  const imports = '(import "napplet_v1" "request_frame" (func (result i32)))';
  await writeFile(join(projectDir, 'notes.wasm'), await guestBytes({ imports }));
  await assert.rejects(buildWasm({ projectDir }), /Invalid WASM/);
  assert.deepEqual(await checkWasm({ distDir }), built);
});

test('CLI resolves output relative to the caller, reproduces templates and reports machine-readable failures', async t => {
  const { projectDir } = await setup(t);
  const cwd = await directory(t);
  const dest = 'custom output';
  const env = { SOURCE_DATE_EPOCH: '1759380193' };
  const first = await invoke(cwd, ['build', projectDir, '--json', '--out-dir', dest], env);
  const second = await invoke(cwd, ['build', projectDir, '--json', '--out-dir=' + dest], env);
  const checked = await invoke(cwd, ['check', dest, '--json']);
  assert.equal(first.stderr, '');
  assert.equal(first.stdout, second.stdout);
  assert.equal(first.stdout, checked.stdout);
  const info = JSON.parse(first.stdout);
  assert.equal(info.manifest.created_at, 1759380193);
  assert.deepEqual(info.required, ['storage']);
  assert.deepEqual(info.optional, ['theme', 'identity']);
  for (const args of [
    ['check', dest, '--out-dir', dest], ['build', projectDir, '--out-dir', dest, '--out-dir', dest],
    ['check', 'missing'], ['check', dest, 'extra'], ['invalid'], ['build', '--bad-flag'],
  ]) {
    await assert.rejects(invoke(cwd, [...args, '--json']), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.equal(typeof JSON.parse(error.stderr).error, 'string');
      return true;
    });
  }
});

async function rustTargetAvailable(t) {
  try {
    const { stdout } = await exec('rustc', ['--print', 'target-libdir', '--target', 'wasm32-unknown-unknown']);
    await access(stdout.trim());
    return true;
  } catch {
    t.skip('Install the Rust wasm32-unknown-unknown target for the Cargo integration test');
    return false;
  }
}

test('Cargo compiles one Rust cdylib offline, honors CARGO_TARGET_DIR and reuses a lockfile', async t => {
  if (!await rustTargetAvailable(t)) return;
  const projectDir = await directory(t);
  const env = { CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR: join(projectDir, 'release artifacts') };
  const configFile = join(projectDir, 'napplet.json');
  const project = { title: 'Echo', description: 'Headless echo.', surface: 'none', requires: [], optional: [] };
  await writeFile(configFile, JSON.stringify(project));
  await writeFile(join(projectDir, 'Cargo.toml'), '[workspace]\nmembers = ["a","b"]\nresolver = "2"\n');
  for (const name of ['a', 'b']) {
    await mkdir(join(projectDir, name, 'src'), { recursive: true });
    await writeFile(join(projectDir, name, 'Cargo.toml'), `[package]
name = "test-${name}"
version = "0.1.0"
edition = "2021"
[lib]
name = "guest_${name}"
crate-type = ["cdylib"]`);
    await writeFile(join(projectDir, name, 'src', 'lib.rs'), `
#[no_mangle] pub extern "C" fn napplet_alloc(_: u32) -> u32 { 0 }
#[no_mangle] pub extern "C" fn napplet_receive(_: u32, _: u32, _: u32) {}`);
  }
  await assert.rejects(invoke(projectDir, ['build'], env), /Select a workspace member/);
  await writeFile(configFile, JSON.stringify({ ...project, crate: 'test-b' }));
  const built = JSON.parse((await invoke(projectDir, ['build', '--json'], env)).stdout);
  const artifact = join(env.CARGO_TARGET_DIR, 'wasm32-unknown-unknown', 'release', 'guest_b.wasm');
  assert.equal(sha256(await readFile(artifact)), built.hash);
  assert.deepEqual(await checkWasm({ distDir: join(projectDir, 'dist') }), built);
  assert.equal(JSON.parse((await invoke(projectDir, ['build', '--json'], env)).stdout).hash, built.hash);
  const lock = join(projectDir, 'Cargo.lock');
  await writeFile(lock, (await readFile(lock, 'utf8')).replace('0.1.0', '0.2.0'));
  await assert.rejects(invoke(projectDir, ['build'], env), /--locked/);
});

test('Rust source locations omit private paths in both the guest and Git dependencies', async t => {
  if (!await rustTargetAvailable(t)) return;
  const project = await directory(t);
  const dep = await directory(t);
  const cache = await directory(t);
  const git = (...args) => exec('git', args, { cwd: dep });
  await mkdir(join(dep, 'src'));
  await writeFile(join(dep, 'Cargo.toml'), '[package]\nname="helper"\nversion="1.0.0"\nedition="2021"');
  await writeFile(join(dep, 'src/lib.rs'), 'pub fn location() -> &\'static str { file!() }');
  await git('init', '-q');
  await git('add', '--', 'Cargo.toml', 'src/lib.rs');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    'commit', '-qm', 'Local fixture', '--no-gpg-sign', '--no-verify');
  await writeFile(join(project, 'napplet.json'), JSON.stringify({ ...config, module: undefined }));
  await writeFile(join(project, 'Cargo.toml'), `[package]
name="app"
version="1.0.0"
edition="2021"
[lib]
crate-type=["cdylib"]
[dependencies]
helper={git="${pathToFileURL(dep).href}"}`);
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'src/lib.rs'), `
#[cfg(not(kept))] compile_error!("missing caller rustflags");
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/included.rs"));
#[no_mangle] pub extern "C" fn napplet_alloc(_: u32) -> u32 { 0 }
#[no_mangle] pub extern "C" fn napplet_receive(_: u32, _: u32, _: u32) {}
#[no_mangle] pub extern "C" fn git_site() -> *const u8 { helper::location().as_ptr() }`);
  await writeFile(join(project, 'src/included.rs'),
    '#[no_mangle] pub extern "C" fn app_site() -> *const u8 { file!().as_ptr() }');
  const env = { CARGO_HOME: cache, CARGO_TARGET_DIR: join(project, 'output') };
  // Populate only this temporary file:// repository, then build offline.
  await exec('cargo', ['fetch'], { cwd: project, env: { ...process.env, ...env, CARGO_NET_OFFLINE: 'false' } });
  for (const flags of [
    { RUSTFLAGS: '--cfg kept', CARGO_ENCODED_RUSTFLAGS: undefined },
    { RUSTFLAGS: '--ignored', CARGO_ENCODED_RUSTFLAGS: '--cfg\x1fkept\x1f--cfg\x1fflag="with spaces"' },
  ]) {
    const built = await invoke(project, ['build', '--json'], { ...env, ...flags, CARGO_NET_OFFLINE: 'true' });
    const bytes = await readFile(JSON.parse(built.stdout).artifactPath);
    for (const path of [project, cache, dep]) assert.equal(bytes.includes(path), false);
    assert.ok(bytes.includes('/cargo/git/checkouts'));
    assert.ok(bytes.includes('/app/src/included.rs'));
  }
});
