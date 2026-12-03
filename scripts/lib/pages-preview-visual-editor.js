import {fields, cleanStyle, cssValue, emptyDesign, differences, applyChanges} from './pages-preview-design.js';
import {sharedDesign, sequence, releaseSource} from './preview-shared-design.js';
const draftKey = 'voteproof-preview-visual-v2';
const legacyKey = 'voteproof-preview-review-draft-v1';
const excluded = 'script, style, template, option, [hidden], [aria-hidden="true"], #ui-preview-banner, #preview-visual-editor';
const buttonOrder = ['loaded', 'first20', 'range'];
const reviewKey = key => '#admin-panel [data-review-control="' + key + '"]';
function readDraft() {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey));
    if (saved?.edits && saved?.orders) {
      const changes = differences(saved.base ?? emptyDesign(), saved);
      return applyChanges(sharedDesign, {version:1, changes}, {local:true});
    }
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
    return applyChanges(sharedDesign, {version:1, changes:differences(emptyDesign(), JSON.parse(JSON.stringify({edits, orders})))}, {local:true});
  } catch {
    return structuredClone(sharedDesign);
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
  const tabList = inspector.querySelector('[role="tablist"]');
  const tabs = [...tabList.querySelectorAll('[role="tab"]')];
  function activateTab(active) {
    for (const tab of tabs) {
      const selected = tab === active;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      inspector.querySelector('#' + tab.getAttribute('aria-controls')).hidden = !selected;
    }
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => activateTab(tab));
    tab.addEventListener('keydown', event => {
      const next = {ArrowLeft:(index + tabs.length - 1) % tabs.length,
        ArrowRight:(index + 1) % tabs.length, Home:0, End:tabs.length - 1}[event.key];
      if (next === undefined) return;
      event.preventDefault();
      tabs[next].focus();
      activateTab(tabs[next]);
    });
  }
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
      if (key !== press?.parentKey) applyOrder(order.current);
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
    closeReview();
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

  function swap(element, originalOrder) {
    if (!element || element === chosen || element.parentElement !== chosen.parentElement) return;
    const peers = originalOrder ? [...originalOrder] : siblings().map(keyOf);
    const key = keyOf(chosen.parentElement);
    const from = peers.indexOf(keyOf(chosen)), to = peers.indexOf(keyOf(element));
    const initial = draft.orders[key]?.initial ?? [...peers];
    [peers[from], peers[to]] = [peers[to], peers[from]];
    change(() => { draft.orders[key] = {initial, current:peers}; }, true);
  }

  function setPicking(enabled) {
    if (!enabled) clearPress();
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
    if (!show) closeReview();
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
  const savedReview = document.createElement('button');
  savedReview.type = 'button';
  savedReview.className = 'btn btn-white preview-visual-launch';
  savedReview.textContent = '我的草稿';
  savedReview.hidden = !differences(sharedDesign, draft).length;
  launch.after(savedReview);
  savedReview.addEventListener('click', () => {
    if (!editing) setOpen(true);
    showInspector(true);
    openReview();
  });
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
  const placementAnimations = new WeakMap();
  function previewSwap(target) {
    if (target === dropTarget) return;
    const {element, peers, order} = press;
    const previous = peers.map(peer => peer.getBoundingClientRect());
    for (const peer of peers) placementAnimations.get(peer)?.cancel();
    dropTarget?.removeAttribute('data-visual-drop');
    dropTarget = target;
    const next = [...order];
    if (target) {
      const from = peers.indexOf(element), to = peers.indexOf(target);
      [next[from], next[to]] = [next[to], next[from]];
      target.setAttribute('data-visual-drop', '');
    }
    applyOrder(next);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const positions = peers.map(peer => peer.getBoundingClientRect());
    peers.forEach((peer, index) => {
      const x = previous[index].left - positions[index].left;
      const y = previous[index].top - positions[index].top;
      if (x || y) placementAnimations.set(peer, peer.animate(
        [{translate:x + 'px ' + y + 'px'}, {translate:'0px 0px'}],
        {duration:200, easing:'ease-out'}
      ));
    });
  }
  function clearPress() {
    if (!press) return;
    clearTimeout(press.timer);
    if (dropTarget) previewSwap(null);
    press.element.removeAttribute('data-visual-dragging');
    press = null;
  }
  function dropAt(event) {
    const {parent, element, slots} = press;
    if (!element.isConnected || !parent.contains(document.elementFromPoint(event.clientX, event.clientY))) return null;
    const rect = parent.getBoundingClientRect();
    const x = event.clientX - rect.left + parent.scrollLeft, y = event.clientY - rect.top + parent.scrollTop;
    // Hit-test the original slots so buttons moving under a stationary finger cannot swap back.
    return slots.find(slot => x >= slot.left && x < slot.right && y >= slot.top && y < slot.bottom &&
      slot.peer.parentElement === parent)?.peer ?? null;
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
      if (!element.isConnected || !picking) return clearPress();
      const parent = element.parentElement, rect = parent.getBoundingClientRect();
      const peers = [...parent.children].filter(editable);
      press.parent = parent;
      press.peers = peers;
      press.order = peers.map(keyOf);
      press.parentKey = keyOf(parent);
      press.slots = peers.filter(peer => peer !== element && peer.matches('button, a')).map(peer => {
        const box = peer.getBoundingClientRect();
        return {peer, left:box.left - rect.left + parent.scrollLeft, right:box.right - rect.left + parent.scrollLeft,
          top:box.top - rect.top + parent.scrollTop, bottom:box.bottom - rect.top + parent.scrollTop};
      });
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
    previewSwap(dropAt(event));
  }, true);
  document.addEventListener('pointerup', event => {
    if (!press || event.pointerId !== press.id) return;
    if (press.active && picking && press.element.isConnected) {
      const other = dropAt(event);
      previewSwap(other);
      const {element, order} = press;
      // Commit the already-visible swap as a single undo step.
      dropTarget?.removeAttribute('data-visual-drop');
      dropTarget = null;
      clearPress();
      select(element);
      if (other) swap(other, order);
      swallowClick = true;
    }
    clearPress();
  }, true);
  document.addEventListener('pointercancel', event => {
    if (press?.id === event.pointerId) clearPress();
  }, true);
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
    if (!control('review').hidden) reviewChanges();
    refreshInspector();
    status.textContent = '有尚未儲存的變更。';
  }
  control('undo').addEventListener('click', () => travel(undo, redo));
  control('redo').addEventListener('click', () => travel(redo, undo));
  function closeReview() {
    editor.classList.remove('is-reviewing');
    control('review').hidden = true;
  }
  function componentLabel(key) {
    const element = resolve(key);
    if (!element) return key;
    const name = element.getAttribute('aria-label') || element.textContent.trim().replace(/\s+/g, ' ');
    return name.slice(0, 48) || element.id || element.localName;
  }
  function reviewChanges() {
    const changes = differences(sharedDesign, draft);
    const list = control('changes');
    list.replaceChildren();
    for (const {group, key, before, after} of changes) {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = componentLabel(key);
      item.append(title);
      function detail(message) {
        const line = document.createElement('span');
        line.textContent = message;
        item.append(line);
      }
      if (group === 'orders') {
        const order = after?.current ?? before.initial;
        detail('排列順序　' + order.map(componentLabel).join(' → '));
      } else {
        const textKeys = new Set([...Object.keys(before?.text ?? {}), ...Object.keys(after?.text ?? {})]);
        for (const part of textKeys) {
          if (before?.text?.[part] === after?.text?.[part]) continue;
          const element = resolve(key);
          const original = element && baseText.get(textNodes(element)[part])?.trim();
          detail('文字　' + (before?.text?.[part] ?? original ?? '網站原文') + ' → ' + (after?.text?.[part] ?? original ?? '網站原文'));
        }
        for (const [,name,caption,type] of fields) {
          if (before?.style?.[name] === after?.style?.[name]) continue;
          function display(value) {
            if (value === undefined) return '網站預設';
            if (typeof type === 'object') return type[value];
            if (name === 'opacity') return value + '%';
            return cssValue(name, value, type);
          }
          detail(caption + '　' + display(before?.style?.[name]) + ' → ' + display(after?.style?.[name]));
        }
      }
      list.append(item);
    }
    const count = new Set(changes.map(change => change.key)).size;
    control('count').textContent = count ? '與共享預覽相比，修改了 ' + count + ' 個元件。' : '你看到的設計已和共享預覽一致。';
    control('handoff').hidden = !count;
    control('release-style').hidden = !changes.some(change =>
      change.group === 'edits' && Object.keys({...change.before?.style,...change.after?.style}).length);
    control('release-status').textContent = '';
  }
  function openReview() {
    reviewChanges();
    control('review').hidden = false;
    editor.classList.add('is-reviewing');
    editor.scrollTop = 0;
    editor.querySelector('#visual-review-title').focus();
  }
  control('review-open').addEventListener('click', openReview);
  control('resume').addEventListener('click', () => {
    closeReview();
    control('review-open').focus();
  });
  control('save').addEventListener('click', () => {
    try {
      localStorage.setItem(draftKey, JSON.stringify({...draft, base:sharedDesign}));
      savedReview.hidden = !differences(sharedDesign, draft).length;
      status.textContent = '已儲存在此瀏覽器。';
    } catch {
      status.textContent = '瀏覽器儲存空間無法使用，請下載變更檔。';
    }
    openReview();
  });
  function downloadFile(filename, blob) {
    const url = URL.createObjectURL(blob);
    const download = document.createElement('a');
    download.href = url;
    download.download = filename;
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function downloadJSON(filename, value) {
    downloadFile(filename,new Blob([JSON.stringify(value, null, 2) + '\n'], {type:'application/json'}));
  }
  control('export').addEventListener('click', () => downloadJSON('voteproof-visual-draft.json', draft));
  control('package').addEventListener('click', () => {
    const changes = differences(sharedDesign, draft);
    if (!changes.length) return;
    const filename = 'ui-' + String(sequence + 1).padStart(8, '0') + '-' + crypto.randomUUID() + '.json';
    downloadJSON(filename, {version:1, changes});
    status.textContent = '已準備變更檔，下一步請在 GitHub 上傳。';
  });

  const productionSource = 'https://github.com/i-dle-melon/VoteProof/blob/codex/p1-0028-independent-release-20261027/public/';
  control('release-index').href = productionSource + 'index.html';
  control('release-stylesheet').href = productionSource + 'css/app.css';
  control('release-download').addEventListener('click', async () => {
    const button = control('release-download');
    const feedback = control('release-status');
    button.disabled = true;
    try {
      const {buildReleaseFiles,releaseZip,normalize,sourceMarker} = await import('./preview-release.js');
      const changes = differences(sharedDesign, draft);
      const sourceOf = element => element?.getAttribute(sourceMarker) ?? undefined;
      const items = changes.map(({group,key,before,after}) => {
        const element = resolve(key);
        const item = {group,source:sourceOf(element),label:componentLabel(key)};
        if (group === 'orders') {
          const order = after ?? before;
          item.initial = order.initial.map(key => sourceOf(resolve(key)));
          item.current = (after?.current ?? order.initial).map(key => sourceOf(resolve(key)));
        } else {
          const parts = element ? textNodes(element) : [];
          item.text = Object.keys({...before?.text,...after?.text}).filter(index => before?.text?.[index] !== after?.text?.[index])
            .map(index => ({index,before:before?.text?.[index],after:after?.text?.[index],
              original:baseText.get(parts[index]) ?? parts[index]?.data}));
          item.styles = Object.keys({...before?.style,...after?.style}).filter(property => before?.style?.[property] !== after?.style?.[property])
            .map(property => ({property,before:before?.style?.[property],after:after?.style?.[property]}));
        }
        return item;
      });
      async function readSource(name, filename) {
        const file = control('release-' + name).files[0];
        if (!file || file.name !== filename) throw Error('請從上方 GitHub 連結下載並選取 ' + filename + '。');
        const content = await file.text();
        const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(normalize(content)));
        const hex = Array.from(new Uint8Array(hash),byte => byte.toString(16).padStart(2,'0')).join('');
        if (hex !== releaseSource[name]) throw Error(filename + ' 與這次預覽版本不同。請先把正式分支的新檔案同步至預覽分支 codex/storage-cold-v1 並發布 UI 預覽，再回來開啟草稿。');
        return content;
      }
      const html = await readSource('html','index.html');
      const css = items.some(item => item.source && item.styles?.length) ? await readSource('css','app.css') : '';
      const result = buildReleaseFiles(html,css,items,CSS.escape);
      downloadFile('VoteProof-release.zip',new Blob([releaseZip(result,releaseSource.revision)],{type:'application/zip'}));
      const paths = Object.keys(result.files);
      feedback.textContent = (paths.length ? '替換檔案 ' + paths.join('、') + '。' : '本次只有發布說明與對照表。') +
        (result.skipped.length ? '另有 ' + result.skipped.length + ' 項需修改原始程式，請看 ZIP 內說明。' : '');
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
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
