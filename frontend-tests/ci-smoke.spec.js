import { readFile } from 'node:fs/promises';
import { strFromU8, unzipSync } from 'fflate';
import { applyChanges, emptyDesign } from '../scripts/lib/pages-preview-design.js';
import { test, expect } from '@playwright/test';
import { memberFixture } from './member-fixture.mjs';
import { adminFixture } from './admin-fixture.mjs';

test('Preview upload contract boots every shared summary without module errors or writes',async({page})=>{
 const errors=[],requests=[];page.on('pageerror',e=>errors.push(e.message));
 page.on('request',r=>requests.push({url:r.url(),method:r.method()}));
 const origin='http://127.0.0.1:4174';
 for(const scene of['zero','uploading','failed','success']){
  await page.goto(origin+'/VoteProof/?preview_identity=admin&preview_submission='+scene+'#submit');
  expect(errors).toEqual([]);
  await expect(page.locator('html')).toHaveAttribute('data-preview-ready','true');
  if(scene!=='zero'){
   const counts=page.locator('#batch-counts');await expect(counts).not.toContainText(/undefined|NaN/);
   await expect(counts).toContainText('處理完成：'+(scene==='success'?3:scene==='failed'?2:1)+' / 3');
   await expect(counts).toContainText('尚未開始：'+(scene==='success'?0:1));
   const progress=await page.locator('#progress').evaluate(p=>p.value);expect(Number.isFinite(progress)).toBe(true);
   expect(progress).toBe(scene==='success'?100:scene==='uploading'?47:33);
  }
 }
 expect(errors).toEqual([]);
 expect(requests.filter(r=>new URL(r.url).origin!==origin||new URL(r.url).pathname.includes('/api/')||!['GET','HEAD'].includes(r.method))).toEqual([]);
 expect(await page.evaluate(()=>document.cookie)).toBe('');
});

test('Pages loading notice leaves the preview upload stop button usable', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto('http://127.0.0.1:4174/VoteProof/?preview_submission=uploading#submit');
  const notice = page.locator('#site-loading-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCSS('pointer-events', 'none');
  await expect(notice).toContainText('正在處理投稿圖片');
  const { width, height } = await notice.boundingBox();
  expect(width).toBeCloseTo(height, 1);
  expect(height).toBeLessThanOrEqual(375 / 4);
  await page.getByRole('button', { name: '停止後續上傳圖片' }).click();
  await expect(notice).toBeHidden();
  await expect(page.locator('#retry-note')).toContainText('已停止後續上傳');
  await expect(page.locator('#batch-counts')).toContainText('尚未開始：1');
});

test('Guest navigation and recovery controls boot without Preview auth', async ({ page }) => {
  await memberFixture(page);
  for(const view of ['home','submit','lookup','leaderboards','login','register','recover']) {
    await page.goto('/#'+view); await expect(page.locator('#view-'+view)).toBeVisible();
  }
  await expect(page.locator('#preview-controls')).toHaveCount(0);
  await expect(page.locator('#admin-nav-group')).toHaveAttribute('hidden','');
  await expect(page.locator('#recover-totp')).toBeVisible();
  await page.locator('#recover-other-methods > summary').click();
  await page.locator('#recover-switch-method').click();
  await expect(page.locator('#recover-code')).toBeVisible();
});
test('Member and Admin shared renderers retain role entry points', async ({ page }) => {
  await adminFixture(page);
  for(const view of ['member','security','admin']) {
    await page.goto('/#'+view); await expect(page.locator('#view-'+view)).toBeVisible();
  }
  await expect(page.locator('#admin-panel')).toBeVisible();
  await expect(page.locator('#admin-nav-group')).not.toHaveAttribute('hidden');
});
test('Pages shared UI, mobile themes and fixture transport stay public-safe', async ({ page }) => {
  const requests=[],errors=[];
  page.on('request',r=>requests.push({url:r.url(),method:r.method()}));
  page.on('pageerror',e=>errors.push(e.message));
  const origin='http://127.0.0.1:4174';
  await page.goto(origin+'/VoteProof/?preview_identity=admin#home');
  await expect(page.locator('html')).toHaveAttribute('data-preview-ready','true');
  for(const width of [320,390,430,1024,1440])for(const theme of ['dark','light']) {
    await page.setViewportSize({width,height:900});
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const view of ['home','lookup','leaderboards','achievements','member','admin']) {
      await page.evaluate(v=>{location.hash=v;},view); await expect(page.locator('#view-'+view)).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    }
  }
  expect(errors).toEqual([]);
  expect(requests.filter(r=>new URL(r.url).origin!==origin||new URL(r.url).pathname.includes('/api/')||!['GET','HEAD'].includes(r.method))).toEqual([]);
});

test('Pages campaign collection shows synthetic stamps and updates the selected result', async ({ page }) => {
  await page.goto('http://127.0.0.1:4174/VoteProof/?preview_theme=light#leaderboards');
  await page.getByRole('link', { name: '查看我的活動成果集章' }).click();
  const panel = page.locator('#view-achievements');
  await expect(panel.getByRole('heading', { name: '活動成果集章', exact: true })).toBeVisible();
  await expect(panel.locator('.achievement-collection-head')).toContainText('已收集 1 / 10');
  await expect(panel.locator('.achievement-rank dd')).toHaveText('#2');
  await expect(panel.locator('.achievement-metrics')).toContainText('8,100');
  const laurels = panel.locator('.achievement-stamp .achievement-laurel canvas');
  await expect(laurels).toHaveCount(10);
  await expect.poll(() => laurels.first().evaluate(canvas => canvas.width)).toBe(253);
  const mama = panel.getByRole('button', {name:/MAMA/});
  const wordmark = mama.locator('canvas.achievement-wordmark');
  await expect(wordmark).toBeVisible();
  await expect.poll(() => wordmark.evaluate(canvas => canvas.width)).toBe(184);
  for (const [art, region] of [[wordmark, [0, 0, 184, 53]], [laurels.nth(1), [54, 151, 145, 54]]]) {
    await expect.poll(() => art.evaluate((canvas, region) => {
      const rgba = canvas.getContext('2d').getImageData(...region).data;
      let transparent = 0, ink = 0;
      for (let i = 3; i < rgba.length; i += 4) {
        if (rgba[i] === 0) transparent++;
        if (rgba[i] === 255) ink++;
      }
      return transparent > rgba.length / 8 && ink > 100;
    }, region)).toBe(true);
    await expect(art).toHaveCSS('mix-blend-mode', 'normal');
  }
  const proportions = await mama.locator('.achievement-medal').evaluate(medal => {
    const frame = medal.getBoundingClientRect();
    const logo = medal.querySelector('.achievement-wordmark').getBoundingClientRect();
    const laurel = medal.querySelector('.achievement-laurel').getBoundingClientRect();
    return {
      logoWidth: logo.width / frame.width,
      logoCenter: (logo.top + logo.height / 2 - frame.top) / frame.height,
      laurelWidth: laurel.width / frame.width,
      laurelBottom: (frame.bottom - laurel.bottom) / frame.height,
    };
  });
  expect(proportions.logoWidth).toBeCloseTo(.76, 2);
  expect(proportions.logoCenter).toBeCloseTo(.47, 2);
  expect(proportions.laurelWidth).toBeCloseTo(.64, 2);
  expect(proportions.laurelBottom).toBeCloseTo(.16, 2);
  await panel.getByRole('button', { name: /音放應援/ }).click();
  await expect(panel.locator('.achievement-banner h2')).toHaveText('音放應援');
  await expect(panel.locator('.achievement-rank dd')).toHaveText('—');
  await panel.getByRole('button', { name: /冬日舞台投票/ }).click();
  await expect(panel.locator('.achievement-rank dd')).toHaveText('—');
  await page.goto('http://127.0.0.1:4174/VoteProof/?preview_identity=guest#achievements');
  await expect(panel.getByRole('link', { name: '登入會員' })).toBeVisible();
  await expect(panel.locator('.achievement-stamp')).toHaveCount(0);
});

test('Pages member center switches between points and campaign stamps in the same card', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 820 });
  const preview = 'http://127.0.0.1:4174/VoteProof/';
  await page.goto(preview + '?preview_identity=member#member');
  const tabs = page.getByRole('tablist', { name: '會員成果' });
  const points = tabs.getByRole('tab', { name: '點數與目前等級' });
  const stamps = tabs.getByRole('tab', { name: '活動成果集章' });
  const pointsPanel = page.locator('#member-points-panel');
  const stampPanel = page.locator('#member-achievements-panel');

  await expect(points).toHaveAttribute('aria-selected', 'true');
  await expect(pointsPanel.locator('#member-points')).toHaveText('420');
  await expect(stampPanel).toBeHidden();
  expect((await stamps.boundingBox()).x).toBeGreaterThan((await points.boundingBox()).x);

  await stamps.click();
  await expect(page).toHaveURL(/#member$/);
  await expect(stamps).toHaveAttribute('aria-selected', 'true');
  await expect(pointsPanel).toBeHidden();
  await expect(stampPanel.locator('.achievement-stamp')).toHaveCount(10);
  await expect(stampPanel.locator('.achievement-rank dd')).toHaveText('#2');
  await expect(stampPanel.locator('.achievement-stamp strong').first()).toHaveText('MAMA 第二輪');
  await expect(stampPanel.locator('.achievement-banner h2')).toHaveText("2026 MAMA FAN'CHOICE 第二輪");
  expect(await stampPanel.locator('.achievement-grid').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length)).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await stamps.press('ArrowLeft');
  await expect(points).toBeFocused();
  await expect(stampPanel).toBeHidden();
  await expect(pointsPanel.locator('#member-points')).toHaveText('420');

  await page.goto(preview + '?preview_identity=guest#member');
  await expect(tabs).toBeHidden();
  await expect(page.locator('#member-gate')).toBeVisible();
});

test('Pages stamp settings create and edit a preview rule and show it only after publishing', async ({ page }) => {
  const origin = 'http://127.0.0.1:4174';
  const outside = [];
  page.on('request', r => { if (new URL(r.url()).origin !== origin || /\/api\//.test(r.url()) || r.method() !== 'GET') outside.push(r.url()); });
  await page.setViewportSize({width:390,height:844});
  await page.goto(origin + '/VoteProof/?preview_identity=admin#admin');
  await page.locator('#admin-tabs').getByRole('button',{name:'會員管理',exact:true}).click();
  const nav = page.getByRole('navigation',{name:'會員管理功能'});
  await expect(nav.getByRole('button')).toHaveText(['會員列表','活動集章','會員等級','會員封鎖']);
  await nav.getByRole('button',{name:'活動集章'}).click();
  const panel = page.locator('#admin-panel');
  const form = panel.locator('[data-preview-stamp-editor]');
  await expect(panel.locator('.stamp-editor-totals')).toContainText('已開放');
  await form.getByLabel('集章名稱').fill('預覽里程碑');
  await form.getByLabel('活動內有效投稿次數').fill('20');
  await form.getByLabel('活動內不同投稿天數').fill('3');
  await form.getByLabel('印章圖案').selectOption('heart');
  await form.getByLabel('印章背景色').selectOption('green');
  await form.getByLabel('顯示順序', {exact:false}).fill('5');
  await expect(form.locator('.stamp-form-preview')).toContainText('投稿 20 次 · 3 天');
  await expect(form.locator('.achievement-tone-green .achievement-laurel')).toHaveCount(2);
  await form.getByRole('button',{name:'儲存集章設定'}).click();
  await expect(panel.getByRole('button',{name:/預覽里程碑.*草稿/})).toBeVisible();
  await expect(form.getByRole('heading',{name:'編輯活動集章'})).toBeVisible();
  await form.getByLabel('顯示狀態').selectOption('published');
  await form.getByRole('button',{name:'儲存集章設定'}).click();
  await expect(panel.getByRole('button',{name:/預覽里程碑.*已結束/})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await panel.getByRole('link',{name:'查看會員中心'}).click();
  await page.getByRole('tab',{name:'活動成果集章'}).click();
  const custom = page.locator('#member-achievements-panel').getByRole('button',{name:/預覽里程碑/});
  await expect(custom).toHaveClass(/is-earned/);
  await expect(custom.locator('.achievement-medal')).toHaveClass(/achievement-tone-green/);
  await page.goto(origin + '/VoteProof/?preview_identity=reviewer&preview_admin=activity-stamps#admin');
  await expect(page.locator('html')).toHaveAttribute('data-preview-ready', 'true');
  await expect(page.getByRole('button',{name:'活動集章', exact:true})).toHaveCount(0);
  expect(outside).toEqual([]);
});

test('Pages saves a transparent stamp icon and custom color and confirms removal', async ({ page }) => {
  const origin = 'http://127.0.0.1:4174';
  const outside = [];
  page.on('request', request => {
    if (new URL(request.url()).origin !== origin || /\/api\//.test(request.url()) || request.method() !== 'GET') outside.push(request.url());
  });
  await page.goto(origin + '/VoteProof/?preview_identity=admin&preview_admin=activity-stamps#admin');
  const panel = page.locator('#admin-panel');
  const form = panel.locator('[data-preview-stamp-editor]');
  await form.getByLabel('集章名稱').fill('透明圖案測試章');
  const upload = form.locator('input[type=file]');
  await expect(upload).toBeHidden();
  await form.getByLabel('印章圖案').selectOption('custom');
  await expect(upload).toBeVisible();
  const hex = form.getByLabel('HEX 色碼');
  const picker = form.getByLabel('色盤');
  await expect(hex).toBeHidden();
  await form.getByLabel('印章背景色').selectOption('custom');
  await expect(hex).toBeVisible();
  await picker.fill('#346789');
  await expect(hex).toHaveValue('#346789');
  await hex.fill('not-hex');
  expect(await hex.evaluate(input => input.checkValidity())).toBe(false);
  await hex.fill('1E596A');
  await expect(picker).toHaveValue('#1e596a');
  const previewColor = form.locator('.stamp-form-preview .is-earned .achievement-medal');
  await expect(previewColor).toHaveClass(/achievement-tone-custom/);
  expect(await previewColor.evaluate(stamp => getComputedStyle(stamp).getPropertyValue('--stamp-core').trim())).toBe('#1e596a');
  const sample = async transparent => ({
    name: transparent ? 'transparent.png' : 'opaque.png',
    mimeType: 'image/png',
    buffer: Buffer.from(await page.evaluate(transparent => {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 24;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#aa2255';
      if (transparent) ctx.fillRect(8, 5, 16, 14);
      else ctx.fillRect(0, 0, 32, 24);
      return canvas.toDataURL().split(',')[1];
    }, transparent), 'base64'),
  });
  await upload.setInputFiles(await sample(false));
  await expect(form.locator('.stamp-upload')).toContainText('PNG 必須同時包含透明背景與可見的圖案');
  await upload.setInputFiles(await sample(true));
  await expect(form.locator('.stamp-upload')).toContainText('圖案已載入');
  const icon = form.locator('.stamp-form-preview canvas.achievement-custom-icon');
  await expect.poll(() => icon.evaluate(canvas => {
    const ctx = canvas.getContext('2d');
    return [ctx.getImageData(0, 0, 1, 1).data[3], ctx.getImageData(12, 8, 1, 1).data[3]];
  })).toEqual([0, 255]);
  await form.getByLabel('顯示狀態').selectOption('published');
  await form.getByRole('button',{name:'儲存集章設定'}).click();
  await expect(form.getByRole('heading',{name:'編輯活動集章'})).toBeVisible();
  await expect(form.locator('.stamp-upload')).toContainText('已載入已儲存的圖案');
  await expect(hex).toHaveValue('#1e596a');
  await panel.getByRole('link',{name:'查看會員中心'}).click();
  await page.getByRole('tab',{name:'活動成果集章'}).click();
  const badge = page.locator('#member-achievements-panel').getByRole('button',{name:/透明圖案測試章/});
  await expect(badge.locator('canvas.achievement-custom-icon')).toBeVisible();
  expect(await badge.locator('.achievement-medal').evaluate(stamp => getComputedStyle(stamp).getPropertyValue('--stamp-core').trim())).toBe('#1e596a');
  await page.evaluate(() => { location.hash = 'admin'; });
  const row = panel.getByRole('button',{name:/透明圖案測試章/});
  await row.click();
  const remove = form.getByRole('button',{name:'刪除活動集章'});
  const prompt = page.waitForEvent('dialog');
  const cancelClick = remove.click();
  const confirm = await prompt;
  expect(confirm.message()).toContain('透明圖案測試章');
  expect(confirm.message()).toContain('這筆集章設定');
  await confirm.dismiss();
  await cancelClick;
  await expect(row).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await remove.click();
  await expect(panel).toContainText('已刪除預覽集章');
  await expect(row).toHaveCount(0);
  await panel.getByRole('link',{name:'查看會員中心'}).click();
  await page.getByRole('tab',{name:'活動成果集章'}).click();
  await expect(badge).toHaveCount(0);
  expect(outside).toEqual([]);
});
test('Pages global visual editor edits multiple views and preserves a draft', async ({page}) => {
  const api = [];
  page.on('request', request => { if (request.url().includes('/api/')) api.push(request.url()); });
  await page.goto('http://127.0.0.1:4174/VoteProof/?preview_identity=admin&preview_review=range#admin');
  await page.getByRole('button', {name:'全部案件', exact:true}).click();
  const form = page.locator('[data-review-filters]');
  await form.getByLabel('案件狀態').selectOption('approved');
  await form.getByRole('button', {name:'篩選', exact:true}).click();
  await page.getByRole('button', {name:'視覺編輯', exact:true}).click();
  const editor = page.getByRole('complementary', {name:'全站視覺編輯器'});
  const bar = page.getByRole('group', {name:'案件選取'});
  const range = bar.locator('[data-review-control="range"]');
  await expect(editor).toBeHidden();
  // Capture phase picks the real button instead of running the simulated review.
  await range.dispatchEvent('click');
  await expect(bar).toContainText('已選 0');
  await expect(range).toHaveAttribute('data-visual-chosen','');
  await editor.getByLabel('顯示文字').fill('選取本日可結案');
  const dock = await editor.boundingBox();
  const canvas = await page.locator('.app-shell').boundingBox();
  expect(canvas.x + canvas.width).toBeLessThanOrEqual(dock.x + 1);
  const categories = editor.getByRole('tablist',{name:'元件設定分類'});
  const tab = name => categories.getByRole('tab',{name,exact:true});
  await expect(tab('內容')).toHaveAttribute('aria-selected','true');
  await tab('內容').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab('尺寸')).toBeFocused();
  await expect(editor.getByRole('tabpanel')).toHaveCount(1);
  await expect(editor.getByLabel('顯示文字')).toBeHidden();
  const row = await categories.getByRole('tab').evaluateAll(tabs => tabs.map(tab => tab.offsetTop));
  expect(new Set(row).size).toBe(1);
  await editor.getByLabel('寬度（px）', {exact:true}).fill('172');
  await editor.getByLabel('高度（px）', {exact:true}).fill('52');
  await editor.getByLabel('圓角（px）').fill('26');
  await tab('外觀').click();
  await editor.getByLabel('背景色').fill('#255cc0');
  await tab('排列').click();
  const swap = editor.getByLabel('與同層元件互換');
  const loaded = await swap.locator('option').filter({hasText:'選取目前已載入案件'}).getAttribute('value');
  await swap.selectOption(loaded);
  await expect(bar.locator('button:visible').first()).toHaveText('選取本日可結案');
  await expect(range).toHaveCSS('width','172px');
  await expect(range).toHaveCSS('height','52px');
  await expect(range).toHaveCSS('border-radius','26px');
  await expect(range).toHaveCSS('background-color','rgb(37, 92, 192)');
  await editor.getByRole('button',{name:'返回', exact:true}).click();
  await expect(bar.locator('button:visible').last()).toHaveText('選取本日可結案');
  await editor.getByRole('button',{name:'重做', exact:true}).click();
  await expect(bar.locator('button:visible').first()).toHaveText('選取本日可結案');

  await editor.getByRole('button',{name:'操作網頁'}).click();
  await range.dispatchEvent('click');
  await expect(bar).toContainText('範圍內已選 26 件');
  await page.evaluate(() => {location.hash = 'lookup';});
  const title = page.locator('#lookup-title');
  await expect(title).toBeVisible();
  await editor.getByRole('button',{name:'點選元件'}).click();
  await title.dispatchEvent('click');
  await tab('內容').click();
  await editor.getByLabel('顯示文字').fill('查詢投票證明');
  await expect(title).toHaveText('查詢投票證明');
  await editor.getByRole('button',{name:'換邊'}).click();
  await expect(editor).toHaveAttribute('data-visual-opposite','');
  await editor.getByRole('button',{name:'儲存草稿'}).click();
  await expect(editor.getByRole('heading',{name:'檢視變更'})).toBeVisible();
  await expect(editor.locator('[data-visual-changes]')).toContainText('查詢投票證明');
  await expect(editor.locator('[data-visual-changes]')).toContainText('172px');
  await expect(editor.locator('[data-visual-changes]')).toContainText('排列順序');
  await editor.getByText('更新共享 UI 預覽',{exact:true}).click();
  await expect(editor.getByRole('link',{name:/開啟 GitHub 上傳頁/})).toHaveAttribute('href',
    'https://github.com/i-dle-melon/VoteProof/upload/codex/storage-cold-v1/ui/preview-changes');
  const downloading = page.waitForEvent('download');
  await editor.getByRole('button',{name:'下載變更檔'}).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^ui-\d{8}-[a-f\d-]+\.json$/);
  const packet = JSON.parse(await readFile(await download.path(),'utf8'));
  const published = applyChanges(emptyDesign(),packet);
  expect(published.edits['#lookup-title'].text['0']).toEqual('查詢投票證明');
  // A separate visitor sees the reviewed design without a local draft.
  const visitor = await page.context().browser().newPage();
  try {
    await visitor.route('**/js/preview-shared-design.js', route => route.fulfill({
      contentType:'application/javascript',
      body:'export const sequence=1; export const releaseSource={}; export const sharedDesign=' + JSON.stringify(published)
    }));
    await visitor.goto('http://127.0.0.1:4174/VoteProof/#lookup');
    await expect(visitor.locator('#lookup-title')).toHaveText('查詢投票證明');
  } finally {
    await visitor.close();
  }
  await page.reload();
  await expect(title).toHaveText('查詢投票證明');
  await page.evaluate(() => {location.hash = 'admin';});
  await page.getByRole('button', {name:'全部案件', exact:true}).click();
  await expect(bar.locator('button:visible').first()).toHaveText('選取本日可結案');
  expect(api).toEqual([]);
});

test('Pages formal release ZIP contains only changed source files and rejects stale originals', async ({page}) => {
  await page.goto('http://127.0.0.1:4174/VoteProof/#lookup');
  await page.getByRole('button',{name:'視覺編輯',exact:true}).click();
  await page.locator('#lookup-title').click();
  const editor = page.getByRole('complementary',{name:'全站視覺編輯器'});
  await editor.getByLabel('顯示文字').fill('查詢活動案件');
  await editor.getByRole('button',{name:'儲存草稿',exact:true}).click();
  await editor.getByText('匯出正式發布包',{exact:true}).click();
  const input = editor.locator('[data-visual-release-html]');
  const zipButton = editor.getByRole('button',{name:'下載正式發布 ZIP'});
  await input.setInputFiles({name:'index.html',mimeType:'text/html',buffer:Buffer.from('<h1>old</h1>')});
  await zipButton.click();
  await expect(editor.locator('[data-visual-release-status]')).toContainText('預覽版本不同');
  await input.setInputFiles('public/index.html');
  const ready = page.waitForEvent('download');
  await zipButton.click();
  const archive = await ready;
  const files = unzipSync(await readFile(await archive.path()));
  expect(Object.keys(files)).toEqual(['RELEASE-GUIDE.md','replacement/public/index.html']);
  const original = await readFile('public/index.html','utf8');
  expect(strFromU8(files['replacement/public/index.html'])).toBe(original.replace('tabindex="-1">案件查詢</h1>','tabindex="-1">查詢活動案件</h1>'));
  const guide = strFromU8(files['RELEASE-GUIDE.md']);
  expect(guide).toContain('public/index.html');
  expect(guide).toContain('approved_sha');
  expect(guide).not.toContain('public/css/app.css');
});

test('Pages editor long press swaps buttons and one undo restores a slider drag', async ({page}, testInfo) => {
  await page.goto('http://127.0.0.1:4174/VoteProof/?preview_identity=admin#admin');
  await page.getByRole('button', {name:'視覺編輯', exact:true}).click();
  const source = page.getByRole('button', {name:'相簿快速初審', exact:true});
  const target = page.getByRole('button', {name:'詳細審核', exact:true});
  await source.scrollIntoViewIfNeeded();
  const center = async locator => {
    const {x,y,width,height} = await locator.boundingBox();
    return [x + width / 2, y + height / 2];
  };
  const first = await center(source);
  const second = await center(target);
  const touch = testInfo.project.name === 'android-chrome' ? await page.context().newCDPSession(page) : null;
  if (touch) {
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:first[0],y:first[1]}]});
  } else {
    await page.mouse.move(...first);
    await page.mouse.down();
  }
  await expect(source).toHaveAttribute('data-visual-dragging','');
  const moveTo = async ([x,y]) => {
    if (touch) await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y}]});
    else await page.mouse.move(x,y,{steps:5});
  };
  const targetPrecedes = () => target.evaluate(el => el.nextElementSibling?.textContent.includes('相簿快速初審'));
  await moveTo(second);
  await expect(target).toHaveAttribute('data-visual-drop','');
  expect(await targetPrecedes()).toBe(true);
  // Wait with the pointer held until the target visibly occupies the old source slot.
  await expect.poll(async () => (await center(target))[0]).toBeLessThan((first[0] + second[0]) / 2);
  await moveTo(first);
  await expect(target).not.toHaveAttribute('data-visual-drop','');
  expect(await targetPrecedes()).toBe(false);
  await moveTo(second);
  await expect(target).toHaveAttribute('data-visual-drop','');
  if (touch) await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  else await page.mouse.up();
  expect(await targetPrecedes()).toBe(true);
  await page.keyboard.press('Control+z');
  expect(await targetPrecedes()).toBe(false);
  await page.keyboard.press('Control+y');
  expect(await targetPrecedes()).toBe(true);
  const editor = page.getByRole('complementary',{name:'全站視覺編輯器'});
  const divider = editor.getByRole('separator',{name:'調整設定面板寬度'});
  const before = await editor.boundingBox();
  await divider.focus();
  await page.keyboard.press('ArrowLeft');
  expect((await editor.boundingBox()).width).toBeGreaterThan(before.width);
  await editor.getByRole('tab',{name:'尺寸',exact:true}).click();
  const slider = editor.getByRole('slider',{name:'圓角滑桿',exact:true});
  const original = await source.evaluate(el => el.style.borderRadius);
  await slider.scrollIntoViewIfNeeded();
  const pos = await slider.boundingBox();
  await page.mouse.move(pos.x + 10, pos.y + pos.height / 2);
  await page.mouse.down();
  await page.mouse.move(pos.x + pos.width / 2, pos.y + pos.height / 2, {steps:6});
  await page.mouse.up();
  const radius = await slider.inputValue();
  await expect(source).toHaveCSS('border-radius', radius + 'px');
  await page.keyboard.press('Control+z');
  expect(await source.evaluate(el => el.style.borderRadius)).toBe(original);
  await page.keyboard.press('Control+y');
  await expect(source).toHaveCSS('border-radius', radius + 'px');
  await editor.getByRole('button',{name:'關閉',exact:true}).click();
  await expect(editor).toBeHidden();
  expect(await page.locator('body').evaluate(el => getComputedStyle(el).marginRight)).toBe('0px');
});
