// Real-browser recognition, geometry and listbox contract. Run after review/seed.cjs
// (or another fixture that saves one single, one bulk and one rejected Run).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const ENGINE = process.env.E2E_ENGINE, E = process.env.E2E_EVIDENCE;
const KZ = `(await import('/store/instance.js')).appStore`;
const LONG = 'portrait-studio-session-2026-11-18-golden-hour-backlit-subject-final-retouch-v3-upscaled-4x.png';
const OTHER = 'landscape_mountain_lake_reflection_dawn_mist_panorama_stitched_12_frames_export.png';
const clone = value => JSON.parse(JSON.stringify(value));
(async () => {
  const page = await CDP.launch(19474, { windowSize: '1600,1000' });
  const errors = await collectPageErrors(page);
  const evaluate = expression => page.evaluate(`(async()=>(${expression}))()`);
  const settle = () => page.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,150))))');
  const shot = async name => {
    await settle();
    await page.poll(`[...document.querySelectorAll('.vh-menu img')].filter(i=>i.checkVisibility()).every(i=>i.complete)`, 15000).catch(() => {});
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${E}/${name}.png`, Buffer.from(data, 'base64'));
    const selectors = { menu: '.vh-menu:popover-open', header: '.vz-header',
      ...(name === 'few-runs-open' ? { catalogue: '.vz-catalogue', editor: '.vz-sliders', summary: '.vz-right', gallery: '#grid', workspace: '#workspace', chrome: '#chrome' } : {}) };
    const regions = await page.evaluate(`(()=>{const out=[];for(const [name,selector] of Object.entries(${JSON.stringify(selectors)})){const e=document.querySelector(selector);if(!e)continue;const r=e.getBoundingClientRect(),x=Math.max(0,r.left),y=Math.max(0,r.top),width=Math.min(innerWidth,r.right)-x,height=Math.min(innerHeight,r.bottom)-y;if(width>0&&height>0)out.push({name,clip:{x,y,width,height,scale:2}})}return out})()`);
    fs.mkdirSync(`${E}/review/${name}`, { recursive: true });
    for (const region of regions) { const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: region.clip }); fs.writeFileSync(`${E}/review/${name}/${region.name}.png`, Buffer.from(data, 'base64')); }
  };
  const press = async (key, modifiers = 0) => {
    const vk = { Tab: 9, Enter: 13, Escape: 27, ' ': 32, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35 }[key];
    for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key,
      modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
    await settle();
  };
  const viewport = (width, height) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const open = async () => { await page.clickAt('.vh-trigger'); await page.poll('document.querySelector(".vh-menu")?.matches(":popover-open")'); await settle(); };
  const close = async () => { await page.clickAt('.vh-trigger'); await page.poll('!document.querySelector(".vh-menu")'); };
  const closeDialog = async () => {
    await evaluate(`(${KZ}.handles.invoke('variations.close'),true)`); await settle();
    if (await page.evaluate('!!document.querySelector(".vz-discard")')) await page.clickAt('.vz-discard-confirm');
    await page.poll('!document.querySelector(".vz-panel")');
  };
  const dialog = async (bulk = false) => {
    const names = bulk ? [LONG, OTHER] : ['flux-controlnet.png'];
    for (const name of names) await evaluate(`fetch('/api/collections/fake/entries/${encodeURIComponent(name)}/bytes')`);
    await evaluate(`${KZ}.handles.invoke('variations.open',${JSON.stringify(bulk ? { ids: names.map(n => 'fake:' + n), bulk: true } : { id: 'fake:' + names[0] })})`);
    await page.poll('document.querySelectorAll(".vz-catalogue-row").length>0', 20000);
  };
  try {
    await viewport(1280, 800); await page.goto(ENGINE + '/#fake#flux-controlnet.png');
    await page.poll('!!document.querySelector(".card .variations")', 20000);
    const saved = await evaluate(`fetch('/api/features/variations/history').then(r=>r.json())`);
    const single = saved.items.find(i => i.outcome === 'submitted' && i.summary.targets.length === 1);
    const bulk = saved.items.find(i => i.summary.targets.length === 2);
    const refused = saved.items.find(i => i.outcome === 'rejected');
    assert(single && bulk && refused, 'seed single, bulk and refused fixtures first');
    assert.equal(refused.summary.error, null, 'aggregate editor result must not duplicate saved target causes');
    assert.equal(refused.summary.problems.length, 1, JSON.stringify(refused.summary));
    let items = [clone(refused), clone(bulk), clone(single)], fail = false, delay = 0, more = false, holdRecall = false, heldRecall = null;
    // Same-minute runs must show seconds even when their changed values coincide.
    const stamp = new Date(); stamp.setHours(19, 15, 20, 0);
    items.forEach((item, i) => { item.createdAt = stamp.getTime() + i * 11000; });
    page.ws.addEventListener('message', async event => {
      const message = JSON.parse(event.data); if (message.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = message.params;
      try {
      if (holdRecall && new URL(request.url).pathname.endsWith('/open')) { heldRecall = requestId; return; }
      if (new URL(request.url).pathname !== '/api/features/variations/history') { await page.send('Fetch.continueRequest', { requestId }); return; }
      if (delay) await new Promise(r => setTimeout(r, delay));
      const body = fail ? { error: 'History store unavailable (database is locked).' }
        : { format: 1, items: request.url.includes('before=') ? [] : items, nextCursor: more && !request.url.includes('before=') ? btoa(JSON.stringify({ at: 1, id: 'x' })) : null };
      await page.send('Fetch.fulfillRequest', { requestId, responseCode: fail ? 500 : 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
      } catch (error) {
        // Closing a popup aborts its pending list read. Chromium retires that
        // interception ID; it is not an application error or a failed assertion.
        if (!/Invalid InterceptionId|CDP.*closed|websocket.*closed/i.test(error.message)) errors.push(String(error));
      }
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/features/variations/history', requestStage: 'Request' }, { urlPattern: '*/api/features/variations/history\\?*', requestStage: 'Request' }, { urlPattern: '*/api/features/variations/history/*/open', requestStage: 'Request' }] });
    await dialog();
    const few = clone(items);
    items = []; await open(); await page.poll('document.querySelector(".vh-menu-list").textContent.includes("No saved runs yet")'); await shot('empty-open'); await close();
    items = [few[2]]; await open(); await page.poll('document.querySelector(".vh-menu-heading").textContent.endsWith("1 run")'); await close();
    items = few; await open(); await page.poll('document.querySelectorAll(".vh-menu [role=option]").length===3');
    const facts = await page.evaluate(`(()=>{const l=document.querySelector('[role=listbox]'),t=document.querySelector('.vh-trigger');return {
      role:l.getAttribute('role'),name:document.getElementById(l.getAttribute('aria-labelledby')).textContent,
      popup:t.getAttribute('aria-haspopup'),controls:t.getAttribute('aria-controls')===l.id,focused:document.activeElement===l,
      stops:l.querySelectorAll('button,a,input,[tabindex]').length,live:l.querySelectorAll('[role=status],[aria-live]').length,
      options:[...l.querySelectorAll('[role=option]')].map(o=>({name:o.getAttribute('aria-label'),height:o.getBoundingClientRect().height,text:o.innerText}))}})()`);
    assert.equal(facts.name, 'Saved runs'); assert.equal(facts.popup, 'listbox'); assert(facts.controls && facts.focused);
    assert.equal(facts.stops, 0); assert.equal(facts.live, 0);
    assert(facts.options.every(o => o.height >= 52 && o.height <= 56 && !/Inspect|Archive:|confirmed|saved Run failed/.test(o.text)));
    assert(facts.options.every(o => /19:15|7:15/.test(o.name) && /\d{1,2}:\d\d:\d\d/.test(o.name)));
    assert(facts.options[0].name.includes('Not queued')); assert(facts.options[1].name.includes(LONG));
    assert(facts.options[1].text.includes('+1')); assert(facts.options[1].text.includes('12 queued'));
    const ax = await page.send('Accessibility.getFullAXTree');
    const options = ax.nodes.filter(n => !n.ignored && n.role?.value === 'option' && n.name?.value.includes('.png'));
    assert.equal(options.length, 3); assert(options.every(n => n.name?.value.includes('.png')));
    fs.writeFileSync(E + '/ax.json', JSON.stringify(ax, null, 1)); await shot('few-runs-open');
    const active = () => page.evaluate('document.querySelector("[role=listbox]").getAttribute("aria-activedescendant")');
    const first = await active(); await press('ArrowDown'); assert.notEqual(await active(), first);
    await press('End'); assert((await active()).endsWith('-2')); await press('Home'); assert.equal(await active(), first);
    await shot('keyboard-focus-first-row'); await press('Escape');
    assert.equal(await page.evaluate('document.activeElement.classList.contains("vh-trigger")'), true); await shot('keyboard-focus-trigger');
    await press('ArrowDown'); await press('Tab'); assert.equal(await page.evaluate('!!document.querySelector(".vh-menu")'), false);
    assert.equal(await page.evaluate('!!document.activeElement.closest(".vz-run-on")'), true);
    await open(); await press('Tab', 8); assert.equal(await page.evaluate('!!document.querySelector(".vh-menu")'), false);
    assert.equal(await page.evaluate('document.activeElement.classList.contains("vh-trigger")'), true);
    await open(); await press('End'); await press('Enter'); await page.poll('!document.querySelector(".vh-menu")');
    assert.equal(await page.evaluate('document.querySelector(".vz-prefix").value'), 'history_');
    assert((await page.evaluate('document.querySelector(".vh-trigger").textContent')).includes('flux-controlnet.png'));
    await shot('recalled-caption'); await open();
    assert.equal(await page.evaluate('document.querySelectorAll(".vh-menu [aria-selected=true]").length'), 1); await shot('current-run-selected');
    await page.clickAt('.vh-menu [aria-selected=true] .vz-thumbnail'); await page.poll('!document.querySelector(".vh-menu")');
    assert.equal(await page.evaluate('document.querySelector("[data-param-key=\\"9.denoise\\"] .vz-value-field input").value'), '0.9');
    await closeDialog();
    await dialog();
    console.log('content, AX, keyboard, recall and selected state passed');
    holdRecall = true; await open(); await page.clickAt('.vh-menu [role=option]');
    await page.poll('!!document.querySelector(".vh-menu .vh-option-outcome .vz-submit-spinner")');
    assert(heldRecall, 'recall reached its real transport');
    await page.clickAt('.vh-menu [role=option]:last-child');
    await page.poll('!!document.querySelector(".vh-menu-status .vh-status")');
    assert.equal(await page.evaluate('document.querySelectorAll(".vh-menu [aria-disabled=true],.vh-menu [disabled]").length'), 0);
    await shot('pending-recall-notice'); holdRecall = false; await page.send('Fetch.continueRequest', { requestId: heldRecall });
    await page.poll('!document.querySelector(".vh-menu")'); await closeDialog(); await dialog();
    items = [clone(bulk), clone(refused), clone(single), clone(single)];
    items[0].outcome = 'partial'; items[0].summary.effects.confirmed = 6; items[0].summary.effects.unsent = 6;
    items[2].outcome = 'uncertain'; items[2].summary.effects = { confirmed: 0, unknown: 1 };
    items[3].outcome = 'interrupted'; items[3].captureState = 'interrupted'; items[3].summary.effects = null;
    await open(); await page.poll('document.querySelectorAll(".vh-menu [role=option]").length===4');
    assert((await page.evaluate('document.querySelector(".vh-menu-list").innerText')).includes('6 of 12 queued'));
    await shot('errors-partial-rejected'); await shot('errors-uncertain-interrupted'); await close();
    items = [clone(bulk), clone(single), clone(bulk)]; items[1].summary.targets = [LONG];
    items[2].id = '00000000-0000-4000-8000-000000000000';
    items[1].summary.parameters = [{ id: 'prefix', label: 'Prefix', kind: 'value', value: 'portrait_retouch_batch_final_selection_for_client_review_' },
      { id: '6.text', label: 'CLIPTextEncode #6 · text', kind: 'texts', value: 'a cinematic portrait standing in tall grass at golden hour, backlit, shallow depth of field' },
      { id: '9.denoise', label: 'BasicScheduler #9 · denoise', kind: 'numeric', value: '0.35 to 0.65, step 0.05' },
      { id: '9.steps', label: 'BasicScheduler #9 · steps', kind: 'numeric', value: '30' },
      { id: '43.image', label: 'LoadImage #43 · image', kind: 'images', count: 2 },
      { id: '3.sampler_name', label: 'KSampler #3 · sampler_name', kind: 'enums', value: 'euler; euler_ancestral; dpmpp_2m; dpmpp_2m_sde; uni_pc' }];
    await open(); await page.poll('document.querySelector(".vh-changes-more")?.textContent.includes("more")');
    await page.poll('!!document.querySelector(".vh-menu .vz-thumbnail-placeholder svg path")');
    assert.equal(await page.evaluate(`(()=>{const p=document.querySelector('.vh-menu .vz-thumbnail-placeholder').getBoundingClientRect();return p.width===40&&p.height===40})()`), true);
    assert.equal(await page.evaluate(`[...document.querySelectorAll('.vh-menu .vh-change-label')].every(l=>l.scrollWidth<=l.clientWidth)`), true);
    await shot('long-names');
    console.log('long names and overflow passed');
    await close(); items = Array.from({ length: 34 }, (_, i) => { const a = clone(few[i % 3]); a.createdAt = stamp.getTime() - i * 3.7 * 3600e3 - (i > 28 ? 400 * 86400e3 : 0); return a; }); more = true;
    await open(); await page.poll('document.querySelectorAll(".vh-menu [role=option]").length===34'); await shot('many-runs-top');
    const older = await page.evaluate(`(()=>{const b=document.querySelector('.vh-menu .vh-more'),s=getComputedStyle(b);return {top:s.paddingTop,bottom:s.paddingBottom,radius:s.borderRadius,width:b.getBoundingClientRect().width,menu:document.querySelector('.vh-menu').clientWidth}})()`);
    assert.equal(older.top, '10px'); assert.equal(older.bottom, '10px'); assert.equal(older.radius, '0px'); assert(Math.abs(older.width - older.menu) < 1);
    const visible = await page.evaluate(`(()=>{const l=document.querySelector('[role=listbox]'),b=l.getBoundingClientRect();return [...l.querySelectorAll('[role=option]')].filter(o=>{const r=o.getBoundingClientRect();return r.top>=b.top&&r.bottom<=b.bottom}).length})()`);
    assert(visible >= 9, 'dense picker shows at least nine whole rows including day headers: ' + visible);
    await page.evaluate('document.querySelector(".vh-menu-list").scrollTop=99999'); await shot('many-runs-bottom-older-year');
    assert((await page.evaluate('document.querySelector(".vh-menu-list").innerText')).includes('2025'));
    console.log('many runs and older-year headers passed');
    await close(); fail = true; await open(); await page.poll('!!document.querySelector(".vh-menu-status .vh-error")');
    assert.equal(await page.evaluate('document.querySelector(".vh-menu-list").contains(document.querySelector(".vh-menu-status .vh-error"))'), false);
    await shot('list-error-fixed-band'); fail = false; await page.clickAt('.vh-menu-status .btn'); await page.poll('!document.querySelector(".vh-menu-status .vh-error")'); await close();
    delay = 1200; await open(); await page.poll('!!document.querySelector(".vh-menu-status .vh-status")'); await shot('loading-fixed-band'); delay = 0;
    await page.poll('!document.querySelector(".vh-menu-status .vh-status")'); await close(); more = false; items = few;
    await closeDialog();
    const geometry = [];
    for (const [width, height, name] of [[760, 700, 'narrow-760-open'], [1024, 768, 'medium-1024-open'], [1920, 1080, 'wide-1920-open']]) {
      await viewport(width, height); await dialog(); await open(); await page.poll('document.querySelectorAll(".vh-menu [role=option]").length===3'); await settle();
      const g = await page.evaluate(`(()=>{const t=document.querySelector('.vh-trigger').getBoundingClientRect(),m=document.querySelector('.vh-menu').getBoundingClientRect(),h=document.querySelector('.vh-menu-label').getBoundingClientRect();return {trigger:t.width,menu:m.width,right:m.right,viewport:innerWidth,titleHeight:h.height,overflow:document.querySelector('.vh-menu-list').scrollWidth>document.querySelector('.vh-menu-list').clientWidth}})()`);
      assert(g.menu >= g.trigger && g.menu >= 420 && g.right <= width - 3, JSON.stringify(g)); assert.equal(g.overflow, false); assert(g.titleHeight < 62, JSON.stringify(g));
      geometry.push(g); await shot(name); await close(); await closeDialog();
    }
    await viewport(1280, 800); await dialog(true); await open(); await shot('bulk-dialog-open'); await close(); await closeDialog();
    assert.deepEqual(errors, []);
    fs.writeFileSync(E + '/facts.json', JSON.stringify({ facts, visible, geometry }, null, 1));
    console.log('PASS: option content, keyboard/focus, AX names/roles, whole-row recall, selected caption, fixed error/loading bands, 34 runs, long names, outcomes, 760/1024/1920 geometry');
  } catch (error) {
    await shot('failure').catch(() => {}); fs.writeFileSync(E + '/failure.json', JSON.stringify({ errors, text: await page.evaluate('document.body.innerText').catch(() => '') })); throw error;
  } finally { await page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
