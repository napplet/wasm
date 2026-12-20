# Running the same WASM guests on different hosts

The [native fixture](wasmtime_host.py) runs two locally built modules using [Wasmtime](https://github.com/bytecodealliance/wasmtime-py) and a separate CBOR implementation. It needs no JavaScript engine, window system, browser APIs or WASI. The [comparison](portable.mjs) drives each browser's real guest worker with the same [recorded inputs](turns.json) and checks the module hash, outbound requests, animation requests, accessibility records and SHA-256 of every RGBA frame.

| Guest | Scripted sequence | Checks |
| --- | --- | --- |
| Theme reader | Boot with theme and no identity, deliver the result and a push | One `theme.get` and no pixels. This minimal guest ignores the reply and push. |
| Snake Scoreboard | Boot with storage and theme, respond, resize, activate an action, advance time, steer, change theme and pause | Three requests, eight frames across two sizes, matched native actions and a paused score of 10 |

These are fixture tests of **trusted local builds**. They exercise the ABI without involving a catalog or network service. The Python program checks fixture metadata against its bytes and limits Wasmtime resources. It accepts a small set of test messages and reads local artifacts as trusted inputs. An installer needs independent trust and the full admission, validation, isolation and policy rules in the [WASM projection](https://github.com/napplet/naps/pull/169).

## Reproduce

From the repository root, build the examples once. Use Node 22 or newer and a stable Rust toolchain.

```sh
npm ci
rustup target add wasm32-unknown-unknown
SOURCE_DATE_EPOCH=1 node examples/theme-reader/build.mjs
npm run build:snake
```

On a machine with Python 3.13, use an isolated virtual environment. Python packages are needed only for these tests. A machine with no Node installation can run the Python step alone if the two example `dist` directories are copied into place.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --only-binary=:all: -r test/interop/requirements.txt
python -B test/interop/wasmtime_host.py
```

To compare the native transcript against browsers, use the same environment. Set `PYTHON` to the interpreter path if it isn't called `python3`.

```sh
npx playwright install chromium firefox webkit
node test/interop/portable.mjs chromium
node test/interop/portable.mjs firefox
node test/interop/portable.mjs webkit
```

A separate [Node worker fixture](headless.mjs) reads the published example directly from a checkout of the draft. It imports no production runtime code, checks missing requirements and changed bytes before startup, and reproduces the exact CBOR request with and without the optional domain.

```sh
node test/interop/headless.mjs /path/to/naps/projections/wasm.md
```
