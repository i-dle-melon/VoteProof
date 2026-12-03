import { parse } from 'parse5';
import { strToU8, zipSync } from 'fflate';
import { cssValue, cleanStyle, fields } from './pages-preview-design.js';

export const releaseBranch = 'codex/p1-0028-independent-release-20261027';
export const repository = 'https://github.com/i-dle-melon/VoteProof';
export const htmlPath = 'public/index.html';
export const cssPath = 'public/css/app.css';
export const sourceMarker = 'data-vp-release-source';
const styleMarker = 'data-vp-release-style';
export const normalize = source => source.replaceAll('\r\n', '\n');

function sourceElements(html) {
  const elements = new Map();
  function visit(node, inBody) {
    if (node.tagName === 'body') inBody = true;
    const location = node.sourceCodeLocation;
    if (inBody && location?.startTag && node.tagName !== 'body' &&
        node.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
        !['template','script','style','noscript'].includes(node.tagName)) {
      elements.set(String(location.startOffset), node);
    }
    for (const child of node.childNodes ?? []) visit(child, inBody);
  }
  visit(parse(html, {sourceCodeLocationInfo:true}), false);
  return elements;
}

function patch(source, edits, offset = 0) {
  let end = offset + source.length;
  const pieces = [];
  for (const edit of [...edits].sort((a,b) => b.start - a.start)) {
    if (edit.start < offset || edit.end > end) throw Error('變更範圍重疊，請分開匯出。');
    pieces.unshift(edit.value, source.slice(edit.end - offset, end - offset));
    end = edit.start;
  }
  return source.slice(0, end - offset) + pieces.join('');
}

function attributePatch(html, node, name, value) {
  const end = node.sourceCodeLocation.startTag.endOffset;
  const at = html[end - 2] === '/' ? end - 2 : end - 1;
  return {start:at,end:at,value:' ' + name + '="' + value + '"'};
}

export function markReleaseSource(html) {
  return patch(html, [...sourceElements(html)].map(([key,node]) =>
    attributePatch(html,node,sourceMarker,key)));
}

const attr = (node, name) => node.attrs.find(attribute => attribute.name === name)?.value;
const plainText = node => node.childNodes.filter(child => child.nodeName === '#text' && child.value.trim());
const escapeText = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const range = node => ({start:node.sourceCodeLocation.startOffset,end:node.sourceCodeLocation.endOffset});

export function buildReleaseFiles(originalHtml, originalCss, items, escapeSelector) {
  const html = normalize(originalHtml);
  let css = normalize(originalCss);
  const elements = sourceElements(html);
  const anchors = new Set([...elements.values()].map(node => attr(node, styleMarker)).filter(Boolean));
  const patches = new Map(), orders = new Map(), skipped = [], report = [];
  function addPatch(node, edit) {
    if (!patches.has(node)) patches.set(node, []);
    patches.get(node).push(edit);
  }
  for (const item of items) {
    const node = elements.get(item.source);
    if (!node) {
      skipped.push(item.label + ' — 需修改產生此元件的原始程式。');
      continue;
    }
    if (item.group === 'orders') {
      const original = item.initial.map(key => elements.get(key));
      const current = item.current.map(key => elements.get(key));
      if ([...original,...current].some(child => child?.parentNode !== node)) {
        skipped.push(item.label + ' — 排列包含動態元件，需調整原始程式。');
        continue;
      }
      const ordered = original.sort((a,b) => range(a).start - range(b).start);
      if (ordered.some((child,index) => child !== current[index])) {
        orders.set(node, {ordered,current});
        report.push([htmlPath,item.label,'調整排列順序']);
      }
      continue;
    }
    const textParts = plainText(node);
    for (const {index,before,after,original} of item.text) {
      const child = textParts[index];
      if (!child || child.value.trim() !== original?.trim()) {
        skipped.push(item.label + ' — 這段文字由程式或資料填入。');
        continue;
      }
      if (after === undefined || after === child.value.trim()) continue;
      const indent = child.value.match(/^\s*/)[0], tail = child.value.match(/\s*$/)[0];
      addPatch(node,{...range(child),value:indent + escapeText(after) + tail});
      report.push([htmlPath,item.label,'文字「' + (before ?? child.value.trim()) + '」→「' + after + '」']);
    }
    if (!item.styles.length) continue;
    const id = attr(node, 'id');
    let anchor = attr(node, styleMarker);
    if (!id && !anchor && !item.styles.some(style => style.after !== undefined)) continue;
    if (!id && !anchor) {
      anchor = 'vp-' + item.source;
      while (anchors.has(anchor)) anchor += '-x';
      anchors.add(anchor);
      addPatch(node,attributePatch(html,node,styleMarker,anchor));
      report.push([htmlPath,item.label,'新增樣式定位']);
    }
    const selector = id ? '#' + escapeSelector(id) : '[' + styleMarker + '="' + escapeSelector(anchor) + '"]';
    css = updateCss(css, selector, item, report);
  }
  // Apply nested edits before moving the children that contain them.
  function render(node) {
    const position = range(node);
    const edits = [...(patches.get(node) ?? [])];
    const order = orders.get(node);
    const slots = new Map(order?.ordered.map((child,index) => [child,order.current[index]]));
    for (const child of node.childNodes ?? []) {
      if (!child.tagName || !child.sourceCodeLocation) continue;
      const original = range(child);
      const value = render(slots.get(child) ?? child);
      if (value !== html.slice(original.start,original.end)) edits.push({...original,value});
    }
    return patch(html.slice(position.start,position.end),edits,position.start);
  }
  const changedNodes = new Set([...patches.keys(),...orders.keys()]);
  const topLevel = [...changedNodes].filter(node => {
    for (let parent = node.parentNode; parent; parent = parent.parentNode) {
      if (changedNodes.has(parent)) return false;
    }
    return true;
  });
  const updatedHtml = patch(html,topLevel.map(node => ({...range(node),value:render(node)})));
  const files = {};
  if (updatedHtml !== html) files[htmlPath] = originalHtml.includes('\r\n') ? updatedHtml.replaceAll('\n','\r\n') : updatedHtml;
  if (css !== normalize(originalCss)) files[cssPath] = originalCss.includes('\r\n') ? css.replaceAll('\n','\r\n') : css;
  return {files,report,skipped};
}

function updateCss(css, selector, item, report) {
  const marker = encodeURIComponent(selector).replaceAll('*','%2A');
  const opening = '/* VoteProof visual ' + marker + ' */';
  const closing = '/* End VoteProof visual ' + marker + ' */';
  const from = css.indexOf(opening), to = from === -1 ? -1 : css.indexOf(closing, from + opening.length);
  if (from !== -1 && to === -1) throw Error('CSS 變更區塊不完整。');
  const previous = from === -1 ? '' : css.slice(from + opening.length,to);
  const declarations = new Map([...previous.matchAll(/^\s+([a-z-]+): ([^;\n]+);$/gm)].map(match => [match[1],match[2]]));
  for (const {property,before,after} of item.styles) {
    const field = fields.find(([,name]) => name === property);
    const name = property.replace(/[A-Z]/g, char => '-' + char.toLowerCase());
    const original = declarations.get(name);
    if (after === undefined) declarations.delete(name);
    else {
      const value = cleanStyle(after,field[3],field[4]);
      if (value === undefined) throw Error('樣式值不符合發布格式。');
      declarations.set(name,cssValue(property,value,field[3]));
    }
    if (original !== declarations.get(name)) {
      report.push([cssPath,item.label,field[2] + '　' + (original ?? (before === undefined ? '網站樣式' : String(before))) + ' → ' + (declarations.get(name) ?? '網站樣式')]);
    }
  }
  const section = declarations.size ? opening + '\n' + selector + ' {\n' +
    [...declarations].map(([name,value]) => '  ' + name + ': ' + value + ';').join('\n') +
    '\n}\n' + closing : '';
  if (from !== -1) return css.slice(0,from) + section + css.slice(to + closing.length);
  return section ? css + (css.endsWith('\n') ? '\n' : '\n\n') + section + '\n' : css;
}

export function releaseZip({files, report, skipped}, revision) {
  const paths = Object.keys(files);
  const tableCell = value => value.replaceAll('|','｜').replace(/\r?\n/g, ' ');
  const table = report.filter(([path]) => paths.includes(path)).map(row => '| ' + row.map(tableCell).join(' | ') + ' |');
  const guide = [
    '# VoteProof 正式發布對照表與替換步驟', '',
    '預覽原始版本 ' + revision, '',
    '| GitHub 路徑 | 元件 | 這次修改 |',
    '| --- | --- | --- |',
    ...(table.length ? table : ['| 無 |  | 本次沒有可替換的檔案 |']), '',
    '## GitHub 替換步驟', '',
    '1. 從正式發布分支 ' + releaseBranch + ' 開一條新的分支。',
    '2. 將 replacement 內的檔案上傳至新分支相同資料夾，保留檔名。',
    ...paths.map(path => '   - replacement/' + path + ' → ' + path),
    '3. 開 Pull Request，base 選正式發布分支。查看 Files changed，確認只有本表的修改。如果期間正式分支改了相同檔案，請先更新預覽，再重新匯出。',
    '4. 合併並等正式分支 CI 通過。從 Commits 複製合併後完整 40 字元 SHA。',
    '5. 在 ' + repository + '/actions/workflows/production-deploy.yml 按 Run workflow，選正式發布分支並填入 approved_sha。驗證通過後核准 production。',
    '6. 下次要繼續用視覺編輯時，先將這次正式更新的檔案同步到 codex/storage-cold-v1，再從該分支發布 VoteProof UI Preview。',
    '', '## 需另外修改的項目', '',
    ...(skipped.length ? skipped.map(item => '- ' + item.replace(/\r?\n/g,' ')) : ['無。']), ''
  ].join('\n');
  const archive = {'RELEASE-GUIDE.md':strToU8(guide)};
  for (const [path,content] of Object.entries(files)) archive['replacement/' + path] = strToU8(content);
  return zipSync(archive);
}
