# Why this binding

**Decision for the experiment.** Distribute a signed description of one core wasm32 module. Give every live instance independent execution limits and a way to interrupt it. Keep capability calls and pushes in their original NAP envelopes. Give visual guests a raster surface, focused input and accessibility actions. Make headless guests equally valid.

[The projection draft](https://github.com/napplet/naps/pull/169) is the normative proposal. This note explains how the implementation answers [the earlier research questions](https://github.com/napplet/naps/pull/132) and where more evidence would change the design.

## What needs to be portable?

A [WebAssembly module](https://webassembly.org/docs/portability/) carries code and imports. The host chooses how to implement those imports. The WASM projection defines five functions, delivery order, typed data, input and frame formats, and how the shell grants access. All of these travel with the same artifact contract. The guest has no dependency on a JavaScript engine, window system, device clock, WASI or a particular graphics library.

| Host responsibility | Browser binding | Example native binding |
| --- | --- | --- |
| Stop a runaway instance | Terminate its dedicated worker | Interrupt its engine or terminate its process |
| Display a frame if requested | Copy pixels into a canvas | Upload the same rows to a window texture or framebuffer |
| Deliver events | Translate focused input, accessibility actions and animation callbacks | Map platform input, accessibility services and display timing into the same records |
| Preserve NAP data | Use typed arrays and buffers | Keep signedness, width, tags and little-endian bytes in native types |

Portability depends on a compatible engine, the selected surface and the declared contracts. A server with no display can admit headless guests. A host without storage must reject a game that requires storage. In either case a missing optional theme can fall back to guest colors.

## Can an existing shell load it?

The host already has most of the interesting code. It can reuse a domain dispatcher, grant store, user prompts and INC router. It needs one new artifact loader, a way to register a non-document endpoint, and a way to present optional pixel frames. A single `onMessage` callback carries a complete request and a reference to the authenticated instance. Replies and pushes go back through that reference. A field in a request can never establish who sent it.

| Carrier considered | What the shell has to implement | Effect of a new optional NAP |
| --- | --- | --- |
| Core module with an envelope queue | A bounded memory ABI, codec, worker lifecycle and domain dispatcher | Expose the service and its existing wire schema when available |
| Component carrying envelopes | A component host or a qualified transpilation step, a codec, scheduling and a dispatcher | Same envelope path |
| Component with a typed interface per domain | A component host, generated interfaces and adapters for domain errors, handles, optional imports and events | Coordinate interface versions and generated bindings |

The [browser module API](https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/Module) lets a trusted shell compile verified bytes once and instantiate that code separately in each worker. The application supplies no script. This keeps the initial browser implementation small enough to embed and test independently. The price is a custom memory interface and careful copy, decoding and timeout rules.

The [Component Model](https://component-model.bytecodealliance.org/design/why-component-model.html) offers common calling conventions and language interoperability. It also has an [async design](https://component-model.bytecodealliance.org/design/async.html). A credible next comparison would run the same fixtures through a component envelope adapter, include [transpilation](https://component-model.bytecodealliance.org/running-components/jco.html) and generated code in the accounting, and specify which artifacts the shell verifies. The performance experiment here compares the two Acid implementations. It cannot settle the cost of a component host.

## What does the publisher sign?

A [kind 1063 file metadata event](https://github.com/nostr-protocol/nips/blob/master/94.md) already describes an HTTPS location, media type, byte count and file hashes. The profile adds a projection selector, surface mode and required and optional domain lists. Requiring identical `x` and `ox` binds the exact module the shell will run. Modifying the bytes requires a new signed snapshot. A shell must opt into this profile explicitly.

This decision has a catalog consequence. The file metadata tag `i` denotes a torrent infohash. It cannot also silently advertise an intent handler. The guest can invoke intent operations if the shell exposes them. Automatic handler advertisement would need a separate agreement with the [intent catalog](https://github.com/napplet/naps/blob/005a70fd3e3f80f8221219c298c3a74170735b82/naps/NAP-INTENT.md#manifest-catalog-contract).

For a bundled module, the installer authenticates local metadata and pins the module hash independently. Kehto keeps that local principal separate from a publisher identity. Replacing the binary or declaring extra capabilities in an untrusted file cannot upgrade a signed installation.

## How much control does the guest have?

An application can use a game engine, charting library, software renderer or a custom layout system. The guest chooses the visual hierarchy, typography, hit testing, controls and interaction. The host can present a frame with [Canvas ImageData](https://developer.mozilla.org/en-US/docs/Web/API/CanvasRenderingContext2D/putImageData) without parsing guest markup or delegating access to its DOM. The shell still owns the viewport, focus traversal, permission UI and reserved shortcuts.

Raw frames have a measurable cost. A 1280 × 720 frame is 3,686,400 bytes. Copying that much at 60 frames per second moves about 211 MiB per second per copy. A guest should request animation only while changing and may render below the viewport resolution. Test animated and mostly static workloads separately. A future surface could negotiate partial updates or richer semantics, with independent bounds and compatibility rules. See the [current surface limits](surface.md).

## How do messages travel?

The shell discovers availability from the verified declarations and actual service wiring. A required domain with an unsatisfied dependency blocks admission. An optional domain can disappear from the initial offer. The instance sees the same list at boot, through `has` and in the optional shell environment. Permission checks still apply to every operation.

[CBOR](https://www.rfc-editor.org/rfc/rfc8949.html) carries structured data and raw bytes together. [Typed array tags](https://www.rfc-editor.org/rfc/rfc8746.html) distinguish an ArrayBuffer from a Uint8Array and preserve element widths and floating-point bit patterns. A format restricted to JSON would need its own binary convention and would lose negative zero on a normal stringify path. The binding never infers an encoding from a property name. Explicit domain encodings stay intact.

Every guest owns a private memory. The host takes a copy before accepting a submission, serializes deliveries and never waits on the guest stack for a permission prompt or a relay. In the browser binding a [terminated worker](https://developer.mozilla.org/en-US/docs/Web/API/Worker/terminate) has no opportunity to finish cleanup. The shell retires its instance, closes affected routes and discards late results. It must track accepted work with an independent lifetime separately. Blindly retrying a timed-out request could repeat a user-visible effect.

## Evidence and remaining work

| Check | What it establishes |
| --- | --- |
| [162-byte WAT guest](../examples/theme-reader) and [independent Node host](../test/interop/headless.mjs) | Another implementer can reproduce boot, required-contract refusal and the exact theme request from the draft alone. The fixture ignores the reply and push. |
| [Wasmtime and browser workers](../test/interop) | Identical local module hashes, requests, native actions and eight complete RGBA frame digests across hosts with independent CBOR codecs. |
| [Rust Echo and Swatch](../guest/examples) | Binary channels, shell readiness, optional theme, frame delivery and input work across the language boundary. |
| [Snake Scoreboard](../examples/snake) and [Kehto](https://github.com/kehto/web/pull/573) | The same guest runs in two shells, with local trust in the preview and signed test metadata in Kehto. |
| [Wubl Acid comparison](https://github.com/sandwichfarm/wubl/pull/177) | A high-rate application can reuse INC, provide its own control surface and compare exact sample buffers under load. Audio-specific messages and clocks belong to the application. |

A production native shell, tested assistive technology coverage and a portable intent catalog agreement remain useful before freezing a stable version. The current experiments give independent evidence for a subset of the protocol. They cannot certify every shell or domain.
