const draftKey = 'voteproof-preview-visual-v2';
const legacyKey = 'voteproof-preview-review-draft-v1';
const excluded = 'script, style, template, option, [hidden], [aria-hidden="true"], #ui-preview-banner, #preview-visual-editor';
const buttonOrder = ['loaded', 'first20', 'range'];
const reviewKey = key => '#admin-panel [data-review-control="' + key + '"]';
const fields = [
  ['layout','display','排列方式',{block:'區塊',flex:'彈性排列',grid:'網格'}],
  ['layout','flexDirection','排列方向',{row:'橫向',column:'直向','row-reverse':'橫向反轉','column-reverse':'直向反轉'}],
  ['layout','justifyContent','主軸對齊',{'flex-start':'靠前',center:'置中','flex-end':'靠後','space-between':'兩端對齊','space-evenly':'均分'}],
  ['layout','alignItems','交叉軸對齊',{start:'靠前',center:'置中',end:'靠後',stretch:'填滿'}],
  ['layout','gridTemplateColumns','網格欄數',{1:'一欄',2:'兩欄',3:'三欄',4:'四欄',5:'五欄',6:'六欄'}],
  ['layout','gap','元件間距',0,120],
  ['layout','marginBlock','上下外距',-60,160],
  ['layout','marginInline','左右外距',-60,160],
  ['size','width','寬度',12,1600],
  ['size','height','高度',12,1600],
  ['size','maxWidth','最大寬度',12,1600],
  ['size','minHeight','最小高度',0,1200],
  ['size','paddingInline','左右內距',0,100],
  ['size','paddingBlock','上下內距',0,100],
  ['size','borderRadius','圓角',0,999],
  ['size','borderWidth','邊框粗細',0,16],
  ['appearance','color','文字色','color'],
  ['appearance','backgroundColor','背景色','color'],
  ['appearance','borderColor','邊框色','color'],
  ['appearance','borderStyle','邊框樣式',{solid:'實線',dashed:'虛線',dotted:'點線',none:'無'}],
  ['appearance','fontSize','字級',8,72],
  ['appearance','letterSpacing','字距',-4,20],
  ['appearance','fontWeight','字重',{400:'一般',500:'中等',600:'中粗',700:'粗體',800:'特粗',900:'最粗'}],
  ['appearance','textAlign','文字對齊',{left:'靠左',center:'置中',right:'靠右',justify:'左右對齊'}],
  ['appearance','textDecorationLine','文字裝飾',{none:'無',underline:'底線','line-through':'刪除線'}],
  ['appearance','opacity','不透明度 (%)',10,100],
  ['appearance','boxShadow','陰影',{none:'無','0 3px 10px #0003':'柔和','0 8px 24px #0005':'浮起'}],
];
const cleanStyle = (value, type, max) => {
  if (type === 'color') return /^#[\da-f]{6}$/i.test(value) ? value : undefined;
  if (typeof type === 'number') return Number.isInteger(value) && value >= type && value <= max ? value : undefined;
  return Object.hasOwn(type, value) ? String(value) : undefined;
};
const cssValue = (property, value, type) => {
  if (value === undefined) return '';
  if (property === 'opacity') return String(value / 100);
  if (property === 'gridTemplateColumns') return 'repeat(' + value + ',minmax(0,1fr))';
  return typeof type === 'number' ? value + 'px' : value;
};

function readDraft() {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey));
    if (saved?.edits && saved?.orders) return saved;
    const legacy = JSON.parse(localStorage.getItem(legacyKey));
    const edits = {}, orders = {};
    if (legacy?.buttons) {
      for (const key of buttonOrder) {
        const { label, ...style } = legacy.buttons[key] ?? {};
        edits[reviewKey(key)] = { style, text: label ? { 0:label } : {} };
      }
      const parent = '#admin-panel .review-selection-bar';
      const oldOrder = legacy.order?.filter(key => buttonOrder.includes(key));
      if (oldOrder?.length === buttonOrder.length)
        orders[parent] = { initial:buttonOrder.map(reviewKey), current:oldOrder.map(reviewKey) };
      const alignment = {start:'flex-start',end:'flex-end',center:'center','space-between':'space-between'};
      edits[parent] = { text:{}, style:{ gap:legacy.gap, justifyContent:alignment[legacy.alignment] } };
    }
    return { edits, orders };
  } catch {
    return { edits:{}, orders:{} };
  }
}

function editable(element) {
  return element instanceof HTMLElement && element !== document.body && element !== document.documentElement &&
    !element.closest(excluded) && !['NOSCRIPT','BR'].includes(element.tagName);
}

function describe(element) {
  const label = (element.getAttribute('aria-label') || element.textContent).replace(/\s+/g, ' ').trim().slice(0, 36);
  return element.localName + (label ? ' · ' + label : element.id ? ' · ' + element.id : '');
}

function textNodes(element) {
  if (element.matches('textarea, select, input, output, [contenteditable]')) return [];
  return [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && node.data.trim());
}

function hexColor(value) {
  const rgb = value.match(/^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/);
  return rgb && rgb[4] !== '0' ? '#' + rgb.slice(1, 4).map(n => Number(n).toString(16).padStart(2, '0')).join('') : '#1f1f1f';
}

export function mountVisualEditor() {
  const banner = document.getElementById('ui-preview-banner');
  const editor = document.getElementById('preview-visual-editor-template').content.firstElementChild.cloneNode(true);
  const launch = document.createElement('button');
  launch.type = 'button';
  launch.className = 'btn btn-white preview-visual-launch';
  launch.textContent = '視覺編輯';
  launch.setAttribute('aria-controls', editor.id);
  launch.setAttribute('aria-expanded', 'false');
  banner.querySelector('details').before(launch);
  document.body.append(editor);

  const control = name => editor.querySelector('[data-visual-' + name + ']');
  const inspector = control('inspector'), textInput = control('text'), textPart = control('text-part');
  const childSelect = control('child'), swapSelect = control('swap'), pick = control('pick'), status = control('status');
  const inputs = fields.map(([group, property, caption, type, max]) => {
    const label = document.createElement('label');
    const input = document.createElement(typeof type === 'object' ? 'select' : 'input');
    if (typeof type === 'object') {
      input.append(new Option('預設', ''), ...Object.entries(type).map(([value, title]) => new Option(title, value)));
    } else if (type === 'color') {
      input.type = 'color';
    } else {
      input.type = 'number';
      input.min = type;
      input.max = max;
      input.step = 1;
      input.placeholder = '預設';
    }
    label.append(caption + (typeof type === 'number' && property !== 'opacity' ? '（px）' : ''), input);
    const container = editor.querySelector('[data-visual-group="' + group + '"]');
    let slider;
    if (input.type === 'number') {
      slider = document.createElement('input');
      slider.type = 'range';
      slider.min = type;
      slider.max = max;
      slider.setAttribute('aria-label', caption + '滑桿');
      const field = document.createElement('div');
      field.append(label, slider);
      container.append(field);
    } else {
      container.append(label);
    }
    return { input, slider, property, type, max };
  });

  const known = new WeakMap(), live = new Map(), baseStyles = new WeakMap(), baseText = new WeakMap();
  const previouslyEdited = new Set(), previousOrders = new Map();
  const undo = [], redo = [];
  let draft = readDraft(), chosen, hovered, picking = false, editing = false, frame;

  function keyOf(element) {
    if (known.has(element)) return known.get(element);
    const parts = [];
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      if (node.id) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      if (node.dataset.reviewControl) {
        parts.unshift(reviewKey(node.dataset.reviewControl));
        break;
      }
      if (node.dataset.caseId && node.matches('.admin-case-row')) {
        parts.unshift('#admin-panel .admin-case-row[data-case-id="' + CSS.escape(node.dataset.caseId) + '"]');
        break;
      }
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === node.localName) index++;
      }
      parts.unshift(node.localName + ':nth-of-type(' + index + ')');
    }
    const key = (parts[0]?.startsWith('#') ? '' : 'body > ') + parts.join(' > ');
    known.set(element, key);
    live.set(key, element);
    return key;
  }

  function resolve(key) {
    const cached = live.get(key);
    if (cached?.isConnected) return cached;
    try {
      const match = document.querySelector(key);
      if (!editable(match) || known.has(match) && known.get(match) !== key) return null;
      live.set(key, match);
      known.set(match, key);
      return match;
    } catch {
      return null;
    }
  }

  function applyEdit(element, edit) {
    let original = baseStyles.get(element);
    if (!original) baseStyles.set(element, original = {});
    for (const {property, type, max} of inputs) {
      const value = cleanStyle(edit?.style?.[property], type, max);
      if (value !== undefined) {
        original[property] ??= element.style[property];
        element.style[property] = cssValue(property, value, type);
      } else if (Object.hasOwn(original, property)) {
        element.style[property] = original[property];
        delete original[property];
      }
    }
    for (const [index, node] of textNodes(element).entries()) {
      const value = edit?.text?.[index];
      if (typeof value === 'string' && value.trim() && value.length <= 400) {
        if (!baseText.has(node)) baseText.set(node, node.data);
        if (node.data !== value) node.data = value;
      } else if (baseText.has(node)) {
        node.data = baseText.get(node);
        baseText.delete(node);
      }
    }
  }

  function applyOrder(keys) {
    const ordered = keys.map(resolve);
    const parent = ordered[0]?.parentElement;
    if (!parent || ordered.some(element => element?.parentElement !== parent)) return;
    const reorder = new Set(ordered);
    const next = [...parent.children].map(element => reorder.has(element) ? ordered.shift() : element);
    for (let index = next.length - 2; index >= 0; index--) {
      if (next[index].nextElementSibling !== next[index + 1]) parent.insertBefore(next[index], next[index + 1]);
    }
  }

  function render() {
    for (const [key, element] of live) if (!element.isConnected) live.delete(key);
    const keys = new Set([...previouslyEdited, ...Object.keys(draft.edits)]);
    for (const key of keys) {
      const element = resolve(key);
      if (element) applyEdit(element, draft.edits[key]);
      if (draft.edits[key]) previouslyEdited.add(key);
      else previouslyEdited.delete(key);
    }
    for (const [key, before] of previousOrders) {
      if (!draft.orders[key]) {
        applyOrder(before);
        previousOrders.delete(key);
      }
    }
    for (const [key, order] of Object.entries(draft.orders)) {
      applyOrder(order.current);
      previousOrders.set(key, order.initial);
    }
  }

  function selectOptions(select, options, empty) {
    select.replaceChildren(new Option(empty, ''), ...options.map(element => new Option(describe(element), keyOf(element))));
    select.disabled = !options.length;
  }

  function siblings() {
    return [...chosen.parentElement.children].filter(editable);
  }

  function syncText() {
    const node = textNodes(chosen)[Number(textPart.value)];
    textInput.value = node?.data.trim() ?? '';
  }

  function refreshInspector() {
    control('undo').disabled = !undo.length;
    control('redo').disabled = !redo.length;
    inspector.hidden = !chosen?.isConnected;
    if (inspector.hidden) return;
    const rect = chosen.getBoundingClientRect();
    control('selected').textContent = describe(chosen) + ' · ' + Math.round(rect.width) + ' × ' + Math.round(rect.height);
    control('parent').disabled = !editable(chosen.parentElement);
    selectOptions(childSelect, [...chosen.children].filter(editable), '選擇子元件…');
    const peers = siblings();
    selectOptions(swapSelect, peers.filter(element => element !== chosen), '選擇同層元件…');
    for (const button of editor.querySelectorAll('[data-visual-move]'))
      button.disabled = !peers[peers.indexOf(chosen) + Number(button.dataset.visualMove)];
    control('reset-order').disabled = !draft.orders[keyOf(chosen.parentElement)];
    const parts = textNodes(chosen);
    textPart.replaceChildren(...parts.map((node, index) => new Option(node.data.trim().slice(0, 30), String(index))));
    textPart.parentElement.hidden = parts.length < 2;
    textInput.parentElement.hidden = !parts.length;
    control('no-text').hidden = Boolean(parts.length);
    syncText();
    const computed = getComputedStyle(chosen);
    const style = draft.edits[keyOf(chosen)]?.style;
    for (const {input,slider,property,type} of inputs) {
      input.value = style?.[property] ?? (type === 'color' ? hexColor(computed[property]) : '');
      if (slider) {
        input.placeholder = computed[property] || '預設';
        const effective = property === 'opacity' ? Number(computed.opacity) * 100 : parseFloat(computed[property]);
        slider.value = style?.[property] ?? (Number.isFinite(effective) ? Math.round(effective) : slider.min);
      }
    }
  }

  function select(element) {
    if (!editable(element)) return;
    chosen?.removeAttribute('data-visual-chosen');
    chosen = element;
    chosen.setAttribute('data-visual-chosen', '');
    showInspector(true);
    refreshInspector();
  }

  function change(update, refresh = false, checkpoint = true) {
    if (checkpoint) undo.push(structuredClone(draft));
    if (undo.length > 60) undo.shift();
    redo.length = 0;
    update();
    render();
    if (refresh) refreshInspector();
    control('undo').disabled = false;
    control('redo').disabled = true;
    status.textContent = '有尚未儲存的變更。';
  }

  function entry() {
    const key = keyOf(chosen);
    return draft.edits[key] ??= { style:{}, text:{} };
  }

  function swap(element) {
    if (!element || element === chosen || element.parentElement !== chosen.parentElement) return;
    const peers = siblings().map(keyOf);
    const key = keyOf(chosen.parentElement);
    const from = peers.indexOf(keyOf(chosen)), to = peers.indexOf(keyOf(element));
    const initial = draft.orders[key]?.initial ?? [...peers];
    [peers[from], peers[to]] = [peers[to], peers[from]];
    change(() => { draft.orders[key] = {initial, current:peers}; }, true);
  }

  function setPicking(enabled) {
    picking = enabled;
    pick.setAttribute('aria-pressed', String(enabled));
    control('interact').setAttribute('aria-pressed', String(!enabled));
    document.body.classList.toggle('preview-visual-picking', enabled);
  }

  function dockToPage() {
    const location = editor.hidden ? document.body : [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
    if (editor.parentElement !== location) location.append(editor);
  }

  const divider = editor.querySelector('.visual-editor-divider');
  function syncDivider() {
    if (editor.hidden) return;
    divider.setAttribute('aria-valuemin', '150');
    divider.setAttribute('aria-valuemax', String(Math.round(Math.min(document.documentElement.clientWidth * .52, 640))));
    divider.setAttribute('aria-valuenow', String(Math.round(editor.getBoundingClientRect().width)));
  }
  function resizeDock(width) {
    document.body.style.setProperty('--visual-preferred-width', width + 'px');
    syncDivider();
  }
  divider.addEventListener('pointerdown', event => {
    if (event.button === 0) divider.setPointerCapture(event.pointerId);
  });
  divider.addEventListener('pointermove', event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    resizeDock(editor.hasAttribute('data-visual-opposite') ? event.clientX : document.documentElement.clientWidth - event.clientX);
  });
  divider.addEventListener('keydown', event => {
    if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const grow = (event.key === 'ArrowRight') === editor.hasAttribute('data-visual-opposite');
    resizeDock(editor.offsetWidth + (grow ? 16 : -16));
  });
  window.addEventListener('resize', syncDivider);

  function showInspector(show) {
    editor.hidden = !show;
    document.body.classList.toggle('preview-visual-split', show);
    document.body.classList.toggle('preview-visual-left', show && editor.hasAttribute('data-visual-opposite'));
    launch.setAttribute('aria-expanded', String(show));
    dockToPage();
    syncDivider();
  }
  function setOpen(open) {
    editing = open;
    showInspector(false);
    chosen?.removeAttribute('data-visual-chosen');
    chosen = null;
    setPicking(open);
    launch.textContent = open ? '結束編輯' : '視覺編輯';
    launch.title = open ? '點選網頁上的按鈕或文字以展開設定' : '';
    hint.hidden = !open;
    if (!open) launch.focus();
  }
  const hint = document.createElement('span');
  hint.hidden = true;
  hint.textContent = '點選按鈕或文字以展開設定';
  launch.after(hint);
  launch.addEventListener('click', () => setOpen(!editing));
  control('dock').addEventListener('click', () => {
    editor.toggleAttribute('data-visual-opposite');
    showInspector(true);
  });
  control('close').addEventListener('click', () => setOpen(false));
  pick.addEventListener('click', () => setPicking(true));
  control('interact').addEventListener('click', () => setPicking(false));
  document.addEventListener('keydown', event => {
    if (!editing || event.isComposing || event.defaultPrevented) return;
    if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
      if (editor.hidden) setOpen(false);
      else setPicking(false);
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    // Let the site's own forms keep native text undo in interaction mode.
    if (!editor.contains(event.target) && event.target.closest?.('textarea, input, [contenteditable="true"]')) return;
    event.preventDefault();
    const forward = key === 'y' || event.shiftKey;
    travel(forward ? redo : undo, forward ? undo : redo);
  });
  function targetOf(node) {
    const element = node instanceof HTMLElement ? node : node?.closest?.('svg')?.parentElement;
    return element?.closest('button, a') ?? element;
  }
  function pointTarget(event) { return targetOf(event.target); }
  document.addEventListener('pointerover', event => {
    if (!picking) return;
    hovered?.removeAttribute('data-visual-hover');
    hovered = pointTarget(event);
    if (editable(hovered)) hovered.setAttribute('data-visual-hover', '');
  });
  let press, dropTarget, swallowClick = false;
  function clearPress() {
    if (!press) return;
    clearTimeout(press.timer);
    press.element.removeAttribute('data-visual-dragging');
    dropTarget?.removeAttribute('data-visual-drop');
    dropTarget = null;
    press = null;
  }
  function dropAt(event) {
    const target = targetOf(document.elementFromPoint(event.clientX, event.clientY));
    return editable(target) && target.matches('button, a') && target !== press.element &&
      target.parentElement === press.element.parentElement ? target : null;
  }
  document.addEventListener('pointerdown', event => {
    if (!event.isPrimary) return;
    clearPress();
    swallowClick = false;
    const element = pointTarget(event);
    if (!picking || event.button !== 0 || !editable(element)) return;
    if (element.matches(':disabled')) select(element);
    if (!element.matches('button, a')) return;
    press = {element, id:event.pointerId, x:event.clientX, y:event.clientY, active:false};
    press.timer = setTimeout(() => {
      press.active = true;
      element.setAttribute('data-visual-dragging', '');
    }, 420);
  }, true);
  document.addEventListener('pointermove', event => {
    if (!press || event.pointerId !== press.id) return;
    if (!press.active) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) clearPress();
      return;
    }
    dropTarget?.removeAttribute('data-visual-drop');
    dropTarget = dropAt(event);
    dropTarget?.setAttribute('data-visual-drop', '');
  }, true);
  document.addEventListener('pointerup', event => {
    if (!press || event.pointerId !== press.id) return;
    if (press.active && picking && press.element.isConnected) {
      const other = dropAt(event);
      select(press.element);
      if (other) swap(other);
      swallowClick = true;
    }
    clearPress();
  }, true);
  document.addEventListener('pointercancel', clearPress, true);
  window.addEventListener('blur', clearPress);
  for (const name of ['contextmenu','dragstart']) document.addEventListener(name, event => {
    if (picking && editable(pointTarget(event)) && pointTarget(event).matches('button, a')) event.preventDefault();
  }, true);
  document.addEventListener('click', event => {
    if (swallowClick && event.detail) {
      swallowClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    const element = pointTarget(event);
    if (!picking || !editable(element)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    select(element);
  }, true);

  control('parent').addEventListener('click', () => select(chosen.parentElement));
  childSelect.addEventListener('change', () => select(resolve(childSelect.value)));
  swapSelect.addEventListener('change', () => swap(resolve(swapSelect.value)));
  for (const button of editor.querySelectorAll('[data-visual-move]')) button.addEventListener('click', () => {
    const peers = siblings();
    swap(peers[peers.indexOf(chosen) + Number(button.dataset.visualMove)]);
  });
  textPart.addEventListener('change', syncText);
  textInput.addEventListener('input', () => change(() => {
    const text = entry().text;
    if (textInput.value.trim()) text[textPart.value] = textInput.value;
    else delete text[textPart.value];
  }));
  for (const {input,slider,property,type,max} of inputs) {
    function updateStyle(value, checkpoint = true) {
      if (!chosen?.isConnected) return;
      change(() => {
        const style = entry().style;
        if (value === undefined) delete style[property];
        else style[property] = value;
      }, false, checkpoint);
      const rect = chosen.getBoundingClientRect();
      control('selected').textContent = describe(chosen) + ' · ' + Math.round(rect.width) + ' × ' + Math.round(rect.height);
    }
    input.addEventListener('input', () => {
      if (!input.validity.valid) return;
      const value = cleanStyle(input.type === 'number' ? input.valueAsNumber : input.value, type, max);
      updateStyle(value);
      if (slider) {
        if (value === undefined) refreshInspector();
        else slider.value = value;
      }
    });
    if (!slider) continue;
    let sliding = false;
    slider.addEventListener('input', () => {
      input.value = slider.value;
      updateStyle(slider.valueAsNumber, !sliding);
      sliding = true;
    });
    for (const name of ['change','blur','pointercancel']) slider.addEventListener(name, () => { sliding = false; });
  }

  control('reset').addEventListener('click', () => change(() => { delete draft.edits[keyOf(chosen)]; }, true));
  control('reset-order').addEventListener('click', () => change(() => { delete draft.orders[keyOf(chosen.parentElement)]; }, true));
  function travel(source, destination) {
    if (!source.length) return;
    destination.push(draft);
    draft = source.pop();
    render();
    refreshInspector();
    status.textContent = '有尚未儲存的變更。';
  }
  control('undo').addEventListener('click', () => travel(undo, redo));
  control('redo').addEventListener('click', () => travel(redo, undo));
  control('save').addEventListener('click', () => {
    try {
      localStorage.setItem(draftKey, JSON.stringify(draft));
      status.textContent = '草稿已儲存於此瀏覽器。';
    } catch {
      status.textContent = '瀏覽器無法儲存，可下載草稿。';
    }
  });
  control('export').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(draft, null, 2)], {type:'application/json'}));
    const download = document.createElement('a');
    download.href = url;
    download.download = 'voteproof-visual-draft.json';
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  window.addEventListener('hashchange', () => {
    chosen?.removeAttribute('data-visual-chosen');
    chosen = null;
    render();
    refreshInspector();
  });
  new MutationObserver(records => {
    if (frame || records.every(record => editor.contains(record.target))) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      dockToPage();
      render();
      if (!chosen?.isConnected) inspector.hidden = true;
    });
  }).observe(document.body, { childList:true, subtree:true, attributes:true, attributeFilter:['hidden','open'] });
  render();
}
