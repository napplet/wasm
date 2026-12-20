# Snake Scoreboard

This Rust port of the Snake Scoreboard web napplet draws every pixel of the board, score display, controls and review dialog. It sends an opaque RGBA image and a short list of accessible actions through the [guest SDK](../../guest). The host supplies the canvas, input events, frame clock and negotiated NAP messages. No game-specific JavaScript runs in the shell.

## Play a local build

From the repository root, use Node 22 or later, Rust with Cargo and the WASM target.

```sh
npm ci
rustup target add wasm32-unknown-unknown
npm run build:snake
node bin/napplet-wasm.mjs check examples/snake/dist --json
npm run preview
```

Open the loopback address printed by the preview. It accepts a trusted local unsigned build. The generated pair is `examples/snake/dist/app.wasm` and `examples/snake/dist/manifest.json`.

Tap the board or press **Start**. Steer with the arrow keys, WASD, a swipe or the directional buttons. Space and Enter toggle play and pause. **Scores** pauses the game. Escape returns to the board. On the smallest layouts, swipes and accessible directional actions are still available when the directional pad is hidden.

One step takes 112 ms on the 24 × 24 board. Each apple gives 10 points plus 5 for each completed group of five apples, including the current apple. For example, apple five earns 15 points. The clock stops while paused. A delayed frame advances at most two steps to avoid racing through a level after the tab was hidden.

## Contracts

The build reads [napplet.json](napplet.json). These are the contract revisions used for the port.

| Domain | Declaration | Behavior |
| --- | --- | --- |
| [storage](https://github.com/napplet/naps/pull/3) | Required | Read and save the local best and cached scores. A denied or timed-out best read keeps the run in memory and protects the unknown previous best. |
| [theme](https://github.com/napplet/naps/blob/005a70fd3e3f80f8221219c298c3a74170735b82/naps/NAP-THEME.md) | Optional | Use the shell's background, text and primary colors on load and change. Otherwise use the built-in dark palette. |
| [identity](https://github.com/napplet/naps/blob/005a70fd3e3f80f8221219c298c3a74170735b82/naps/NAP-IDENTITY.md) | Optional | Show the active account and react to account changes. Signed-out players can keep a local best. |
| [outbox](https://github.com/napplet/naps/pull/32) | Optional | Query the public leaderboard and the active player's scores. Only an explicit **Publish** action on an eligible completed run sends a score template. The shell handles permission, signing and delivery. |
| [resource](https://github.com/napplet/naps/pull/80) | Optional | Request the active profile's HTTPS avatar through the shell. Decode bounded PNG or JPEG data. Use a monogram when the avatar is unavailable. |

The storage, outbox and resource drafts were read at `4f4cf0c`, `8865f73` and `ae5b9c6` respectively. The relay event structure imported by outbox adds no direct relay calls. Local records use the original keys `snake-best-v1` and `snake-published-scores-v1`. The shell controls the storage scope, so a new artifact may start empty.

High scores follow Snake Scoreboard's application convention. An unsigned kind 30315 template carries the tags `d=snake-scoreboard`, `mode=classic`, `board=24x24`, `score`, `apples`, `duration`, `title` and `client` plus a JSON summary. [scores.rs](src/scores.rs) contains the template and filters. A fresh query marks returned entries as Nostr results. Previously saved entries display as cached. The guest keeps one best per author, prefers shorter runs on ties and suppresses submission if it knows a better local or personal score. Scores are self-reported.

## Verify the port

After the build, run these checks from the repository root.

```sh
cargo test --locked --manifest-path examples/snake/Cargo.toml
node --test examples/snake/test.mjs
npx playwright install chromium
node examples/snake/browser.mjs
```

The Rust tests cover movement, scoring, ranking and late or denied replies. The Node tests drive the trusted local module in process with deterministic frame and wall clocks. They exercise optional contracts and inspect an unsigned score request using synthetic responses. The browser test uses a real worker and muted headless Chromium on loopback. It checks keyboard, mouse, touch and accessible buttons across compact and full-size views in both themes. Pass an output directory to save the same screenshots, for example `node examples/snake/browser.mjs /tmp/snake-screens`. The fixture seeds a local best of 85. These tests use no signer or public relay.

## Attribution

Ported from **Snake Scoreboard**, copyright 2026 Napplet contributors, under the [MIT license](LICENSE). The supplied web source was a snapshot without Git metadata. These SHA-256 digests identify the source files.

| File | SHA-256 |
| --- | --- |
| `src/main.ts` | `6cb75b887f740c9065326bc796300eb1da8485b99c77ddda34c18465c79804e1` |
| `src/styles.css` | `e714d33bcfc41bfd3b8c8a31a1cf56ba4619fdd072cd4618d76a7dbde49a25e9` |
| `index.html` | `2ae560dbe9fea6429ad1d1de12a3efa67c41d6c7876f638371023b74a05896f7` |
| `docs/high-score-event.md` | `e1de135fd3e544ac811d213478efef45a5ed4056d049a77b2c5d9dd9c2bd791c` |

The unmodified [Space Mono Bold](https://github.com/google/fonts/tree/8b0a1d0f5983c89bc2b93f1b5fb55f9e252744b5/ofl/spacemono) font is copyright 2016 The Space Mono Project Authors and distributed under the [SIL Open Font License 1.1](font/OFL.txt). Its SHA-256 is `405e73d41afb7e5906efce206a326af5c956f38e255f35421c260e861e599c59`. Both license texts are embedded as WASM custom sections.
