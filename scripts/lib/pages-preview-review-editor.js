const storageKey = 'voteproof-preview-review-draft-v1';
const controls = {
  loaded: '目前已載入案件',
  first20: '前 20 筆案件',
  range: '篩選範圍內全部可結案案件',
};
const defaultOrder = Object.keys(controls);
const colors = ['backgroundColor', 'color', 'borderColor'];
const dimensions = {
  width: [48, 420], height: [32, 100], borderRadius: [0, 999],
  fontSize: [11, 28], paddingInline: [0, 40], paddingBlock: [0, 32], borderWidth: [0, 8],
};
const weights = ['400', '600', '700', '800'];
const alignments = ['start', 'center', 'end', 'space-between'];

function within(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function cleanButton(values) {
  const result = {};
  if (typeof values?.label === 'string' && values.label.trim()) result.label = values.label.trim().slice(0, 30);
  for (const property of colors) {
    if (/^#[a-f0-9]{6}$/i.test(values?.[property])) result[property] = values[property];
  }
  for (const [property, [min, max]] of Object.entries(dimensions)) {
    if (within(values?.[property], min, max)) result[property] = values[property];
  }
  if (weights.includes(values?.fontWeight)) result.fontWeight = values.fontWeight;
  return result;
}

function loadDraft() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(storageKey));
  } catch {}
  const knownOrder = Array.isArray(saved?.order) ? saved.order.filter(key => defaultOrder.includes(key)) : [];
  return {
    buttons: Object.fromEntries(defaultOrder.map(key => [key, cleanButton(saved?.buttons?.[key])])),
    order: [...new Set([...knownOrder, ...defaultOrder])],
    gap: within(saved?.gap, 0, 40) ? saved.gap : null,
    alignment: alignments.includes(saved?.alignment) ? saved.alignment : '',
  };
}

function toHex(value, fallback) {
  const channels = value.match(/^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/);
  if (!channels || channels[4] === '0') return fallback;
  return '#' + channels.slice(1, 4).map(n => Number(n).toString(16).padStart(2, '0')).join('');
}

export function mountReviewEditor() {
  const admin = document.getElementById('admin-panel');
  const template = document.getElementById('preview-review-editor-template');
  if (!admin || !template) return;

  const editor = template.content.firstElementChild.cloneNode(true);
  editor.id = 'preview-review-editor';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'btn btn-white preview-review-toggle';
  toggle.textContent = '視覺編輯';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', editor.id);

  const targetSelect = editor.querySelector('[data-editor-target]');
  const swapSelect = editor.querySelector('[data-editor-swap]');
  const labelInput = editor.querySelector('[data-editor-label]');
  const status = editor.querySelector('[data-editor-status]');
  const styleInputs = [...editor.querySelectorAll('[data-editor-style]')];
  const layoutInputs = [...editor.querySelectorAll('[data-editor-layout]')];
  const moveButtons = [...editor.querySelectorAll('[data-editor-move]')];
  const originals = new WeakMap();
  let saved = loadDraft();
  let draft = structuredClone(saved);
  let activeKey = 'first20';
  let editing = false;

  function targets() {
    return [...admin.querySelectorAll('.review-selection-bar button[data-review-control]:not([hidden])')];
  }

  function renderButtons() {
    const available = targets();
    if (!available.length) return;
    const bar = available[0].parentElement;
    const byKey = new Map(available.map(button => [button.dataset.reviewControl, button]));
    const ordered = draft.order.map(key => byKey.get(key)).filter(Boolean);

    // Move real buttons so keyboard order follows the layout as well.
    if (ordered.some((button, index) => button !== available[index]))
      bar.append(...ordered);

    bar.style.gap = draft.gap === null ? '' : draft.gap + 'px';
    bar.style.justifyContent = draft.alignment && (draft.alignment === 'start' || draft.alignment === 'end')
      ? 'flex-' + draft.alignment : draft.alignment;
    bar.toggleAttribute('data-preview-custom-alignment', Boolean(draft.alignment));

    for (const button of ordered) {
      const key = button.dataset.reviewControl;
      if (!originals.has(button)) originals.set(button, button.textContent);
      const changes = draft.buttons[key] ?? {};
      const label = changes.label || originals.get(button);
      if (button.textContent !== label) button.textContent = label;
      for (const property of colors) button.style[property] = changes[property] ?? '';
      for (const property of Object.keys(dimensions))
        button.style[property] = changes[property] === undefined ? '' : changes[property] + 'px';
      button.style.minHeight = changes.height === undefined ? '' : '0';
      button.style.fontWeight = changes.fontWeight ?? '';
      button.toggleAttribute('data-preview-fixed-width', changes.width !== undefined);
      button.toggleAttribute('data-preview-edit-selected', editing && key === activeKey);
    }
  }

  function updateFields() {
    const available = targets();
    const keys = available.map(button => button.dataset.reviewControl);
    if (!keys.includes(activeKey)) activeKey = keys[0];
    const button = available.find(item => item.dataset.reviewControl === activeKey);
    if (!button) return;
    targetSelect.replaceChildren(...keys.map(key => new Option(controls[key], key)));
    targetSelect.value = activeKey;
    swapSelect.replaceChildren(new Option('選擇按鈕…', ''), ...keys.filter(key => key !== activeKey).map(key => new Option(controls[key], key)));
    swapSelect.disabled = keys.length < 2;
    for (const move of moveButtons) move.disabled = !keys[keys.indexOf(activeKey) + Number(move.dataset.editorMove)];

    labelInput.value = button.textContent;
    const style = getComputedStyle(button);
    const changes = draft.buttons[activeKey] ?? {};
    for (const input of styleInputs) {
      const property = input.dataset.editorStyle;
      if (colors.includes(property)) {
        const fallback = property === 'backgroundColor'
          ? toHex(getComputedStyle(admin).backgroundColor, '#1f1f1f') : '#b0b0b0';
        input.value = toHex(style[property], fallback);
      } else if (['width', 'height', 'fontWeight'].includes(property)) {
        input.value = changes[property] ?? '';
      } else {
        input.value = changes[property] ?? parseFloat(style[property]);
      }
    }
    layoutInputs[0].value = draft.gap ?? parseFloat(getComputedStyle(button.parentElement).gap);
    layoutInputs[1].value = draft.alignment;
  }

  function setEditing(open) {
    editing = open;
    toggle.setAttribute('aria-expanded', String(open));
    editor.hidden = !open;
    admin.classList.toggle('preview-review-editing', open);
    renderButtons();
    if (open) {
      updateFields();
      targetSelect.focus();
    }
  }

  function mount() {
    const modes = admin.querySelector('.review-modes');
    const bar = admin.querySelector('.review-selection-bar');
    if (!modes || !bar || !targets().length) return;
    if (editor.nextElementSibling !== bar) {
      modes.after(toggle);
      bar.before(editor);
      renderButtons();
      updateFields();
    }
  }

  function changed() {
    renderButtons();
    status.textContent = '草稿有尚未儲存的變更。';
  }

  function select(key) {
    activeKey = key;
    renderButtons();
    updateFields();
  }

  function swapWith(key) {
    if (!key) return;
    const from = draft.order.indexOf(activeKey), to = draft.order.indexOf(key);
    [draft.order[from], draft.order[to]] = [draft.order[to], draft.order[from]];
    changed();
    updateFields();
  }

  toggle.addEventListener('click', () => setEditing(!editing));
  editor.querySelector('[data-editor-close]').addEventListener('click', () => {
    setEditing(false);
    toggle.focus();
  });
  targetSelect.addEventListener('change', () => select(targetSelect.value));
  swapSelect.addEventListener('change', () => swapWith(swapSelect.value));
  for (const move of moveButtons) move.addEventListener('click', () => {
    const keys = targets().map(button => button.dataset.reviewControl);
    swapWith(keys[keys.indexOf(activeKey) + Number(move.dataset.editorMove)]);
  });

  admin.addEventListener('pointerdown', event => {
    const button = event.target.closest('button[data-review-control]:disabled');
    if (editing && button) select(button.dataset.reviewControl);
  }, true);
  admin.addEventListener('click', event => {
    const button = event.target.closest('button[data-review-control]');
    if (!editing || !button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    select(button.dataset.reviewControl);
  }, true);

  function modify(property, value) {
    draft.buttons[activeKey] = cleanButton({ ...draft.buttons[activeKey], [property]: value });
    changed();
  }

  labelInput.addEventListener('input', () => modify('label', labelInput.value));
  for (const input of styleInputs) input.addEventListener('input', () => {
    if (input.validity.badInput || input.value && !input.validity.valid) return;
    modify(input.dataset.editorStyle, input.type === 'number' ? input.valueAsNumber : input.value);
  });
  layoutInputs[0].addEventListener('input', () => {
    const input = layoutInputs[0];
    if (!input.validity.valid) return;
    draft.gap = input.value === '' ? null : input.valueAsNumber;
    changed();
  });
  layoutInputs[1].addEventListener('change', () => {
    draft.alignment = alignments.includes(layoutInputs[1].value) ? layoutInputs[1].value : '';
    changed();
  });

  editor.querySelector('[data-editor-default]').addEventListener('click', () => {
    delete draft.buttons[activeKey];
    changed();
    updateFields();
  });
  editor.querySelector('[data-editor-layout-default]').addEventListener('click', () => {
    draft.order = [...defaultOrder];
    draft.gap = null;
    draft.alignment = '';
    changed();
    updateFields();
  });
  editor.querySelector('[data-editor-undo]').addEventListener('click', () => {
    draft = structuredClone(saved);
    renderButtons();
    updateFields();
    status.textContent = '已復原至上次儲存的草稿。';
  });
  editor.querySelector('[data-editor-save]').addEventListener('click', () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
      saved = structuredClone(draft);
      status.textContent = '草稿已儲存於此瀏覽器。';
    } catch {
      status.textContent = '此瀏覽器無法儲存草稿。';
    }
  });
  new MutationObserver(mount).observe(admin, { childList: true, subtree: true });
  mount();
}
