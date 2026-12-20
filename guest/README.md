# Rust guest SDK

Build a self-contained `wasm32-unknown-unknown` module with Rust 1.88 or newer. The guest owns its state, layout and pixels. The runtime verifies the artifact, chooses the exposed capabilities, delivers input and mediates every NAP operation.

## Build a first guest

From the repository root, copy [Swatch](examples/swatch.rs) to a fresh project. The example changes colors on click, Enter or activation of its accessibility action. It can start without the optional theme domain.

```sh
rustup target add wasm32-unknown-unknown
mkdir -p swatch/src
cp guest/examples/swatch.rs swatch/src/lib.rs
```

Create `swatch/Cargo.toml`.

```toml
[package]
name = "swatch"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
napplet-wasm = { path = "../guest" }

[profile.release]
opt-level = "s"
lto = true
strip = true
panic = "abort"
```

Create `swatch/napplet.json`.

```json
{
  "title": "Swatch",
  "description": "Invert a theme-aware color swatch.",
  "surface": "rgba8",
  "requires": [],
  "optional": ["theme"]
}
```

Build and inspect the unsigned local bundle. The [build guide](../docs/build.md) explains how the shell verifies distributed artifacts. Keep `Cargo.lock` with the project.

```sh
node bin/napplet-wasm.mjs build swatch
node bin/napplet-wasm.mjs check swatch/dist --json
```

A headless example is available in [Echo](examples/echo.rs). Give it `"surface": "none"`, `"requires": ["inc"]` and `"optional": ["shell"]`. It echoes a value on an already-open INC channel and reports whether the optional shell environment has arrived.

## State and messages

Implement `Napplet` on a type that implements `Default`. Call `napplet_wasm::export!(MyApp)` once. The SDK owns the receive buffer and emits the two ABI exports. The runtime invokes the guest serially.

| Callback | Data |
| --- | --- |
| `init(boot)` | Once per instance. Available domains, surface mode, physical viewport dimensions, scale, monotonic `time` and wall clock `unixMs` in milliseconds. |
| `message(envelope)` | NAP results and unsolicited deliveries. Check `type`, correlate `id` where applicable and validate payloads. |
| `input(event)` | Local surface events. Read `type` and monotonic `time`. |

Use `has("theme")` to decide whether to request colors. Every required domain must be available to load the guest. Keep a working fallback for each optional domain. The binding sends `shell.ready` automatically when `shell` is exposed. `shell::ready()` returns the retained environment or `None`. `shell::services()` is empty until delivery. A callback registered with `shell::on_ready` runs once, immediately for a late registration. Call `.close()` on its subscription to cancel it. Other domains work independently.

`send` accepts a Serde value representing a normalized NAP envelope. Use `record!` for a dynamic text-keyed map. Bring `ValueExt` into scope to read fields such as `message.text("type")` or `event.number("x")`. A missing field returns `None` from `get`, while an explicit null returns `Some(&Value::Null)`.

```rust
use napplet_wasm::{has, record, send, Error};

fn read_best_score() -> Result<(), Error> {
    if has("storage") {
        send(&record! { "type" => "storage.get", "id" => "read-1", "key" => "best" })?;
    }
    Ok(())
}
```

`Ok(())` reports local acceptance. Check the owning contract for the asynchronous result or push. `Error::Unavailable`, `Error::Invalid` and `Error::OverBudget` describe synchronous binding failures. The host checks CBOR values, envelope shape, exposure and limits before dispatch. Never infer permission from a declaration, a service name, a successful send or a value supplied by a peer.

`Value` is the [Ciborium value type](https://docs.rs/ciborium/0.2.2/ciborium/value/enum.Value.html). Use `Value::Bytes` for an ArrayBuffer, `Value::Array` for a list and `f32_array(&samples)` for a typed Float32Array. `ValueExt::as_f32_array` recovers the sample bits. Other supported typed arrays use their [RFC 8746](https://www.rfc-editor.org/rfc/rfc8746.html) tag and a byte string in little-endian order.

## Conventions

- Use `inc::channel::emit(channel_id, payload)` or `inc::channel::close(channel_id)` for an existing channel.
- Use `inc::emit("napplet:profile/open?pubkey=abc", None)` for a topic. For structured data, use a queryless topic and pass `Some(value)`. `convention::normalize` preserves the exact path and transposes percent-decoded query fields as text. It preserves literal plus signs and rejects duplicate names, malformed escapes and fragments.
- Enable the Cargo feature `intent` to use `intent::invoke("i1", uri, intent::Options::default())`. `intent::normalize` builds the request without sending it. Only this operation accepts a bare [NIP-19](https://github.com/nostr-protocol/nips/blob/master/19.md) `naddr` fragment. The optional Bech32 decoder accepts up to 1,023 encoded characters. It extracts a recommendation with a kind 35129 address, preserves the case of the identifier and keeps relay hints separate. The shell still resolves the handler under user policy.

The domain helpers follow [INC](https://github.com/napplet/naps/blob/005a70f/naps/NAP-INC.md), [INTENT](https://github.com/napplet/naps/blob/005a70f/naps/NAP-INTENT.md), [SHELL](https://github.com/napplet/naps/blob/005a70f/naps/NAP-SHELL.md) and [THEME](https://github.com/napplet/naps/blob/005a70f/naps/NAP-THEME.md) at `napplet/naps@005a70f`. The storage example uses the [STORAGE draft](https://github.com/napplet/naps/pull/3) at `4f4cf0c`.

### Claiming channels later

The raw `Napplet::message` callback receives every channel envelope from boot. If the application needs to claim channels later, store an `inc::channel::Inbox` in its state and call `inbox.receive(&message)` from the first callback onward. `Ok(false)` leaves unrelated envelopes, including list snapshots, for the rest of the application. Handle errors explicitly. The caller still has the original envelope.

```rust
use napplet_wasm::inc::channel::{ChannelHandle, Inbox, Opening};

fn claim_next(inbox: &mut Inbox) -> Option<Result<ChannelHandle, String>> {
    Some(match inbox.next_opening()? {
        Opening::Inbound(handle) => Ok(handle),
        Opening::Outbound { id, result } => {
            // Correlate id with the request passed to channel::open(id, target).
            result.map_err(|reason| format!("open {id} failed: {reason}"))
        }
    })
}
```

Keep the returned handle. Its `id()` and `peer()` are opaque runtime identifiers. `next_message()` drains complete event envelopes in order, even after closure. Check `closed()` for the persistent terminal envelope and its optional `reason`. Clones share a queue. `emit(payload)` sends to the peer and `close()` requests teardown. Dropping a handle sends nothing.

`Inbox::default()` allows 64 pending events and 1 MiB of encoded event data per channel. Configure both with `Inbox::new(max_events, max_bytes)`. On overflow it retains queued events, sets `limit_reason()`, requests closure of that channel and returns `Error::OverBudget`. If submission fails it returns that transport error instead and the caller can retry `close()`. The guest can only send a channel ID in a close request. The runtime supplies the terminal reason to peers. Drain openings promptly and respect the shell's channel limits, since openings themselves stay queued until claimed.

## Surface

Pass a complete tightly packed, top-left-origin, straight-alpha sRGB frame to `present(width, height, rgba)`. The host copies pixels synchronously and scales the frame to the viewport. Each side is 1–4,096 pixels, with at most 4,194,304 pixels total. Use any renderer that produces these bytes. `Pixels` offers clipped primitives and optional 8×8 text via the `font` feature.

Use `request_frame()` to ask for a future `frame` event when needed. Draw on resize and account for physical viewport coordinates when mapping pointers to a different guest resolution. `ui` replaces the accessibility label, native actions, cursor and text-entry preference. Supply a label and descriptive action names for custom controls. Handle the resulting `action` events by ID. With `textInput` enabled, distinguish interim `composition` updates from committed `text`. Headless guests omit all three surface imports.

## Verify the SDK

From the repository root, run the native tests and compile both fixtures. The JS tests execute only these trusted examples and exercise the shared CBOR vectors, theme fallback, UI actions, shell readiness and headless channels.

```sh
cargo test --manifest-path guest/Cargo.toml --locked --all-features
RUSTFLAGS='-C link-arg=--max-memory=67108864' cargo build --manifest-path guest/Cargo.toml --locked --target wasm32-unknown-unknown --release --examples
node --test guest/tests/interop.mjs
```
