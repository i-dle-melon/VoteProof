const titles = {api:'網站連線',upload:'圖片投稿',storage:'R2 容量',backup:'Google Drive 備份'};
const states = {normal:'正常',open:'開放投稿',connected:'已連線',stale:'待更新',abnormal:'需處理',unknown:'待確認',paused:'已關閉',pending:'處理中'};
const eventTypes = {backup:'備份異常',capacity:'容量事件',cleanup:'清理異常',operation:'R2 未決操作'};
const eventStates = {pending:'待處理',manual:'待人工核對',resolved:'已處理'};
const eventCodes = {
  NETWORK:'連線中斷',RATE_LIMIT:'暫時達到請求上限',GOOGLE_UNAVAILABLE:'Google 暫時無法使用',
  OAUTH_REVOKED:'Google 授權已失效',OAUTH_CONFIG:'Google 授權設定有誤',
  DRIVE_ACCESS_DENIED:'無法存取 Drive',DRIVE_FULL:'Drive 容量不足',ROOT_INACCESSIBLE:'無法存取備份資料夾',
  SOURCE_MISSING:'找不到原圖',SOURCE_CHANGED:'原圖版本已變更',VERIFY_FAILED:'備份核對未通過',
  UPLOAD_INCOMPLETE:'備份上傳未完成',INVALID_SOURCE:'原圖資料不符',CONFIG_MISSING:'缺少備份設定',
  INTERNAL:'備份服務發生錯誤',BACKUP_FAILED:'備份未完成',cleanup_failed:'圖片清理未完成',
  recovered:'容量已恢復','90':'接近容量上限','95':'容量保護已啟動',
  alert_ambiguous:'告警寄送結果待確認',alert_rejected:'告警未送出',alert_recipient_unavailable:'告警收件人無法使用',
  R2_WRITE_UNCONFIRMED:'R2 寫入或刪除待人工對帳',
};
const number = v => Number.isSafeInteger(v)&&v>=0;
const when = v => number(v)&&v>0 ? new Date(v*1000).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false}) : '未取得';
const size = v => !number(v) ? '未取得' : v>=1e9 ? (v/1e9).toFixed(2)+' GB' : (v/1e6).toFixed(2)+' MB';
const count = v => number(v?.count) ? String(v.count) : number(v?.observed_count) ? '抽查 '+v.observed_count+' 筆' : '待確認';
const el = (tag,text='',cls='') => {
  const node=document.createElement(tag);
  node.textContent=text;
  if(cls)node.className=cls;
  return node;
};
const button = (text,action) => {
  const node=el('button',text,'btn btn-white');
  node.type='button';
  node.addEventListener('click',action);
  return node;
};
const note = () => { const node=el('p','','health-note');node.setAttribute('role','status');return node; };
const values = (pairs) => {
  const list=el('dl','','health-facts');
  for(const [label,value] of pairs)list.append(el('dt',label),el('dd',value));
  return list;
};
function errorMessage(error) {
  if(error?.code==='VERSION_MISMATCH'||error?.code==='NOT_FOUND'||error?.status===404)
    return '監控 API 版本不相容或尚未發布，請重新整理或稍後再試。';
  if(error?.code==='INVALID_HEALTH_QUERY')return '篩選條件或分頁已失效，請確認日期後按「篩選」。';
  return '暫時無法取得資料，請稍後再試。';
}

export async function renderHealthMonitor({container,request,signal}) {
  const heading=el('div','','health-heading');
  const refresh=button('立即更新',()=>void reload());
  const summaryNote=note(),cards=el('section','','health-cards'),storageBox=el('section','','health-panel');
  heading.append(el('h2','系統健康監控'),refresh);
  container.append(heading,summaryNote,cards,storageBox);
  storageBox.hidden=true;
  cards.setAttribute('aria-label','服務狀態');

  const detailSection=el('details','','health-disclosure'),detailNote=note(),technical=el('div');
  const detailRetry=button('重新讀取技術資訊',()=>void readDetail());
  detailSection.append(el('summary','技術資訊（按需載入）'),detailNote,technical,detailRetry);
  detailRetry.hidden=true;

  const historySection=el('details','','health-disclosure'),historyNote=note(),coverage=el('p','','tiny');
  const filters=el('form','','admin-filter health-filters'),events=el('ol','','health-events');
  const type=el('select'),status=el('select'),from=el('input'),to=el('input');
  from.type=to.type='date';
  for(const [value,label] of [['all','全部'],...Object.entries(eventTypes)])type.add(new Option(label,value));
  for(const [value,label] of [['all','全部'],...Object.entries(eventStates)])status.add(new Option(label,value));
  for(const [control,label] of [[type,'異常類型'],[status,'處理狀態'],[from,'開始日期（台灣時間）'],[to,'結束日期（台灣時間）']]) {
    const field=el('label',label);
    control.setAttribute('aria-label',label);
    field.append(control);
    filters.append(field);
  }
  const search=el('button','篩選','btn btn-primary');
  search.type='submit';
  filters.append(search);
  const more=button('載入更多',()=>void readHistory(false));
  more.hidden=true;
  historySection.append(el('summary','詳細歷史（按需載入）'),filters,historyNote,coverage,events,more);
  container.append(detailSection,historySection);

  let disposed=false,overview=null,detailLoaded=false,historyLoaded=false,cursor=null,applied=null;
  const requests=new Map();
  const live=()=>!disposed&&!signal?.aborted&&!document.hidden&&container.isConnected;
  function renderCards(checks) {
    cards.replaceChildren();
    for(const [key,title] of Object.entries(titles)) {
      const value=checks?.[key];
      const state=Object.hasOwn(states,value?.state)?value.state:'unknown';
      const card=el('article','','health-card'),badge=el('strong',states[state],'health-badge');
      badge.dataset.healthState=state;
      card.append(el('h3',title),badge,el('p',value?.message??'尚未取得資料。','tiny'));
      if(key==='upload'&&number(value?.last_success_at)&&value.last_success_at>0)
        card.append(el('p','最近成功投稿（台灣） '+when(value.last_success_at),'tiny'));
      if(key==='backup'&&number(value?.quota_observed_at)&&value.quota_observed_at>0)
        card.append(el('p','Drive 容量快照（台灣） '+when(value.quota_observed_at),'tiny'));
      cards.append(card);
    }
  }
  function renderStorage(storage) {
    storageBox.replaceChildren();
    if(!storage){storageBox.hidden=true;return;}
    storageBox.hidden=false;
    const safety=storage.safety_snapshot;
    const latest=safety?.stale===false||storage.snapshot_stale?safety:null;
    const current=latest?.bytes ?? (!storage.snapshot_stale ? storage.used_bytes : null);
    const heading=el('div','','health-heading');
    heading.append(el('h3','R2 使用量'),el('strong',size(current),'health-value'));
    storageBox.append(heading);
    if(number(current)&&number(storage.budget_bytes)&&storage.budget_bytes>0) {
      const meter=el('meter','','health-meter');
      meter.min=0;
      meter.max=storage.budget_bytes;
      meter.value=Math.min(current,meter.max);
      meter.setAttribute('aria-label','已使用的 R2 管理預算');
      storageBox.append(meter);
    }
    const snapshotTime=when(latest?.observed_at??storage.observed_at);
    storageBox.append(values([
      ['資料來源',latest?(latest.stale?'最近安全盤點（待更新）':'最新安全盤點'):storage.snapshot_stale?'等待有效盤點':'最近容量盤點'],
      ['盤點時間',snapshotTime],
      ['管理預算',size(storage.budget_bytes)],
      ['手動清理開關',storage.manual_cleanup_enabled===true?'已啟用':storage.manual_cleanup_enabled===false?'未啟用':'待確認'],
    ]));
  }
  async function read(key,path,area,controls,onSuccess,onFailure) {
    if(!live()||requests.has(key))return;
    const controller=new AbortController();
    requests.set(key,controller);
    area.setAttribute('aria-busy','true');
    for(const control of controls)control.disabled=true;
    try {
      const data=await request(path,{signal:controller.signal});
      if(!live()||controller.signal.aborted)return;
      if(data?.schema_compatibility!=='p1_legacy_0028_v1')throw {code:'VERSION_MISMATCH'};
      onSuccess(data);
    } catch(error) {
      if(live()&&!controller.signal.aborted)onFailure(errorMessage(error));
    } finally {
      requests.delete(key);
      if(!disposed){
        area.setAttribute('aria-busy','false');
        for(const control of controls)control.disabled=false;
        if(controller.signal.aborted&&!signal?.aborted)onFailure('更新中斷，請重新讀取。');
      }
    }
  }
  async function readSummary() {
    summaryNote.textContent=overview?'更新中，上方顯示最近一次成功結果。':'正在載入監控資料…';
    await read('overview','health-monitor/summary?view=overview',cards,[refresh],data=>{
      if(data.view!=='overview'||!data.checks)throw {code:'VERSION_MISMATCH'};
      overview=data;
      renderCards(data.checks);
      renderStorage(data.storage);
      summaryNote.textContent=data.checked_at===null?'UI PREVIEW：沒有正式監控資料。':'更新時間（台灣） '+when(data.checked_at);
    },error=>{
      summaryNote.textContent=overview?error+' 仍顯示 '+when(overview.checked_at)+' 的資料。':error;
    });
  }
  async function readDetail() {
    await read('detail','health-monitor/summary',technical,[detailRetry],data=>{
      const storage=data.storage??{},signals=data.pending_operations?.known_signals??{};
      technical.replaceChildren(values([
        ['R2 帳本用量',size(storage.used_bytes)],['帳本盤點時間',when(storage.observed_at)],
        ['暫時保留空間',size(storage.reserved_bytes)],
        ['容量保護',storage.blocked?'阻擋上傳':storage.upload_policy==='observe'?'觀察模式':storage.upload_policy==='enforced'?'限制模式':'待確認'],
        ['自動清理',storage.cleanup_mode==='live'?'啟用':storage.cleanup_mode==='dry-run'?'試算模式':'待確認'],
        ['未結清的空間預留',count(signals.reservations)],['未解除的寫入鎖',count(signals.write_pins)],
        ['備份異常',count(data.backup_failures)],
      ]));
      detailNote.textContent=storage.snapshot_stale?'帳本盤點已過期。可在上方查看最新可取得的 R2 用量。':'';
      detailRetry.hidden=true;
      detailLoaded=true;
    },error=>{detailNote.textContent=error;detailRetry.hidden=false;});
  }
  function appendEvent(item) {
    const entry=el('li','','health-event');
    const label=eventCodes[item.code]??'系統已記錄此事件';
    entry.append(el('strong',eventTypes[item.type]??'系統事件'),el('span',eventStates[item.status]??'待確認','health-event-state'),
      el('p',label),el('time',when(item.created_at),'tiny'));
    if(item.code) {
      const tech=el('details','','health-event-code');
      tech.append(el('summary','技術代碼'),el('code',item.code));
      entry.append(tech);
    }
    events.append(entry);
  }
  async function readHistory(reset=true) {
    if(!live()||requests.has('history')||(!reset&&!cursor))return;
    const query=reset?new URLSearchParams({type:type.value,status:status.value}):new URLSearchParams(applied);
    if(reset) {
      if(from.value&&to.value&&from.value>to.value){historyNote.textContent='結束日期必須在開始日期當天或之後。';return;}
      if(from.value)query.set('from',from.value);
      if(to.value)query.set('to',to.value);
    } else query.set('cursor',cursor);
    historyNote.textContent='正在載入事件…';
    await read('history','health-monitor/events?'+query,events,[type,status,from,to,search,more],data=>{
      if(!Array.isArray(data.events))throw {code:'VERSION_MISMATCH'};
      if(reset){events.replaceChildren();applied=query;}
      for(const item of data.events)appendEvent(item);
      if(!events.children.length)historyNote.textContent=data.coverage==='unsupported'?'目前版本未提供這類事件。':'本次查詢未找到符合條件的事件。';
      else historyNote.textContent='';
      coverage.textContent=data.coverage==='partial_window'?'只顯示最近的記錄，較早的事件可能未列出。':'清單顯示系統已記錄的事件。';
      cursor=data.next_cursor;
      more.hidden=!cursor;
      historyLoaded=true;
    },error=>{historyNote.textContent=error;});
  }
  async function reload() {
    if(!live()||requests.has('overview'))return;
    const tasks=[readSummary()];
    if(detailSection.open)tasks.push(readDetail());
    if(historySection.open)tasks.push(readHistory(true));
    await Promise.all(tasks);
  }
  const visibility=()=>{if(document.hidden)for(const controller of requests.values())controller.abort();};
  const cleanup=()=>{
    disposed=true;
    for(const controller of requests.values())controller.abort();
    document.removeEventListener('visibilitychange',visibility);
    signal?.removeEventListener('abort',cleanup);
  };
  detailSection.addEventListener('toggle',()=>{if(detailSection.open&&!detailLoaded)void readDetail();});
  historySection.addEventListener('toggle',()=>{if(historySection.open&&!historyLoaded)void readHistory(true);});
  filters.addEventListener('submit',event=>{event.preventDefault();void readHistory(true);});
  signal?.addEventListener('abort',cleanup,{once:true});
  document.addEventListener('visibilitychange',visibility);
  renderCards();
  await reload();
  return cleanup;
}
