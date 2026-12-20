# Two WASM guests in one Kehto shell

The [capture](../kehto-together.png) shows a local test halfway through the run. Kehto hosts Snake Scoreboard and the Wubl Acid instrument together without Studio. A small controller speaks Wubl's device protocol over an INC channel. Only the controller and Acid understand those messages. Snake and the shell use their own contracts.

These review fixtures live with the captures so the toolkit and Kehto packages have no build dependency on Wubl. The executions are correctness checks. See the [Studio benchmark](https://github.com/sandwichfarm/wubl/blob/b77c1c45f827f990c494a2d0ea09f4d902c6d54f/docs/bench-wasm.md) for timings.

## Observations

- The shell refused Snake without storage and Acid without INC before either sent a request. With the contracts available, it exposed storage and theme to Snake and only INC to Acid. The game repainted after each theme change.
- [Muted Chromium](kehto.mjs) compared the first 600 stereo blocks from Acid with Snake present. It then closed Snake and checked another 600 on the same live channel. All 786,101 stereo frames at 48 kHz matched the Web reference exactly. Closing the guest and controller left zero active sessions. Both the compiled shell and its source passed.
- A [native run](native.py) delivered all six sample rates directly to Acid through the toolkit's independent Wasmtime fixture. It checked the type tag, sample clock, length and SHA-256 of every block against the original Web core. All 7,200 blocks matched across 9,386,374 Float32 samples. This exercises the guest ABI in memory. It does not test a native shell, a hardware device or real-time scheduling.

## Checkouts

Use trusted local builds in four sibling directories. Keep LF line endings. The test scripts read source from these revisions to reuse the actual shell configuration and seeded Wubl generator. They check the two source file hashes before using those extracts.

| Directory | Source |
| --- | --- |
| `proof` | This branch, including `replay/` |
| `wasm` | [Toolkit and native fixture at 7493192](https://github.com/napplet/wasm/tree/74931929743a2b79f5c209e54e40c0e29905a78b) |
| `kehto` | [Kehto at c3d6b88b](https://github.com/dskvr/kehto-web/tree/c3d6b88bdc7a3f2b081e27a2b768660bd4f6e7d1) |
| `wubl` | [Studio at 5a889b44](https://github.com/sandwichfarm/wubl/tree/5a889b448d96f56adcf6ab666f0496608c5dfb6f) |

From their parent directory, use Node 26 on a little-endian machine, each project's pinned pnpm version, Rust with `wasm32-unknown-unknown` and Python 3.13 for Wasmtime. The captures used Rust 1.99.1 on Apple Silicon.

```sh
rustup target add wasm32-unknown-unknown
(cd wasm && npm ci && npx playwright install chromium && npm run build:snake)
(cd kehto && pnpm install --frozen-lockfile && pnpm build)
(cd wubl && CI=true pnpm install --frozen-lockfile && SOURCE_DATE_EPOCH=1797761887 pnpm devices:wasm)
python3.13 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r wasm/test/interop/requirements.txt
```

The scripts default to the exact module hashes in the [capture notes](../README.md). Different local toolchains can produce different bytes. For your own reviewed builds, set `SNAKE_SHA256` and `ACID_SHA256` to the hashes of the trusted build outputs. Never use an unverified download or an untrusted manifest for those pins.

## Run

```sh
node proof/replay/reference.mjs
node proof/replay/kehto.mjs
CHECK_SOURCE=1 node proof/replay/kehto.mjs
.venv/bin/python -B proof/replay/native.py
```

The [reference generator](reference.mjs) uses 55,848 events, variable block lengths from 1 to 1,300 frames and timestamps near the upper safe integer limit. It writes the inputs and expected digests to `proof/replay/out/trials.json`. The browser test overwrites `proof/replay/out/kehto-together.png` on each run. After setup the browser is restricted to the loopback origin. The test disables audio APIs and keeps all samples in memory.
