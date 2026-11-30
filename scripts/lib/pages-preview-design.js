export const fields = [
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
export const cleanStyle = (value, type, max) => {
  if (type === 'color') return /^#[\da-f]{6}$/i.test(value) ? value : undefined;
  if (typeof type === 'number') return Number.isInteger(value) && value >= type && value <= max ? value : undefined;
  return Object.hasOwn(type, value) ? String(value) : undefined;
};
export const cssValue = (property, value, type) => {
  if (value === undefined) return '';
  if (property === 'opacity') return String(value / 100);
  if (property === 'gridTemplateColumns') return 'repeat(' + value + ',minmax(0,1fr))';
  return typeof type === 'number' ? value + 'px' : value;
};

export const emptyDesign = () => ({ edits:{}, orders:{} });

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

function meaningful(group, value) {
  if (!value) return null;
  if (group === 'orders') return equal(value.initial, value.current) ? null : value;
  return Object.keys(value.style).length || Object.keys(value.text).length ? value : null;
}

export function differences(base, draft) {
  const changes = [];
  for (const group of ['edits', 'orders']) {
    for (const key of new Set([...Object.keys(base[group]), ...Object.keys(draft[group])])) {
      const before = meaningful(group, base[group][key]), after = meaningful(group, draft[group][key]);
      if (!equal(before, after)) changes.push({group, key, before, after});
    }
  }
  return changes;
}

const selector = key => typeof key === 'string' && /^(#|body > )/.test(key) &&
  key.length <= 4096 && !/[{},\n\r]/.test(key);

function validEntry(group, value) {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (group === 'orders') {
    const {initial, current} = value;
    return Array.isArray(initial) && Array.isArray(current) && initial.length === current.length &&
      initial.length >= 2 && initial.every(selector) && new Set(initial).size === initial.length &&
      new Set(current).size === current.length && current.every(key => initial.includes(key));
  }
  const record = obj => obj && typeof obj === 'object' && !Array.isArray(obj);
  return record(value.style) && record(value.text) &&
    Object.entries(value.style).every(([name,v]) => {
      const field = fields.find(item => item[1] === name);
      return field && cleanStyle(v, field[3], field[4]) !== undefined;
    }) && Object.entries(value.text).every(([i,v]) => /^\d+$/.test(i) &&
      typeof v === 'string' && v.trim().length > 0 && v.length <= 400);
}

// Replay reviewed files in order. Refuse to overwrite another edit to the same component.
export function applyChanges(base, packet, {local = false} = {}) {
  if (packet.version !== 1 || !Array.isArray(packet.changes)) throw Error('無法辨識 UI 變更檔');
  const result = structuredClone(base);
  for (const {group,key,before,after} of packet.changes) {
    if (!['edits','orders'].includes(group) || !selector(key) ||
        !validEntry(group, before) || !validEntry(group, after)) throw Error('UI 變更格式不符');
    const current = meaningful(group,result[group][key]);
    if (!local && !equal(current,before) && !equal(current,after)) throw Error('元件已經有其他變更，請重新核對 ' + key);
    if (after === null) delete result[group][key];
    else result[group][key] = structuredClone(after);
  }
  return result;
}
