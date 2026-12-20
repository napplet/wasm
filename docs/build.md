# Build and check a WASM napplet

Use Node.js 22 or newer. From a checkout of this repository, build the Snake Scoreboard example with Rust and inspect the resulting files.

```sh
rustup target add wasm32-unknown-unknown
node bin/napplet-wasm.mjs build examples/snake
node bin/napplet-wasm.mjs check examples/snake/dist --json
```

The package also exposes the `napplet-wasm` executable. Both entry points accept the same arguments.

```text
napplet-wasm build [project-dir] [--out-dir DIR] [--json]
napplet-wasm check [dist-dir] [--json]
```

The project defaults to the current directory. Build writes `app.wasm` and an unsigned `manifest.json` into the project's `dist` directory. A relative `--out-dir` resolves from the caller's working directory. Check defaults to `./dist`. Build replaces both files on a successful rebuild, so keep signed releases in a separate directory.

## Describe the guest

Add `napplet.json` to the project root.

```json
{
  "title": "Notebook",
  "description": "Read and write local notes.",
  "surface": "rgba8",
  "requires": ["storage"],
  "optional": ["theme"]
}
```

Use `rgba8` for a guest that draws its own interface, or `none` for a headless guest. Declare a bare domain once. Use empty arrays if needed. The builder emits `R` tags for required contracts and `O` tags for optional ones. Notebook needs storage to work. A shell without theme can run it using the guest's own colors. The shell still controls permission for each operation.

### Compile a Rust guest

Set `crate-type = ["cdylib"]` under `[lib]` in `Cargo.toml`. See the [guest SDK](../guest/README.md) and [example project](../examples/snake). For a workspace with several guest packages, add `"crate": "package-name"` to `napplet.json`. Use the Cargo package name even when the library name differs.

**Build only source you trust.** Cargo can run build scripts and procedural macros on the build machine. The builder uses Cargo's release profile and `wasm32-unknown-unknown` target, passing `-C link-arg=--max-memory=67108864` to the final library. It reads the artifact path from [Cargo's compiler messages](https://doc.rust-lang.org/cargo/reference/external-tools.html#artifact-messages), honoring `CARGO_TARGET_DIR` and workspace settings.

Commit `Cargo.lock` for reproducible dependency selection. Existing workspace lockfiles are enforced with `--locked`. For an offline build with cached dependencies, set `CARGO_NET_OFFLINE=true`. Set `SOURCE_DATE_EPOCH` to a non-negative integer Unix timestamp in seconds to fix the template's `created_at`. Identical output also depends on the compiler, source and dependencies.

Rust panic locations can include absolute source paths. The builder [remaps paths](https://doc.rust-lang.org/rustc/remap-source-paths.html) for the application, workspace, target directory, direct path dependencies, home directory and Cargo cache across target crates. Inspect your release for private data. Remapping cannot remove arbitrary text embedded by source code or build scripts.

If you normally supply `build.rustflags` or `target.*.rustflags` in Cargo configuration, pass those flags explicitly through `RUSTFLAGS` or `CARGO_ENCODED_RUSTFLAGS` when building a napplet. The builder appends its remaps to the effective environment flags using `CARGO_ENCODED_RUSTFLAGS`. [Cargo gives this variable precedence](https://doc.rust-lang.org/cargo/reference/config.html#buildrustflags) over `RUSTFLAGS` and configuration files.

### Package another toolchain's module

Add `"module": "build/notes.wasm"` to `napplet.json` and omit `crate`. The module path must resolve inside the project. This path skips Cargo entirely. It accepts a self-contained core module implementing the same ABI and copies its exact bytes after validation. The same import, export, memory, start section and surface checks apply to both build paths.

## Check the artifact and verify its publisher

Check reads the two output files, validates the manifest, compares the byte count and SHA-256 digest, and validates the module without instantiating the guest. The tooling limits the module to 16 MiB and each JSON file to 256 KiB. It never follows a manifest URL. A passing check with the CLI establishes structural validity and consistency between files. An attacker can replace both files together.

For distribution, include an HTTPS `url` in the project configuration. Sign the emitted kind 1063 event with the publisher's signer after confirming the URL and metadata. The CLI has no access to signing keys. Use the signed event and the exact module bytes in the shell's verification path. For a local build, pin the artifact hash separately in the trusted host configuration.

```js
import { buildWasm, checkWasm } from '@napplet/wasm/build';
import { verifyEvent } from 'nostr-tools/pure';

const built = await buildWasm({ projectDir: 'notebook' });
console.log(built.hash, built.manifest);

// A separate release directory contains the externally signed manifest.
const release = await checkWasm({ distDir: 'release', verifyEvent });
console.log(release.signature);
```

`verifyEvent` is a caller-supplied verifier. The example uses an application dependency on `nostr-tools`. Passing a verifier makes a valid signature mandatory. Shells must verify again against the actual bytes and manifest used for loading.

Both functions return the same fields as a successful `--json` invocation.

| Field | Meaning |
| --- | --- |
| `artifactPath`, `manifestPath` | Absolute paths to the files |
| `manifest` | Event template or signed event |
| `hash`, `size` | Lowercase SHA-256 digest and byte count of `app.wasm` |
| `required`, `optional`, `surface` | Declarations read from the event |
| `signature` | `unsigned` for templates, `unchecked` for signed input without a verifier, `verified` only after a verifier returns true |

The CLI emits a single result object on stdout with `--json`. On failure it emits `{"error":"reason"}` on stderr and exits with status 1.
