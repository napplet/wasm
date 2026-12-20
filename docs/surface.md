# Drawing and input in a browser shell

A guest with `surface: "rgba8"` chooses every pixel. You can render a text editor, a chart, an instrument, or your own GPU-independent graphics engine into the same row-major buffer. Layout, hit testing, font selection, and drawing all belong to the guest. The portable interface consists of RGBA8 rows, input records and accessibility actions. The browser binding maps these to a canvas, focused input and native accessibility controls. A native shell can use a window or framebuffer and its own input facilities. A guest with `surface: "none"` has no drawing or input imports.

## Mounting a surface

Give each live guest a dedicated canvas. Size it with CSS inside the shell’s layout. Keep borders and padding on a wrapper and leave the canvas at its default fill behavior. Use CSS width and height for resizing. A transform alone can bypass the browser’s resize notifications until the next requested frame or pointer event.

```html
<div style="width: 100%; height: 20rem">
  <canvas aria-label="Scoreboard" style="display: block; width: 100%; height: 100%"></canvas>
</div>
```

```js
const endpoint = await prepared.start({
  canvas: document.querySelector('canvas'),
  domains,
  onMessage: dispatch,
});

// On removal, release listeners, pointer capture, accessibility controls and the worker.
endpoint.close();
```

Never share this canvas with another live guest or use it for privileged shell controls. Keep the publisher, permission prompts, and an exit control outside its rectangle. Avoid covering another target with a transparent guest. When hiding a guest, use `hidden` or `display: none` on its wrapper so the browser also hides its text input.

## Rendering

Boot and `resize` give the physical viewport in pixels. `scale` is the effective number of pixels per CSS pixel, reduced uniformly when needed to fit the 4,096-pixel edge and 4,194,304-pixel area limits. An empty layout box starts at 1 × 1. Draw again on resize.

Call `present` with tightly packed rows from the upper left, four bytes per pixel in red, green, blue, alpha order. Colors are sRGB with straight alpha. The guest can immediately reuse its buffer. Matching the viewport gives sharp results. A smaller buffer can save bandwidth and will stretch to the full canvas. For a guest raster of width `w`, convert a pointer coordinate to raster space with `x * w / viewport.width` and do the same for height.

Request a frame when work remains. Repeated requests coalesce. Each `frame` carries a monotonic millisecond timestamp. Request the next one explicitly. While the layout box is empty, the shell retains demand until the surface has room. Allow for long pauses in background tabs. A static view can simply repaint on input, resize, or an incoming contract message.

## Input and accessibility

- Pointer events carry an ID, device type, pressure, buttons, modifiers, and viewport coordinates. Capture starts on pointer down. A drag can yield coordinates outside the surface. End it on up or cancel.
- Wheel coordinates use the same viewport. Deltas keep their browser units, identified by `deltaMode` as CSS pixels (0), lines (1), or pages (2).
- Keyboard events go to the focused surface. Tab can leave it. The shell can reserve shortcuts before delivery. Clear held keys and drags on blur.
- Set `textInput: true` while editing. Show the insertion point and preedit text in your own UI. A native text field next to the canvas handles input method editors (IME) while the surface has focus. `composition` updates replace the preview, and an empty preview clears it. Insert committed `text` once. Handle movement and deletion with key events. A guest never gets a clipboard handle.
- Send a complete `ui` model whenever the accessible name, actions, cursor, or text mode changes. The shell maps actions to [native buttons in canvas fallback content](https://html.spec.whatwg.org/multipage/canvas.html#the-canvas-element). A focused action gets a visible label. Native activation delivers one `action` with its ID. Keep IDs stable across repaints and use the same command handlers as for pointer interactions.

```json
{
  "label": "Scoreboard, 12 points",
  "cursor": "pointer",
  "actions": [
    { "id": "pause", "label": "Pause" },
    { "id": "save", "label": "Save score", "disabled": true }
  ]
}
```

Labels are nonblank text up to 1,024 UTF-8 bytes. IDs are nonblank text up to 128 bytes and unique within the model. There are at most 128 actions. Cursors are limited to `default`, `pointer`, `crosshair`, `text`, `grab`, `grabbing`, `ew-resize`, and `ns-resize`. Unknown fields and invalid values reject the whole update. Omitting a field restores its default. Sending `{}` returns to the shell label, default cursor, no actions, and no text entry.

The accessibility model covers a surface name and actions. It cannot yet expose rich document structure, selection ranges, or a full native text accessibility tree. Test keyboard operation, small sizes, and the announced labels of your own guest. The host regression suite runs with `node --test test/surface.test.js`.
