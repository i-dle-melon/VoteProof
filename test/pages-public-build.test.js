import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { buildReleaseFiles, markReleaseSource } from "../scripts/lib/pages-preview-release.js";
import {
  buildPagesPreview,
  removeElement,
  removeMatchingElements,
} from "../scripts/build-pages-preview.mjs";
test("balanced HTML helpers fail closed without removing neighboring layout", () => {
  assert.equal(
    removeElement(
      '<main><section id="private"><section>inside</section></section><p>next</p></main>',
      "private",
    ),
    "<main><p>next</p></main>",
  );
  assert.throws(() => removeElement("<main/>", "missing"));
  assert.equal(
    removeMatchingElements(
      '<nav><a href="#home">home</a><a href="#security">private</a></nav>',
      /^<a\b[^>]*href="#security"/,
    ),
    '<nav><a href="#home">home</a></nav>',
  );
});
test("release replaces only source files changed by the selected draft", () => {
  const html = '<!doctype html><html><head><meta name="unrelated" content="original"></head><body><div><button id="first"> First <b>child</b></button> <button>Second</button></div></body></html>';
  const at = fragment => String(html.indexOf(fragment));
  const css = 'body { color: black; }\n';
  assert.match(markReleaseSource(html), /<button id="first" data-vp-release-source="\d+"> First/);
  const first = {group:'edits',source:at('<button id='),label:'First',text:[],styles:[{property:'width',after:172}]};
  const cssOnly = buildReleaseFiles(html,css,[first],value => value);
  assert.deepEqual(Object.keys(cssOnly.files),['public/css/app.css']);
  assert.match(cssOnly.files['public/css/app.css'], /#first \{\n  width: 172px;/);
  const edits = [
    {...first,text:[{index:0,original:'First',after:'X < Y & Z'}]},
    {group:'orders',source:at('<div>'),label:'Button group',initial:[at('<button id='),at('<button>')],current:[at('<button>'),at('<button id=')]},
    {group:'edits',source:undefined,label:'Dynamic row',text:[],styles:[]},
  ];
  const both = buildReleaseFiles(html,css,edits,value => value);
  assert.match(both.files['public/index.html'], /<button>Second<\/button> <button id="first"> X &lt; Y &amp; Z <b>child<\/b>/);
  assert.match(both.files['public/index.html'], /<meta name="unrelated" content="original">/);
  assert.equal(both.skipped.length,1);
  assert.match(both.skipped[0],/Dynamic row/);
});
test("isolated artifact shares actual UI sources and contains only build-only fixture transports", async () => {
  const before = await readFile("public/index.html", "utf8"),
    out = await buildPagesPreview(resolve(".wrangler/pages-preview"));
  const html = await readFile(resolve(out, "index.html"), "utf8");
  // Link the generated adapters with the shared app, not only the production
  // entry graph. A missing shim export must fail Build before 77 UI timeouts.
  await build({entryPoints:[resolve(out,"js/app.js")],bundle:true,write:false,
    platform:"browser",format:"esm",logLevel:"silent"});
  for (const view of ["home", "member", "security", "admin", "achievements"])
    assert.match(html, new RegExp('id="view-' + view + '"'));
  assert.match(html, /UI PREVIEW · 非正式網站/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.doesNotMatch(html, /turnstile-site-key/);
  assert.doesNotMatch(before, /ui-preview-banner|data-preview-control|voteproof-preview/);
  for (const file of [
    "member.js",
    "admin.js", "admin-proof-thumbnails.js", "admin-member-contact.js",
    "admin-api.js",
    "ui-system.js",
    "leaderboard-ui.js", "campaign-collection.js", "activity-stamp-editor.js", "activity-stamp-art.js", "vote-date.js",
    "campaign-guidance.js", "announcements.js",
    "tier-artwork.js",
    "admin-export.js",
    "export-format.js",
    "export-worker.js",
    "zip-store.js",
  ])
    assert.equal(
      await readFile(resolve(out, "js", file), "utf8"),
      await readFile(resolve("public/js", file), "utf8"),
    );
  assert.ok(
    (await readFile(resolve(out, "css/app.css"), "utf8")).startsWith(
      await readFile("public/css/app.css", "utf8"),
    ),
  );
  assert.ok((await readdir(resolve(out, "assets/tiers"))).length === 8);
  assert.match(await readFile(resolve(out, "js/member-api.js"), "utf8"), /Build-only transport/);
  assert.doesNotMatch(
    await readFile(resolve(out, "js/member-api.js"), "utf8"),
    /fetch\(|credentials:|csrf_token/,
  );
  const fixture = await readFile(resolve(out, "js/preview-fixtures.js"), "utf8");
  assert.doesNotMatch(
    fixture,
    /csrf_token|query_key|recovery_codes|otpauth_uri|authorize_url|SUPABASE_|AUTH_SECRET/,
  );
  assert.match(fixture, /PREVIEW-MEMBER/);
  assert.match(fixture, /preview-stamps\.js/);
  assert.ok((await readFile(resolve(out, "assets/mama-stamp-wordmark.png"))).length > 0);
  assert.deepEqual(await readFile(resolve(out, "assets/stamp-laurel-reference.png")), await readFile("public/assets/stamp-laurel-reference.png"));
  await assert.rejects(readFile("public/js/preview-stamp-editor.js"));
  assert.match(fixture, /method\s*!==\s*['"]GET['"]/);
  assert.match(await readFile("public/js/preview.js", "utf8"), /PREVIEW = false/);
  assert.doesNotMatch(
    await readFile("public/js/member-api.js", "utf8"),
    /exportSample|previewPicture/,
  );
  assert.match(await readFile(resolve(out, "js/member-api.js"), "utf8"), /exportSample/);
  const exports = await readFile(resolve(out, "js/preview-exports.js"), "utf8");
  assert.match(exports, /BUILD-ONLY/);
  assert.doesNotMatch(exports, /fetch\(|object_key|csrf_token|query_key|credentials|PROOFS_BUCKET/);
  await assert.rejects(readFile("public/js/preview-fixtures.js"));
  assert.equal(await readFile("public/index.html", "utf8"), before);
});

test('shared preview packets combine independent changes, detect conflicts and undo a published edit', async () => {
  const {applyChanges, differences, emptyDesign} = await import('../scripts/lib/pages-preview-design.js');
  const first = {edits:{'#lookup-title':{style:{width:220},text:{0:'查詢'}}},orders:{}};
  const packet = {version:1, changes:differences(emptyDesign(),first)};
  const merged = applyChanges(emptyDesign(),packet);
  assert.deepEqual(merged,first);
  assert.deepEqual(applyChanges(merged,packet),first);
  const other = {edits:{'#home-title':{style:{},text:{0:'活動'}}},orders:{}};
  const both = applyChanges(merged,{version:1,changes:differences(emptyDesign(),other)});
  assert.ok(both.edits['#home-title'] && both.edits['#lookup-title']);
  const conflict = structuredClone(packet);
  conflict.changes[0].after.style.width = 180;
  assert.throws(() => applyChanges(merged,conflict),/其他變更/);
  assert.deepEqual(applyChanges(merged,{version:1,changes:differences(first,emptyDesign())}),emptyDesign());
  conflict.changes[0].after.style.width = '200%';
  assert.throws(() => applyChanges(emptyDesign(),conflict),/格式不符/);
});
