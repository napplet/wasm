// The same checks run before acknowledging the guest and before touching the DOM.
const cursors = new Set([
  'default', 'pointer', 'crosshair', 'text', 'grab', 'grabbing', 'ew-resize', 'ns-resize',
]);
const encoder = new TextEncoder();

function check(condition) {
  if (!condition) throw new TypeError('Invalid surface UI model');
}

function record(value, fields) {
  check(value !== null && typeof value === 'object');
  const prototype = Object.getPrototypeOf(value);
  check(prototype === null || prototype === Object.prototype);
  check(Object.keys(value).every(key => fields.includes(key)));
}

function text(value, limit) {
  check(typeof value === 'string' && value.length <= limit && value.trim() !== '');
  check(encoder.encode(value).length <= limit);
  return value;
}

/** Copy the closed, data-only UI model. No guest-controlled DOM or CSS names. */
export function validateUi(model) {
  record(model, ['label', 'cursor', 'textInput', 'actions']);
  const ui = { cursor: 'default', textInput: false, actions: [] };
  if (Object.hasOwn(model, 'label')) ui.label = text(model.label, 1024);
  if (Object.hasOwn(model, 'cursor')) {
    check(cursors.has(model.cursor));
    ui.cursor = model.cursor;
  }
  if (Object.hasOwn(model, 'textInput')) {
    check(typeof model.textInput === 'boolean');
    ui.textInput = model.textInput;
  }
  if (Object.hasOwn(model, 'actions')) {
    check(Array.isArray(model.actions) && model.actions.length <= 128);
    const ids = new Set();
    for (const action of model.actions) {
      record(action, ['id', 'label', 'disabled']);
      check(Object.hasOwn(action, 'id') && Object.hasOwn(action, 'label'));
      const id = text(action.id, 128);
      check(!ids.has(id));
      ids.add(id);
      const disabled = Object.hasOwn(action, 'disabled') ? action.disabled : false;
      check(typeof disabled === 'boolean');
      ui.actions.push({ id, label: text(action.label, 1024), disabled });
    }
  }
  return ui;
}
