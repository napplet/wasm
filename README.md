# WASM projection toolkit

A WASM napplet is a self-contained WebAssembly module that asks its shell for capabilities through [NAP contracts](https://github.com/napplet/naps). Its interface can be as simple as a color swatch or as elaborate as a game. The guest draws its own pixels and decides how to interact. A headless guest needs no display.

This repository implements the experimental [WASM projection](https://github.com/napplet/naps/pull/169). The same module and manifest work on any host that implements the ABI, the requested surface and the required contracts. This repository includes a Rust guest SDK, a build and inspection CLI, test fixtures and a browser binding with no third-party JavaScript dependencies. The draft uses `napplet-wasm/1` and may change before release.

## Try Snake Scoreboard

Use a checkout of this branch with Node.js 22 or newer and a current stable Rust toolchain. Build only local sources you trust. Cargo can run build scripts.

```sh
npm ci
rustup target add wasm32-unknown-unknown
npm run build:snake
node bin/napplet-wasm.mjs check examples/snake/dist --json
npm run preview
```

Open the loopback address the command prints. The [preview shell](examples/preview) serves your chosen local build, keeps storage in memory and shows requests as they pass between shell and guest. Turn off `theme` to use the guest's own colors. Turn off `storage` to see admission fail before the guest starts. Restore it and press Space to play.

![Snake Scoreboard and the preview shell's contract and message inspector](https://raw.githubusercontent.com/napplet/wasm/008ae263221d5bccc9d66ec49a5f5b805cd50ce7/wasm-preview.png)

The [Snake port](examples/snake) uses storage, theme, identity, outbox and resource. It works offline with storage alone. The local preview never signs or publishes a score. For the 162-byte headless guest from the [draft](https://github.com/napplet/naps/blob/c10e73c8ed0e81bc3e2421a3f336eed4defadb39/projections/wasm.md), run these commands instead.

```sh
SOURCE_DATE_EPOCH=1 node examples/theme-reader/build.mjs
npm run preview -- examples/theme-reader/dist
```

## Test portability

The [native test host](test/interop) loads those same two local modules in Wasmtime without a JavaScript engine. The comparison replays identical inputs in Chromium, Firefox and WebKit. It checks every NAP request, animation request, accessibility record and frame hash. The native fixture tests known guest builds. The browser package provides the complete installer-facing checks and interruptible workers.

## Build a guest

Start with the [Rust SDK walkthrough](guest/README.md) or [a precompiled core module](docs/build.md#package-another-toolchains-module) from any toolchain. The build reads `napplet.json` and emits `app.wasm` and an unsigned kind 1063 `manifest.json`. A typical project declares its dependencies like this.

```json
{
  "title": "Sketchbook",
  "description": "Draw on a canvas and keep sketches locally.",
  "surface": "rgba8",
  "requires": ["storage"],
  "optional": ["theme"]
}
```

The manifest carries one `R` tag per required domain and one `O` tag per optional domain. The shell checks its policy, live handlers and their dependencies before admitting each instance. Every required domain must be available. Unavailable optional contracts stay absent. Discovery never grants permissions.

For a distributed release, provide an HTTPS artifact `url` and sign the complete [file metadata event](https://github.com/nostr-protocol/nips/blob/master/94.md) externally. The shell verifies the publisher, event ID, byte count and hash. An unsigned local installation requires both trusted metadata and an independent hash pin from the installer. Never use a pin copied from an untrusted manifest or fall back to local trust when verification fails.

See [Build and check](docs/build.md) for all commands, options and signature states. A structural CLI check alone cannot establish publisher identity.

## Add a browser shell

The package exports ESM and TypeScript declarations. During the draft, use a checkout or an immutable Git revision. The following browser example hosts the signed version of the theme reader. The caller supplies the bounded bytes and signed event, and installs `nostr-tools` for signature verification.

```js
import { prepareWasm } from '@napplet/wasm';
import { verifyEvent } from 'nostr-tools/pure';

export async function mountReader(bytes, manifest, signal) {
  const guest = await prepareWasm({ bytes, manifest, verifyEvent });
  if (guest.manifest.surface !== 'none') throw new Error('Headless guests only');
  return guest.start({
    domains: ['theme'],
    signal,
    onMessage(message, endpoint) {
      if (message.type !== 'theme.get' || typeof message.id !== 'string') {
        throw new Error('Unexpected request');
      }
      endpoint.send({
        type: 'theme.get.result',
        id: message.id,
        theme: { colors: { background: '#ffffff', text: '#111111', primary: '#663399' } },
      });
    },
    onClose(error) {
      if (error) console.error(error.message);
    },
  });
}
```

To use an installed local bundle, pass `{ bytes, manifest, trustedLocalHash }` to `prepareWasm`. For `rgba8`, pass a dedicated, CSS-sized `canvas` to `start`. Hosts using a bundler can pass a trusted `workerFactory` that loads `@napplet/wasm/worker` as a module worker. The [surface guide](docs/surface.md) covers focus, text composition, pointer capture, accessibility actions and sizing.

For a full shell, connect `onMessage` to the shell's authenticated NAP dispatch. The callback can run during boot. Use its `endpoint` argument for replies. Each `start` returns a fresh endpoint with its own lifetime, even when reusing one compiled module. Bind permission checks, request IDs, subscriptions and handles to that endpoint. Enforce direction, schema, policy, channel limits and revocation for each operation. Only offer a domain if its whole contract can be served.

Call `endpoint.send(message)` for results and pushes. Call `endpoint.close()` or abort the signal on unmount. Release the instance's resources in `onClose`, discard late replies, and honor accepted operations with an independent lifetime. Handle admission errors from `prepareWasm` and `start` too. See the [Kehto adapter](https://github.com/kehto/web/pull/573) for a working integration.

## What crosses the boundary

[Design choices and tradeoffs](docs/design.md) covers the carrier, artifact identity, rendering costs and the alternatives evaluated for this experiment.

The browser compiles a core wasm32 module after verification and static ABI checks. Each instance runs in a dedicated interruptible worker. The module supplies a bounded memory, `napplet_alloc` and `napplet_receive`. Its only possible imports are `napplet_v1.has`, `send`, `present`, `request_frame` and `ui`. The host supplies no guest script, injected API, direct network, filesystem or DOM access.

- NAP envelopes retain their `type`, request IDs and domain-specific bodies. The [bounded CBOR encoding](https://www.rfc-editor.org/rfc/rfc8949.html) preserves bytes, negative zero and [typed arrays](https://www.rfc-editor.org/rfc/rfc8746.html). The same transport works for text and binary messages.
- The guest receives boot, domain messages and local input as separate kinds of delivery. Domain discovery works before and without `shell.init`. If exposed, `shell.ready` is automatic. The guest SDK retains the first environment.
- A visual guest can use any rasterizer. The host displays straight-alpha sRGB RGBA8 frames, routes focused input and exposes native actions. The current surface supports basic accessibility labels, buttons and IME text entry. It lacks a full semantic document tree, native selection ranges and a direct GPU API.
- An accepted submission is queued for processing. The domain owns the eventual outcome. Synchronous status codes are `0` accepted, `1` unavailable, `2` malformed and `3` over budget. A trap or timeout terminates the instance.

### Runtime limits

| Resource | Limit |
| --- | --- |
| Module and private memory | 16 MiB and 64 MiB respectively |
| Manifest and encoded item | 256 KiB and 8 MiB respectively |
| Items per turn and nesting depth | 262,144 items and 64 levels |
| Frame | Up to 4,096 pixels on either axis and 4,194,304 pixels total |
| Outbound work per turn | 128 guest envelopes, 8 MiB of encoded messages and UI combined, one frame |
| Delivery queue and asynchronous dispatch | 256 queued deliveries or 16 MiB, 256 outstanding dispatches |
| Boot and each later delivery | 3 seconds by default, configurable via `timeoutMs` |

Before sending an INC topic, check the exact routed event with `endpoint.canDeliver(event)` for every live subscriber. Cancel the fan-out if any check fails. The check is synchronous and reserves no space. Before startup, `prepared.canDeliver` only checks declarations and the wire representation. A refused `inc.channel.opened` or `inc.channel.event` throws synchronously so the router can fail the open or close the affected channel with a reason. The queue keeps an extra 32 positions and 64 KiB for ordered terminal notifications.

Topic emission reserves enough room for a routed INC event with a sender ID of up to 256 UTF-8 bytes. Hosts with larger identifiers or stricter limits must check the actual recipient envelope before routing. Host limits and per-channel failure rules still apply. The test-only `@napplet/wasm/testing` entry point runs trusted fixtures in process without a watchdog. Never use it to load an untrusted module.

## Verify the implementation

```sh
npx playwright install chromium
npm run type-check
npm test
node --test examples/preview/test.mjs examples/snake/test.mjs
node examples/snake/browser.mjs
```

The example tests expect `npm run build:snake` first. The [SDK tests](guest/README.md#verify-the-sdk) compile and execute the Rust fixtures. The [CI workflow](.github/workflows/test.yml) runs both suites. For an independent check of the published headless fixture, run `node test/interop/headless.mjs /path/to/naps/projections/wasm.md`. That small test host accepts only the pinned example and imports no runtime code. It checks ordered delivery and the exact request. The example itself ignores the result and push.
