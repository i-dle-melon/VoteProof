const el=(tag,text='',cls)=>{const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n;};
const button=(text,action,cls='btn btn-white')=>{const b=el('button',text,cls);b.type='button';b.addEventListener('click',action);return b;};
const caseStatuses={pending:'待審核',approved:'已通過',completed:'已完成',rejected:'未通過',duplicate:'重複投稿',revoked:'已撤銷'};
const backupStatuses={confirmed:'已確認',pending:'待備份',processing:'備份中',failed:'備份失敗'};
const statusOptions=labels=>[['','全部'],...Object.entries(labels)];
const formatSize=size=>size.toLocaleString('zh-TW')+' 位元組';
export async function renderManualCleanup({container,request,run,isCurrent,loadProof}){
 const selected=new Map(),filters=el('form','','admin-filter manual-cleanup-filter'),list=el('section','','admin-compact-list manual-cleanup-list');
 const status=el('p','','notice info manual-cleanup-status'),count=el('p','','manual-cleanup-count'),progress=el('p','','manual-cleanup-progress');
 status.setAttribute('role','status');
 count.setAttribute('aria-live','polite');
 const header=el('div','','manual-cleanup-heading'),rules=el('details','','manual-cleanup-rules');
 const conditions=el('ul');
 conditions.append(
  el('li','重複投稿、未通過及已撤銷的圖片可直接選取，無需備份、下載或等待 7 天。'),
  el('li','已完成案件須有與原圖相符的 Drive 備份或已確認下載紀錄，通常須結案滿 7 天。'),
  el('li','台灣時間 2026 年 11 月 25 日前的投稿圖片免等 7 天，可使用既有 Drive 備份確認紀錄。'),
  el('li','較新的圖片使用 Drive 備份時須即時驗證，若已確認下載則可勾選提早清理。'),
 );
 rules.append(el('summary','查看清理規則'),conditions);
 header.append(el('h2','R2 手動清理'),rules);
 container.append(header);
 const control=(name,title,type,choices)=>{const l=el('label',title,'manual-cleanup-field'),n=el(type==='select'?'select':'input');n.name=name;n.setAttribute('aria-label',title);if(type==='select')for(const[v,t]of choices)n.append(new Option(t,v));else n.type=type;l.append(n);filters.append(l);return n;};
 const campaign=control('campaign_id','活動','text'),choices=el('datalist');choices.id='manual-cleanup-campaigns';campaign.setAttribute('list',choices.id);filters.append(choices);
 void request('campaigns?limit=50').then(d=>{if(isCurrent())for(const c of d.campaigns??[]){const option=new Option(c.name,c.campaign_id);choices.append(option);}}).catch(()=>{});
 campaign.parentElement.classList.add('manual-cleanup-campaign');
 campaign.placeholder='全部活動';
 control('from','投稿起日（台灣）','date');control('to','投稿迄日（台灣）','date');
 control('status','案件狀態','select',statusOptions(caseStatuses));
 control('backup','Drive 備份狀態','select',statusOptions(backupStatuses));
 control('eligible','清理資格','select',[['','全部'],['yes','可進入清理驗證'],['no','不可清理']]);
 const search=el('button','搜尋','btn btn-primary');search.type='submit';filters.append(search);
 let query=new URLSearchParams(),cutoff=null,cursor=null,all=null,working=false,stopRequested=false,epoch=0,enabled=false,preview=null,confirmation=null;
 const closePreview=()=>{if(preview){const d=preview;preview=null;d.close();d.remove();}};
 async function showProof(row,opener){
  if(working||!loadProof)return;
  const n=epoch;
  try{
   const blob=await loadProof(row);
   if(!active(n)||confirmation)return;
   closePreview();
   const dialog=el('dialog','','proof-preview-dialog is-modal'),image=el('img'),url=URL.createObjectURL(blob);
   dialog.setAttribute('aria-label','清理前圖片預覽');
   image.src=url;
   image.alt='清理前圖片預覽';
   const close=button('關閉圖片預覽',()=>dialog.close());
   dialog.append(close,image);
   dialog.addEventListener('click',event=>{
    if(event.target!==dialog)return;
    const {left,right,top,bottom}=dialog.getBoundingClientRect();
    if(event.clientX<left||event.clientX>=right||event.clientY<top||event.clientY>=bottom)dialog.close();
   });
   dialog.addEventListener('close',()=>{
    URL.revokeObjectURL(url);
    dialog.remove();
    if(preview!==dialog)return;
    preview=null;
    if(active(n)&&opener.isConnected)opener.focus();
   },{once:true});
   container.append(dialog);
   preview=dialog;
   dialog.showModal();
   close.focus();
  }catch(e){
   if(active(n))status.textContent=e.code==='PROOF_ARCHIVED_IN_DRIVE'?'圖片已從網站清理，無法預覽。':e.message??'圖片暫時無法預覽';
  }
 }
 const checkboxes=new Map(),selection=el('section','','manual-cleanup-selection'),actions=el('div','','manual-cleanup-actions');
 const riskActions=el('div','','manual-cleanup-actions manual-cleanup-confirm-actions'),stop=button('停止後續圖片',()=>{stopRequested=true;});stop.dataset.reviewStop='';stop.hidden=true;
 const earlyExport=el('input'),earlyLabel=el('label','未滿 7 天也可清理（僅限已確認下載）','manual-cleanup-early');
 earlyExport.type='checkbox';earlyLabel.prepend(earlyExport);
 const execute=button('確認清理已選圖片',()=>void clean(),'btn btn-review-reject'),more=button('載入更多',()=>void page(false));
 const active=n=>isCurrent()&&n===epoch;
 function markFile(row,text){
  selected.delete(row.file_id);
  const box=checkboxes.get(row.file_id);
  if(!box)return;
  box.disabled=true;
  box.dataset.eligible='false';
  box.dataset.reviewCommitted='true';
  const card=box.closest('article');
  card.dataset.cleanupEligible='false';
  card.querySelector('.manual-cleanup-eligibility').textContent='待核對';
  card.querySelector('.manual-cleanup-reason').textContent=text;
  for(const control of card.querySelectorAll('button')){control.disabled=true;control.dataset.reviewCommitted='true';}
 }
 function markDeleted(row){
  selected.delete(row.file_id);
  checkboxes.get(row.file_id)?.closest('article')?.remove();
  checkboxes.delete(row.file_id);
 }
 const markUnknown=row=>markFile(row,'刪除結果待人工核對；不會重送。');
 function sync(){const n=all?all.total-all.excluded.size:selected.size,bytes=all?all.bytes-[...all.excluded.values()].reduce((s,r)=>s+r.size,0):[...selected.values()].reduce((s,r)=>s+r.size,0);count.textContent='已選 '+n+' 張 · 預計釋放 '+formatSize(bytes)+(all?'（符合目前篩選的全部分頁）':'');earlyExport.disabled=working;execute.dataset.reviewCommitted=String(working||n===0||!enabled);execute.disabled=working||n===0||!enabled;for(const[id,b]of checkboxes)b.checked=all?b.dataset.eligible==='true'&&!all.excluded.has(id):selected.has(id);}
 const params=()=>{const p=new URLSearchParams(query);if(cutoff)p.set('cutoff',cutoff);return p;};
 async function page(reset){
  if(working)return;const n=++epoch;
  if(reset){selected.clear();all=null;list.replaceChildren();checkboxes.clear();cursor=null;cutoff=null;query=new URLSearchParams([...new FormData(filters)].filter(([,v])=>v));
   if(earlyExport.checked)query.set('allow_early_export','1');
   more.hidden=true;sync();
  }
  const p=params();p.set('summary','0');if(cursor)p.set('cursor',cursor);
  try{const d=await request('storage/manual?'+p);if(!active(n))return;cutoff=d.cutoff;cursor=d.next_cursor;enabled=d.enabled===true;
   for(const row of d.items){
    if(row.cleanup_state==='cold')continue;
    const card=el('article','','member-case admin-compact-card manual-cleanup-card');
    card.dataset.cleanupEligible=String(row.eligible);
    const label=el('label','','manual-cleanup-choice'),box=el('input');
    const metadata=el('span','','manual-cleanup-file');
    metadata.append(
     el('strong',row.case_id),
     el('span',(Object.hasOwn(caseStatuses,row.status)?caseStatuses[row.status]:'狀態不明')+' · '+formatSize(row.size),'tiny'),
    );
    box.type='checkbox';box.disabled=!row.eligible;box.dataset.eligible=String(row.eligible);box.setAttribute('aria-label','選取圖片 '+row.file_id);
    label.append(box,metadata);
    box.addEventListener('change',()=>{if(all){if(box.checked)all.excluded.delete(row.file_id);else all.excluded.set(row.file_id,row);}else if(box.checked)selected.set(row.file_id,row);else selected.delete(row.file_id);sync();});
    checkboxes.set(row.file_id,box);
    const cardActions=el('div','','manual-cleanup-card-actions');
    cardActions.append(el('span',row.eligible?'符合資格':row.cleanup_state==='deleting'?'待核對':'不可清理','manual-cleanup-eligibility'));
    if(loadProof&&row.cleanup_state!=='deleting')cardActions.append(button('預覽圖片',event=>void showProof(row,event.currentTarget)));
    card.append(label,cardActions,el('p',row.reason,'manual-cleanup-reason'));
    list.append(card);
   }
   more.hidden=!cursor;
   status.classList.toggle('warn',!enabled);
   status.classList.toggle('info',enabled);
   status.textContent=!enabled?'手動清理尚未啟用，目前只提供唯讀候選清單。':!cursor&&!list.childElementCount?'沒有符合篩選的圖片。':'候選清單為唯讀；實際清理前重新檢查全部安全條件。';
   sync();
  }catch(e){if(active(n))status.textContent=e.code??e.message??'無法載入。';}
 }
 async function select(first20){
  if(working)return;working=true;sync();const n=epoch;
  try{const p=params();p.set('eligible','yes');if(first20)p.set('summary','0');const d=await request('storage/manual?'+p);if(!active(n))return;selected.clear();
   if(first20){all=null;for(const r of d.items)selected.set(r.file_id,r);}else all={total:d.eligible_count,bytes:d.eligible_bytes,query:p,excluded:new Map()};
  }catch(e){status.textContent=e.code??e.message;}finally{working=false;sync();}
 }
 function confirmCleanup(total,allowEarlyExport){
  const dialog=el('dialog','','modal-sheet');
  const heading=el('h3','確認清理 R2 原始圖片');
  heading.id='manual-cleanup-confirm-title';
  dialog.setAttribute('aria-labelledby',heading.id);
  dialog.append(heading,el('p','已選 '+total+' 張。清理後無法線上讀取或再次匯出原圖。'));
  if(allowEarlyExport)dialog.append(el('p','已勾選提早清理，符合條件的已下載圖片可在結案未滿 7 天時清理。'));
  dialog.append(
   el('p','11 月 25 日前的投稿圖片符合清理條件時，可使用既有 Drive 備份確認紀錄並免等 7 天。'),
   el('p','重複投稿、未通過及已撤銷的圖片可無備份清理。若沒有另外留存，清理後將無法取回原圖。'),
   el('p','案件、積分與現有 Drive 備份會保留。以匯出紀錄清理的圖片請先保留下載的 ZIP。刪除結果不明時會停止。')
  );
  const controls=el('div','','manual-cleanup-actions');
  const cancel=button('取消',()=>dialog.close());
  controls.append(cancel,button('永久清理 '+total+' 張',()=>dialog.close('confirmed'),'btn btn-review-reject'));
  dialog.append(controls);
  container.append(dialog);
  confirmation=dialog;
  const result=new Promise(resolve=>dialog.addEventListener('close',()=>{
   dialog.remove();
   confirmation=null;
   resolve(dialog.returnValue==='confirmed');
  },{once:true}));
  dialog.showModal();
  cancel.focus();
  return result;
 }
 async function clean(){
  if(working||confirmation||!enabled||(!all&&!selected.size))return;closePreview();const plan=all?{...all,query:new URLSearchParams(all.query),excluded:new Map(all.excluded)}:null,items=[...selected.values()],total=plan?plan.total-plan.excluded.size:items.length;if(!total)return;
  const n=epoch;
  const allowEarlyExport=query.has('allow_early_export');
  if(!await confirmCleanup(total,allowEarlyExport)||!active(n))return;
  await run(async()=>{working=true;stopRequested=false;stop.hidden=false;let done=0,deleted=0,failed=0,unknown=0,next=null,queue=items,morePages=!!plan;
   let firstFailure=null;
   try{while(isCurrent()&&!stopRequested&&(queue.length||morePages)){
    if(!queue.length){const p=new URLSearchParams(plan.query);p.set('summary','0');if(next)p.set('cursor',next);const d=await request('storage/manual?'+p);queue=d.items;next=d.next_cursor;morePages=!!next;if(!queue.length)continue;}
    const row=queue.shift();if(plan?.excluded.has(row.file_id))continue;const input={file_id:row.file_id,case_version:row.case_version,backup_version:row.backup_version,attempt_id:crypto.randomUUID(),
     ...(row.archive_source==='none'?{without_archive:true}:allowEarlyExport&&row.archive_source==='export'?{allow_early_export:true}:{})};
    try{const d=await request('storage/manual/'+row.file_id+'/clean',{method:'POST',body:input});
     if(d.state==='deleted'){deleted++;markDeleted(row);}else{unknown++;markUnknown(row);stopRequested=true;}
    }catch(e){
     // Read only after any failed request. No automatic re-verify/re-DELETE.
     try{
      const s=await request('storage/manual/'+row.file_id+'/status');
      if(s.state==='deleted'){deleted++;markDeleted(row);}
      else if(['unknown','verifying','deleting'].includes(s.state)){unknown++;markUnknown(row);stopRequested=true;}
      else{
       failed++;
       firstFailure??=row.case_id+' · '+(e.code??e.message??'清理失敗');
       if(e.status>=500||e.status===429||['INVALID_AUTH_REQUEST','CSRF_REJECTED','MANUAL_CLEANUP_DISABLED','MANUAL_CLEANUP_SCHEMA_REQUIRED'].includes(e.code)){
        stopRequested=true;
       }
      }
     }catch{unknown++;markUnknown(row);stopRequested=true;}
    }
    done++;progress.textContent='已處理 '+done+'/'+total+' · 已清理 '+deleted+' · 失敗 '+failed+' · 未確認 '+unknown;
   }}finally{
    working=false;stop.hidden=true;all=null;sync();
    const outcome=unknown?'結果不明，已停止；保留鎖、稽核及待對帳狀態。':stopRequested?'已停止後續清理。':'本次處理完成；需要重新搜尋取得最新資格。';
    status.classList.toggle('warn',Boolean(unknown||failed));
    status.classList.toggle('info',!(unknown||failed));
    status.textContent=firstFailure?outcome+' 首筆失敗 '+firstFailure:outcome;
   }
  });
 }
 actions.append(button('選取全部可清理圖片',()=>void select(false)),button('選取前20張可清理圖片',()=>void select(true)),button('清除目前選取',()=>{if(!working){selected.clear();all=null;sync();}}));
 riskActions.append(earlyLabel,execute,stop);
 selection.setAttribute('aria-label','清理圖片選取');
 selection.append(count,actions,riskActions);
 earlyExport.addEventListener('change',()=>void page(true));
 filters.addEventListener('submit',e=>{e.preventDefault();if(!working)void page(true);});container.append(filters,status,selection,progress,list,more);await page(true);
 return()=>{epoch++;closePreview();confirmation?.close();};
}
