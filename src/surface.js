import { validateUi } from './ui.js';

const owned = new WeakSet();
const MAX_PIXELS = 4_194_304;
const MAX_SIDE = 4096;
const modifiers = ({ altKey, ctrlKey, metaKey, shiftKey }) => ({ altKey, ctrlKey, metaKey, shiftKey });

function measure({ width, height }, view) {
  const ratio = view.devicePixelRatio || 1;
  if (!width || !height) return { visible: false, size: { width: 1, height: 1, scale: ratio } };
  const scale = Math.min(ratio, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  return {
    visible: true,
    size: { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), scale },
  };
}

// A native editor must participate in layout for the browser to dispatch IME events.
// It only exists beside a visible, opted-in canvas and cannot take focus from other views.
function textProxy(canvas, on, fire) {
  const editor = canvas.ownerDocument.createElement('textarea');
  editor.autocomplete = 'off';
  editor.autocapitalize = 'off';
  editor.spellcheck = false;
  editor.translate = false;
  editor.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;clip-path:inset(50%);pointer-events:none';
  const editing = () => editor.isConnected && editor.getRootNode().activeElement === editor &&
    editor.nextSibling === canvas && canvas.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  let composing = false;
  let committed;
  const clear = () => {
    composing = false;
    committed = undefined;
    editor.value = '';
  };
  on(editor, 'blur', clear);
  on(editor, 'keydown', () => { committed = undefined; });
  on(editor, 'compositionstart', () => { composing = editing(); });
  on(editor, 'compositionupdate', event => {
    if (editing()) fire('composition', { text: event.data });
  });
  on(editor, 'compositionend', event => {
    if (!editing()) return clear();
    composing = false;
    editor.value = '';
    committed = event.data;
    fire('composition', { text: '' });
    if (committed) fire('text', { text: committed });
  });
  on(editor, 'input', event => {
    if (!editing()) return clear();
    if (composing || event.isComposing) return;
    const text = editor.value;
    // Engines may deliver the final insertion before or after compositionend.
    const duplicate = text === committed && /Composition/.test(event.inputType);
    clear();
    if (text && !duplicate) fire('text', { text });
  });
  return { editor, editing };
}

/** Own a dedicated canvas for one endpoint. All guest output stays within its rectangle. */
export function createSurface(canvas, emit) {
  const view = canvas?.ownerDocument?.defaultView;
  if (!view || !(canvas instanceof view.HTMLCanvasElement) || typeof emit !== 'function') {
    throw new TypeError('Expected an HTML canvas and surface event handler');
  }
  if (owned.has(canvas)) throw new Error('Canvas already has a surface');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D context unavailable');

  const stop = new view.AbortController();
  const on = (target, type, listener, options) =>
    target.addEventListener(type, listener, { ...options, signal: stop.signal });
  const fire = (type, fields) => {
    if (!stop.signal.aborted) emit({ type, time: view.performance.now(), ...fields });
  };
  const attributes = ['aria-label', 'tabindex', 'width', 'height'].map(key => [key, canvas.getAttribute(key)]);
  const save = key => [key, canvas.style.getPropertyValue(key), canvas.style.getPropertyPriority(key)];
  const outline = save('outline');
  const styles = ['touch-action', 'cursor', 'contain', 'contain-intrinsic-size', 'aspect-ratio'].map(save);
  const tabIndex = canvas.hasAttribute('tabindex') ? canvas.tabIndex : 0;
  const label = canvas.getAttribute('aria-label') || canvas.title || 'Napplet';
  const { editor, editing } = textProxy(canvas, on, fire);
  const controls = canvas.ownerDocument.createElement('span');
  const buttons = new Map();
  const captured = new Set();
  let viewport = measure(canvas.getBoundingClientRect(), view);
  let wantText = false;
  let focused = false;
  let frame;
  let requested = false;
  let scheduled = null;

  // Keep the guest's backing resolution out of the host's layout calculations.
  const css = view.getComputedStyle(canvas);
  if (css.contain === 'none') canvas.style.contain = 'size';
  if (css.aspectRatio === 'auto' && canvas.width && canvas.height) {
    canvas.style.aspectRatio = canvas.width + ' / ' + canvas.height;
  }
  canvas.style.containIntrinsicSize = canvas.width + 'px ' + canvas.height + 'px';
  canvas.style.touchAction = 'none';
  canvas.tabIndex = tabIndex;
  canvas.setAttribute('aria-label', label);
  canvas.append(controls);

  function active() {
    return canvas.getRootNode().activeElement;
  }

  function paint() {
    if (frame) context.putImageData(frame, 0, 0);
    else context.clearRect(0, 0, canvas.width, canvas.height);
    // Canvas fallback buttons are keyboard-accessible but have no native visual box.
    const button = active();
    if (button?.parentNode !== controls) return;
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    context.save();
    context.scale(canvas.width / width, canvas.height / height);
    context.fillStyle = '#111';
    context.fillRect(0, height - 28, width, 28);
    context.fillStyle = '#fff';
    context.font = 'bold 14px sans-serif';
    context.fillText(button.textContent, 6, height - 9, Math.max(1, width - 12));
    context.restore();
  }

  function updateEditor() {
    const enabled = wantText && viewport.visible;
    canvas.tabIndex = enabled ? -1 : tabIndex;
    if (enabled) {
      editor.tabIndex = tabIndex;
      editor.setAttribute('aria-label', canvas.getAttribute('aria-label'));
      if (canvas.previousSibling !== editor) canvas.before(editor);
      if (active() === canvas) editor.focus({ preventScroll: true });
    } else {
      if (active() === editor && viewport.visible) canvas.focus({ preventScroll: true });
      editor.remove();
    }
  }

  // ResizeObserver does not notify transform-only changes. Resample on actual
  // input or frame demand, without polling idle or hidden guests.
  function refresh(box) {
    if (stop.signal.aborted) return;
    const { visible, size } = viewport;
    viewport = measure(box, view);
    if (visible !== viewport.visible) updateEditor();
    const { width, height, scale } = viewport.size;
    if (width !== size.width || height !== size.height || scale !== size.scale) {
      fire('resize', viewport.size);
    }
  }

  function schedule() {
    if (!requested || scheduled !== null || !viewport.visible || stop.signal.aborted) return;
    scheduled = view.requestAnimationFrame(() => {
      refresh(canvas.getBoundingClientRect());
      scheduled = null;
      if (!viewport.visible) return;
      requested = false;
      fire('frame');
    });
  }

  function resize() {
    refresh(canvas.getBoundingClientRect());
    schedule();
  }

  function watchScale() {
    const query = view.matchMedia('(resolution: ' + view.devicePixelRatio + 'dppx)');
    on(query, 'change', () => { watchScale(); resize(); }, { once: true });
  }

  const observer = new view.ResizeObserver(resize);
  observer.observe(canvas);
  watchScale();
  on(view, 'resize', resize);

  const owns = target => target === canvas || target === editor || target?.parentNode === controls;
  for (const element of [canvas, editor]) {
    on(element, 'focusin', event => {
      if (!owns(event.target)) return;
      if (!focused) fire('focus');
      focused = true;
      if (event.target === editor) canvas.style.outline = '2px solid Highlight';
      if (event.target.parentNode === controls) paint();
    });
    on(element, 'focusout', event => {
      if (!owns(event.target)) return;
      if (event.target === editor) canvas.style.setProperty(...outline);
      if (event.target.parentNode === controls) paint();
      if (owns(event.relatedTarget)) return;
      focused = false;
      fire('blur');
    });
    for (const type of ['keydown', 'keyup']) {
      on(element, type, event => {
        if (event.target !== element || active() !== element || event.defaultPrevented) return;
        if (element === editor && !editing()) return;
        const { key, code, repeat } = event;
        if (element === canvas && !event.altKey && !event.ctrlKey && !event.metaKey &&
            (key === ' ' || key.startsWith('Arrow'))) event.preventDefault();
        fire(type, { key, code, repeat, ...modifiers(event) });
      });
    }
  }

  function position(event) {
    const box = canvas.getBoundingClientRect();
    refresh(box);
    schedule();
    return {
      x: (event.clientX - box.left) * viewport.size.width / (box.width || 1),
      y: (event.clientY - box.top) * viewport.size.height / (box.height || 1),
    };
  }

  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
    on(canvas, type, event => {
      if (event.target !== canvas || event.defaultPrevented) return;
      const { pointerId, pointerType, buttons, button, pressure } = event;
      if (type === 'pointerdown') {
        event.preventDefault();
        const target = editor.isConnected ? editor : canvas;
        target.focus({ preventScroll: true });
        if (event.isTrusted && canvas.isConnected && !stop.signal.aborted) {
          canvas.setPointerCapture(pointerId);
          captured.add(pointerId);
        }
      } else if (type !== 'pointermove') {
        if (!captured.delete(pointerId) && type === 'lostpointercapture') return;
      }
      fire(type === 'lostpointercapture' ? 'pointercancel' : type, {
        ...position(event), pointerId, pointerType, buttons, button, pressure, ...modifiers(event),
      });
    });
  }
  on(canvas, 'wheel', event => {
    if (event.target !== canvas || event.defaultPrevented) return;
    const { deltaMode, deltaX, deltaY } = event;
    if (focused && !event.ctrlKey && !event.metaKey) event.preventDefault();
    fire('wheel', { ...position(event), deltaMode, deltaX, deltaY, ...modifiers(event) });
  }, { passive: false });

  owned.add(canvas);
  return {
    size: () => ({ ...viewport.size }),
    present(rgba, width, height) {
      if (stop.signal.aborted) return;
      if (![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= MAX_SIDE) ||
          width * height > MAX_PIXELS || rgba.byteLength !== width * height * 4) {
        throw new RangeError('Invalid surface dimensions');
      }
      const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      frame = new view.ImageData(pixels, width, height);
      // Shrink first when crossing from portrait to landscape to bound both allocations.
      if (canvas.height > height) canvas.height = height;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      paint();
    },
    ui(model) {
      if (stop.signal.aborted) return;
      const ui = validateUi(model);
      canvas.style.cursor = ui.cursor;
      canvas.setAttribute('aria-label', ui.label ?? label);
      wantText = ui.textInput;
      updateEditor();
      // Keep native button identity and focus stable during frequent model updates.
      const retain = new Set(ui.actions.map(action => action.id));
      for (const [id, button] of buttons) {
        if (retain.has(id)) continue;
        button.remove();
        buttons.delete(id);
      }
      ui.actions.forEach(({ id, label, disabled }, index) => {
        let button = buttons.get(id);
        if (!button) {
          button = canvas.ownerDocument.createElement('button');
          button.type = 'button';
          button.addEventListener('click', () => {
            if (buttons.get(id) === button && !button.disabled) fire('action', { id });
          });
          buttons.set(id, button);
        }
        if (button.textContent !== label) button.textContent = label;
        button.disabled = disabled;
        const current = controls.children[index] ?? null;
        if (current !== button) controls.insertBefore(button, current);
      });
      if (active()?.parentNode === controls) paint();
    },
    requestFrame() {
      requested = true;
      schedule();
    },
    dispose() {
      if (stop.signal.aborted) return;
      stop.abort();
      observer.disconnect();
      if (scheduled !== null) view.cancelAnimationFrame(scheduled);
      for (const id of captured) if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      captured.clear();
      buttons.clear();
      editor.remove();
      controls.remove();
      frame = null;
      context.clearRect(0, 0, canvas.width, canvas.height);
      for (const [key, value] of attributes) {
        if (value === null) canvas.removeAttribute(key);
        else canvas.setAttribute(key, value);
      }
      for (const style of [...styles, outline]) canvas.style.setProperty(...style);
      owned.delete(canvas);
    },
  };
}
