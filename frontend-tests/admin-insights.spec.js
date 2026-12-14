import {selectAdminTab} from './admin-navigation.mjs';
import {test,expect} from '@playwright/test';
import {adminFixture} from './admin-fixture.mjs';
const root=p=>p.locator('#admin-panel');
const tab=async(p,name)=>selectAdminTab(p,name);
async function setup(page,options={}){
 const state=await adminFixture(page,{autoConfirm:false,...options});state.insights=[];state.writes=[];
 const members=Array.from({length:21},(_,i)=>({member_id:'M-00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),nickname:'合成會員 '+i,fan_id:'fan_'+i,status:'active',created_at:'2026-10-01T00:00:00.000Z',tier:{name:'普通'},total_points:10,proof_counts:{total:3,pending:1,approved:2,rejected:0},login_methods:['Google']}));state.members=members;
 await page.route('**/api/admin/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(path==='/api/admin/me'&&state.holdAdminCheck){state.authCheckHeld=true;await state.holdAdminCheck;return route.fallback();}
  if(!/\/members-overview|\/health-monitor|\/points\/adjustments/.test(path))return route.fallback();
  state.insights.push(path+url.search);
  const reply=data=>route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,data})});
  if(path.endsWith('/points/adjustments')){state.writes.push({body:req.postDataJSON(),headers:req.headers()});if(state.holdWrite)await state.holdWrite;if(state.lostAck)return route.abort();members[0].total_points+=req.postDataJSON().points;return reply({transaction_id:'synthetic-adjustment',points:req.postDataJSON().points});}
  if(path.endsWith('/summary')&&url.searchParams.get('view')==='overview'){if(state.holdSummary)await state.holdSummary;return reply({schema_compatibility:'p1_legacy_0028_v1',view:'overview',checked_at:1,checks:{api:{state:'normal',message:'管理API本次可讀'},upload:{state:'unknown',message:'沒有真實上傳證據'},storage:{state:'normal',message:'最新安全盤點在有效時間內'},backup:{state:'unknown',message:'資料不完整'},...state.healthChecks},storage:{used_bytes:69000000,budget_bytes:10000000000,snapshot_stale:true,safety_snapshot:{bytes:1355631,observed_at:1,stale:false}}});}
  if(path.endsWith('/summary')){if(state.holdSummary)await state.holdSummary;return reply({schema_compatibility:'p1_legacy_0028_v1',checked_at:1,upload_failures:{count:null},backup_failures:{count:2,coverage:'complete_table'},cleanup_failures:{count:null,coverage:'partial_window'},pending_operations:{count:null,legacy_ack_unverified:true,known_signals:{reservations:{count:0,observed_count:0},write_pins:{count:null,observed_count:1}}},storage:{used_bytes:1000,budget_bytes:10000000000,observed_at:1,trusted_until:1,blocked:true,cleanup_mode:'dry-run'}});}
  if(path.endsWith('/events'))return reply({schema_compatibility:'p1_legacy_0028_v1',events:url.searchParams.get('type')==='operation'?[]:[{id:'audit:1',created_at:1790812800,type:'capacity',code:'alert_ambiguous',status:'manual'}],next_cursor:null,coverage:url.searchParams.get('type')==='operation'?'unsupported':'partial_window',message:'僅已記錄窗口；舊 DELETE／ACK UNKNOWN。'});
  if(path.endsWith('/transactions'))return reply({transactions:[{created_at:'2026-10-01T00:00:00.000Z',category:'manual_adjustment',points:10,reason:'測試紀錄'}],next_cursor:null});
  if(path.endsWith('/cases'))return reply({cases:[],next_cursor:null});
  const id=path.split('/')[4];if(id)return reply({member:members.find(m=>m.member_id===id)});
  return reply({members:url.searchParams.has('cursor')?members.slice(20):members.slice(0,20),next_cursor:url.searchParams.has('cursor')?null:'page2',page_size:20,search_mode:'all'});
 });
 await page.goto('/#admin');return state;
}
async function adjustmentForm(page, points='5'){
 await root(page).getByRole('button',{name:'調整積分',exact:true}).click();
 const choose=root(page).getByLabel('對應活動');
 await expect(choose.locator('option[value="LOCAL"]')).toHaveCount(1);
 await root(page).getByLabel('加減點數').fill(points);
 await root(page).getByLabel('調整原因').fill('本機測試');
 return {choose,submit:root(page).getByRole('button',{name:'確認調整',exact:true})};
}
test('member pages are bounded, keep applied filters and open history on demand',async({page})=>{
 const s=await setup(page);await tab(page,'會員管理');await expect(root(page).getByRole('button',{name:'詳細資料',exact:true})).toHaveCount(20);
 await root(page).getByLabel('會員搜尋',{exact:true}).fill('not-applied');await root(page).getByRole('button',{name:'下一頁',exact:true}).click();
 await expect(root(page).getByRole('button',{name:'詳細資料',exact:true})).toHaveCount(1);expect(s.insights.at(-1)).toBe('/api/admin/members-overview?status=all&cursor=page2');
 await root(page).getByRole('button',{name:'上一頁',exact:true}).click();await expect(root(page).getByRole('button',{name:'詳細資料',exact:true})).toHaveCount(20);
 expect(s.insights.every(p=>!p.includes('/transactions')&&!p.includes('/cases'))).toBe(true);
 await root(page).getByRole('button',{name:'詳細資料',exact:true}).first().click();await expect(root(page)).toContainText('詳細資料已載入');
 await root(page).getByRole('button',{name:'積分紀錄',exact:true}).click();await expect(root(page)).toContainText('測試紀錄');
 await root(page).getByRole('button',{name:'返回會員列表',exact:true}).click();await expect(root(page).getByRole('button',{name:'詳細資料',exact:true})).toHaveCount(20);
});
test('point adjustment confirms once, retains CSRF/idempotency and blocks overlapping clicks',async({page})=>{
 const s=await setup(page);page.on('dialog',d=>d.accept());await tab(page,'會員管理');await root(page).getByRole('button',{name:'詳細資料',exact:true}).first().click();
 let release;s.holdWrite=new Promise(r=>release=r);
 const {choose,submit}=await adjustmentForm(page);
 await submit.click();expect(s.writes).toHaveLength(0);
 await choose.selectOption('LOCAL');
 await submit.evaluate(b=>{b.click();b.click();});
 await expect.poll(()=>s.writes.length).toBe(1);await expect(root(page).getByRole('button',{name:'調整積分',exact:true})).toBeDisabled();
 expect(s.writes[0].body).toMatchObject({campaign_id:'LOCAL',points:5});
 expect(s.writes[0].headers['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);expect(s.writes[0].headers['x-csrf-token']).toBe(s.csrf);
 release();await expect(root(page)).toContainText('積分：15');expect(s.writes).toHaveLength(1);
});
test('lost ACK never resends and retains its lock after leaving/reopening member view',async({page})=>{
 const s=await setup(page);s.lostAck=true;page.on('dialog',d=>d.accept());await tab(page,'會員管理');await root(page).getByRole('button',{name:'詳細資料',exact:true}).first().click();
 const {choose,submit}=await adjustmentForm(page,'-5');await choose.selectOption('LOCAL');await submit.click();
 await expect(root(page)).toContainText('操作結果尚待確認');await tab(page,'工作總覽');await tab(page,'會員管理');await root(page).getByRole('button',{name:'詳細資料',exact:true}).first().click();
 await expect(root(page).getByRole('button',{name:'調整積分',exact:true})).toBeDisabled();await expect(root(page).getByRole('button',{name:'封鎖會員',exact:true})).toBeDisabled();
 await root(page).getByRole('button',{name:'積分紀錄',exact:true}).click();await expect(root(page)).toContainText('測試紀錄');expect(s.writes).toHaveLength(1);
});
test('cancelled confirmation sends no member mutation',async({page})=>{
 const s=await setup(page);page.on('dialog',d=>d.type()==='confirm'?d.dismiss():d.accept('測試'));
 await tab(page,'會員管理');await root(page).getByRole('button',{name:'詳細資料',exact:true}).first().click();
 const {choose,submit}=await adjustmentForm(page);await choose.selectOption('LOCAL');await submit.click();
 await root(page).getByRole('button',{name:'封鎖會員',exact:true}).click();
 expect(s.writes).toEqual([]);expect(s.calls.filter(c=>c.path==='/api/admin/member-blocks'&&c.method==='POST')).toEqual([]);
});
test('health refresh is serialized, manual only, and stops after navigation and MFA expiry',async({page})=>{
 await page.clock.install();const s=await setup(page);await tab(page,'系統健康監控');await expect(root(page)).toContainText('最新安全盤點在有效時間內');await expect(root(page)).toContainText('資料不完整');
 const summaries=()=>s.insights.filter(x=>x.includes('/summary')).length;expect(summaries()).toBe(1);expect(s.insights.some(x=>x.includes('/events'))).toBe(false);await expect(root(page).getByRole('checkbox')).toHaveCount(0);
 let release;s.holdSummary=new Promise(r=>release=r);await root(page).getByRole('button',{name:'立即更新',exact:true}).evaluate(b=>{b.click();b.click();});await expect.poll(summaries).toBe(2);release();s.holdSummary=null;await expect(root(page).getByRole('button',{name:'立即更新',exact:true})).toBeEnabled();
 await page.clock.runFor(180000);expect(summaries()).toBe(2);
 await tab(page,'工作總覽');const before=s.insights.length;await page.clock.runFor(60000);expect(s.insights.length).toBe(before);
 await tab(page,'系統健康監控');s.elevationUntil=0;await root(page).getByRole('button',{name:'立即更新',exact:true}).click();await expect(page.locator('#admin-gate')).toBeVisible();const stopped=s.insights.length;await page.clock.runFor(60000);expect(s.insights.length).toBe(stopped);
});

test('health cards show the scope and times of positive evidence, and show stale Drive data after refresh',async({page})=>{
 const s=await setup(page);
 s.healthChecks={
  upload:{state:'open',message:'投稿開關已開放。',last_success_at:1790812800},
  backup:{state:'connected',message:'已收到有效的 Drive 容量快照。',quota_observed_at:1790816400},
 };
 await tab(page,'系統健康監控');
 const upload=root(page).locator('.health-card').filter({has:page.getByRole('heading',{name:'圖片投稿',exact:true})});
 const backup=root(page).locator('.health-card').filter({has:page.getByRole('heading',{name:'Google Drive 備份',exact:true})});
 await expect(upload.locator('.health-badge')).toHaveText('開放投稿');
 await expect(upload).toContainText('最近成功投稿（台灣）');
 await expect(backup.locator('.health-badge')).toHaveText('已連線');
 await expect(backup).toContainText('Drive 容量快照（台灣）');
 s.healthChecks.backup={...s.healthChecks.backup,state:'stale',message:'Drive 容量快照已過期，等待下次同步。'};
 await root(page).getByRole('button',{name:'立即更新',exact:true}).click();
 await expect(backup.locator('.health-badge')).toHaveText('待更新');
 await expect(backup).toContainText('Drive 容量快照已過期');
});

test('reviewer cannot access either P1 tab',async({page})=>{
 await setup(page,{role:'reviewer'});for(const name of ['會員管理','系統'])await expect(page.locator('#admin-tabs').getByRole('button',{name,exact:true})).toHaveCount(0);
});

test('health shows current safety capacity, translates events and loads history only on demand',async({page})=>{
 const s=await setup(page);await tab(page,'系統健康監控');
 await expect(root(page)).toContainText('1.36 MB');
 await expect(root(page).getByLabel('已使用的 R2 管理預算')).toBeVisible();
 await expect(root(page)).not.toContainText('69.00 MB');
 expect(s.insights).toHaveLength(1);
 await root(page).getByText('技術資訊（按需載入）',{exact:true}).click();await expect(root(page)).toContainText('未解除的寫入鎖');
 await root(page).getByText('詳細歷史（按需載入）',{exact:true}).click();await expect(root(page)).toContainText('較早的事件可能未列出');
 await expect(root(page)).toContainText('告警寄送結果待確認');await expect(root(page).getByText('alert_ambiguous',{exact:true})).not.toBeVisible();
 await root(page).getByLabel('異常類型',{exact:true}).selectOption('operation');await root(page).getByRole('button',{name:'篩選',exact:true}).click();await expect(root(page)).toContainText('目前版本未提供這類事件');
 expect(s.writes).toEqual([]);
});

test('new frontend with old Worker404 shows version mismatch without polling',async({page})=>{
 await page.clock.install();await setup(page);let calls=0;
 await page.route('**/api/admin/health-monitor/**',route=>{calls++;return route.fulfill({status:404,contentType:'application/json',body:JSON.stringify({ok:false,error:{code:'NOT_FOUND'}})});});
 await tab(page,'系統健康監控');await expect(root(page)).toContainText('版本不相容或尚未發布');await expect(root(page).getByRole('button',{name:'立即更新',exact:true})).toBeEnabled();
 const before=calls;await page.clock.runFor(180000);expect(calls).toBe(before);
 await page.route('**/api/admin/members-overview**',route=>route.fulfill({status:404,contentType:'application/json',body:JSON.stringify({ok:false,error:{code:'NOT_FOUND'}})}));
 await tab(page,'會員管理');await expect(root(page)).toContainText('Worker 尚未提供會員管理 API');
});

test('history errors preserve the overview and date validation prevents an invalid request',async({page})=>{
 const s=await setup(page);await tab(page,'系統健康監控');
 await expect(root(page)).toContainText('1.36 MB');
 await page.route('**/api/admin/health-monitor/events?**',route=>route.fulfill({
  status:503,json:{ok:false,error:{code:'ADMIN_SERVICE_UNAVAILABLE'}},
 }));
 await root(page).getByText('詳細歷史（按需載入）',{exact:true}).click();
 await expect(root(page)).toContainText('暫時無法取得資料');
 await expect(root(page)).toContainText('1.36 MB');
 const before=s.insights.length;
 await root(page).getByLabel('開始日期（台灣時間）').fill('2026-11-28');
 await root(page).getByLabel('結束日期（台灣時間）').fill('2026-11-27');
 await root(page).getByRole('button',{name:'篩選',exact:true}).click();
 await expect(root(page)).toContainText('結束日期必須在開始日期當天或之後');
 expect(s.insights).toHaveLength(before);
});

test('pending health read cannot update a hidden or departed page',async({page})=>{
 const s=await setup(page);await tab(page,'系統健康監控');let release;s.holdSummary=new Promise(r=>release=r);
 await root(page).getByRole('button',{name:'立即更新',exact:true}).click();await expect.poll(()=>s.insights.filter(x=>x.includes('/summary')).length).toBe(2);
 const before=s.insights.length;await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});release();s.holdSummary=null;
 await expect(root(page).getByRole('button',{name:'立即更新',exact:true})).toBeEnabled();expect(s.insights.length).toBe(before);
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));});
 await tab(page,'工作總覽');await expect(root(page)).not.toContainText('R2 容量與已觀察訊號');
});
test('logout aborts pending health reads and cannot resume background refresh',async({page})=>{
 await page.clock.install();const s=await setup(page);await tab(page,'系統健康監控');await expect(root(page).getByRole('checkbox')).toHaveCount(0);
 let release;s.holdSummary=new Promise(r=>release=r);await root(page).getByRole('button',{name:'立即更新',exact:true}).click();
 await expect.poll(()=>s.insights.filter(x=>x.includes('/summary')).length).toBe(2);
 await page.locator('#logout-button').click();await expect.poll(()=>s.authenticated).toBe(false);await expect(page.locator('#admin-gate')).toBeVisible();
 const before=s.insights.length;release();s.holdSummary=null;await page.clock.runFor(180000);expect(s.insights.length).toBe(before);
 await expect(root(page)).not.toContainText('R2 容量與已觀察訊號');
});

test('Preview new modules load without errors/404 and both themes remain responsive',async({page,browserName},testInfo)=>{
 await page.addInitScript(()=>{window.cspEvents=[];document.addEventListener('securitypolicyviolation',e=>window.cspEvents.push({directive:e.effectiveDirective,source:e.sourceFile,line:e.lineNumber,column:e.columnNumber,sample:e.sample,tag:e.target?.tagName,hasStyle:e.target?.hasAttribute?.('style')??false,target:e.target?.outerHTML?.slice(0,250)}));});
 const errors=[],bad=[],requests=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text()+' '+m.location().url);});page.on('response',r=>{if(r.status()>=400)bad.push(r.url());});page.on('request',r=>requests.push(r.url()));
 await page.goto('http://127.0.0.1:4174/VoteProof/?preview_identity=admin#admin');await expect(page.locator('html')).toHaveAttribute('data-preview-ready','true');
 for(const width of [390,1440])for(const theme of ['dark','light']){
 await page.setViewportSize({width,height:900});if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
 await tab(page,'會員管理');await expect(root(page)).toContainText('無符合會員');await expect(root(page).getByRole('button',{name:'詳細資料',exact:true})).toHaveCount(0);
 await tab(page,'系統健康監控');await expect(root(page)).toContainText('UI PREVIEW：沒有正式監控資料');await expect(root(page)).toContainText('待確認');expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 }
 const csp=await page.evaluate(()=>window.cspEvents);
 await testInfo.attach('csp-events',{body:JSON.stringify(csp),contentType:'application/json'});
 // WebKit reports style-src-attr on native SELECT internals, including the
 // inspector selects built by the visual editor. Authored inline styles and
 // events outside these known creation sites still fail this test.
 if(browserName==='webkit'&&csp.length){
  const nativeSelectSources=/\/js\/(admin|admin-members-overview|admin-health-monitor|preview-visual-editor)\.js$/;
  expect(csp.filter(e=>e.directive!=='style-src-attr'||e.tag!=='SELECT'||e.hasStyle||e.sample||
    (e.source&&!nativeSelectSources.test(e.source)))).toEqual([]);
  expect(errors).toHaveLength(csp.length);
  expect(errors.every(e=>e.startsWith('Refused to apply a stylesheet because its hash'))).toBe(true);
 }else expect(errors).toEqual([]);
 expect(bad).toEqual([]);expect(requests.filter(u=>new URL(u).pathname.startsWith('/api/'))).toEqual([]);
});
