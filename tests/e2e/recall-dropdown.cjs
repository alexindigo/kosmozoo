// Real-browser recognition, geometry and listbox contract, using real saved Runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount } = require('./variation-add-helpers.cjs');
const { openImageAdd } = require('./image-picker-helpers.cjs');
const ENGINE = process.env.E2E_ENGINE, E = process.env.E2E_EVIDENCE;
const FAKE = process.env.E2E_FAKE;
const DESTINATION = 'acropolis';
const LONG_SOURCE = 'remote-render-source-archived-before-the-historical-production-farm-was-decommissioned';
const KZ = `(await import('/store/instance.js')).appStore`;
const LONG = 'portrait-studio-session-2026-11-18-golden-hour-backlit-subject-final-retouch-v3-upscaled-4x.png';
const OTHER = 'landscape_mountain_lake_reflection_dawn_mist_panorama_stitched_12_frames_export.png';
const CLEANUP = "Cleanup couldn't be confirmed. Kosmozoo will retry automatically. Your jobs are unaffected.";
const clone = value => JSON.parse(JSON.stringify(value));
function oldestFixtureYear(items) { return String(new Date(Math.min(...items.map(item => item.createdAt))).getFullYear()); }
module.exports = { oldestFixtureYear };
if (require.main === module) (async () => {
  const page = await CDP.launch(19474, { windowSize: '1600,1000' });
  const errors = await collectPageErrors(page);
  const evaluate = expression => page.evaluate(`(async()=>(${expression}))()`);
  const settle = () => page.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,150))))');
  const shot = async name => {
    await settle();
    await page.poll(`[...document.querySelectorAll('.vh-menu img')].filter(i=>i.checkVisibility()).every(i=>i.complete)`, 15000).catch(() => {});
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${E}/${name}.png`, Buffer.from(data, 'base64'));
    const selectors = { menu: '.vh-menu:popover-open', header: '.vz-header', sources: '.vh-menu [role=listbox]',
      ...(name.startsWith('cleanup-') ? { status: '#statusStack', historyStatus: '.vh-menu-status', panel: '.vh-panel', catalogue: '.vz-catalogue', editor: '.vz-sliders', summary: '.vz-right', gallery: '#grid', workspace: '#workspace', chrome: '#chrome' } : {}),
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
  const history = '/api/features/variations/history';
  const post = async (base, path, body) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert(response.ok, `${path}: ${response.status} ${await response.text()}`);
  };
  const write = async (selector, value) => {
    await page.clickAt(selector); await page.evaluate('document.activeElement.select()');
    await page.send('Input.insertText', { text: value });
    await page.poll(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(value)}`);
  };
  const valueMode = id => page.clickAt(`[data-param-key="${id}"] .mode-switch button[title="Value"]`);
  const run = async count => {
    await settledCount(page, count);
    const result = await evaluate(`${KZ}.handles.invoke('variations.run')`);
    assert.equal(result.submitted, count, JSON.stringify(result));
    await closeDialog();
  };
  const seed = async () => {
    // A different source and loopback address using the same deterministic fake server.
    const info = await (await fetch(FAKE + '/api/object_info')).json();
    const probe = await (await fetch(ENGINE + '/api/features/variations/probe/fake%3Aflux-controlnet.png')).json();
    for (const node of probe.nodes) info[node.type] ??= { input: { required: {} } };
    await post(FAKE, '/__test/activity', { captureEnqueue: true, objectInfoByHost: { '127.0.0.2': info } });
    await post(ENGINE, '/api/collections', { name: DESTINATION, address: `127.0.0.2:${new URL(FAKE).port}` });
    await page.poll(`(async()=>!!${KZ}.state.hosts.${DESTINATION})()`);
    await dialog();
    await addParameter(page, '9.denoise'); await valueMode('9.denoise');
    await write('[data-param-key="9.denoise"] .vz-value-field input', '0.9'); await write('.vz-prefix', 'history_');
    await page.evaluate(`(()=>{const s=document.querySelector('.vz-run-on-select');s.value='${DESTINATION}';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await run(1);

    const graph = (denoise, steps) => ({ 43: { class_type: 'LoadImage', inputs: { image: 'canny.png' } }, 9: { class_type: 'BasicScheduler', inputs: { denoise, steps, image: ['43', 0] } }, 66: { class_type: 'SaveImage', inputs: { images: ['43', 0], filename_prefix: 'bulk' } } });
    await post(FAKE, '/__test/activity', { publish: [[LONG, .5, 20], [OTHER, .8, 25]].map(([name, denoise, steps]) => ({ name, fixture: 'flux-basic.png', width: 80, height: 60, graph: graph(denoise, steps) })) });
    await dialog(true);
    for (const id of ['9.denoise', '9.steps', '43.image']) await addParameter(page, id);
    await write('[data-param-key="9.denoise"] .vz-range-field:first-child input', '-0.1');
    await write('[data-param-key="9.denoise"] .vz-range-field:nth-child(2) input', '0.1');
    await write('[data-param-key="9.denoise"] .vz-row-inc-input', '0.1');
    await valueMode('9.steps'); await write('[data-param-key="9.steps"] .vz-value-field input', '30');
    await openImageAdd(page, '[data-image-id="43.image"]');
    await page.clickAt('[data-image-id="43.image"] .vz-current-image');
    await run(12);

    await post(FAKE, '/__test/activity', { captureEnqueue: false });
    await dialog(); await addParameter(page, '9.steps'); await valueMode('9.steps');
    await write('[data-param-key="9.steps"] .vz-value-field input', '28'); await write('.vz-suffix', '_retry');
    await settledCount(page, 1);
    const refused = await evaluate(`${KZ}.handles.invoke('variations.run')`);
    assert.equal(refused.submitted, 0, JSON.stringify(refused));
    await closeDialog();
  };
  const sourceGeometry = () => page.evaluate(`(()=>{
    const box=e=>{const {left,right,top,bottom,width}=e.getBoundingClientRect();return {left,right,top,bottom,width}};
    return [...document.querySelectorAll('.vh-menu [role=option]')].map(o=>{
      const source=o.querySelector('.vh-option-source'), filename=o.querySelector('.vh-filename'), time=o.querySelector('time');
      const tail=filename.lastElementChild, text=tail.firstChild, ext=document.createRange();
      ext.setStart(text,text.length-4); ext.setEnd(text,text.length);
      const tailBox=box(tail), extBox=box(ext);
      return {source:source && { ...box(source), text:source.textContent, title:source.title,
        clipped:source.scrollWidth>source.clientWidth, whiteSpace:getComputedStyle(source).whiteSpace },
        filename:box(filename), time:box(time), name:o.getAttribute('aria-label'), extensionFits:extBox.left>=tailBox.left && extBox.right<=box(filename).right};
    });
  })()`);
  try {
    await viewport(1280, 800); await page.goto(ENGINE + '/#fake#flux-controlnet.png');
    await page.poll('!!document.querySelector(".card .variations")', 20000);
    await seed();
    const saved = await (await fetch(ENGINE + history)).json();
    const single = saved.items.find(i => i.outcome === 'submitted' && i.summary.targets.length === 1);
    const bulk = saved.items.find(i => i.summary.targets.length === 2);
    const refused = saved.items.find(i => i.outcome === 'rejected');
    assert(single && bulk && refused, 'single, bulk and refused Runs were saved');
    assert.equal(refused.summary.error, null, 'aggregate editor result must not duplicate saved target causes');
    assert.equal(refused.summary.problems.length, 1, JSON.stringify(refused.summary));
    let items = [clone(refused), clone(bulk), clone(single)], fail = false, delay = 0, more = false, holdRecall = false, heldRecall = null;
    let loseCleanupReplies = false, holdCleanupReply = false, heldCleanup = null, watchRun = false;
    const leaseReplies = [], runRequests = [];
    // Same-minute runs must show seconds even when their changed values coincide.
    const stamp = new Date(); stamp.setHours(19, 15, 20, 0);
    items.forEach((item, i) => { item.createdAt = stamp.getTime() + i * 11000; });
    page.ws.addEventListener('message', async event => {
      const message = JSON.parse(event.data); if (message.method !== 'Fetch.requestPaused') return;
      const { requestId, request, responseStatusCode } = message.params;
      try {
      if (request.method === 'DELETE' && new URL(request.url).pathname.includes('/leases/')) {
        if (holdCleanupReply && !heldCleanup) { heldCleanup = { requestId, url: request.url, status: responseStatusCode }; return; }
        const lost = loseCleanupReplies;
        await page.send(lost ? 'Fetch.failRequest' : 'Fetch.continueRequest', { requestId, ...(lost ? { errorReason: 'ConnectionReset' } : {}) });
        leaseReplies.push({ url: request.url, lost, status: responseStatusCode });
        return;
      }
      if (holdRecall && new URL(request.url).pathname.endsWith('/open')) { heldRecall = requestId; return; }
      if (request.method !== 'GET' || new URL(request.url).pathname !== history) { await page.send('Fetch.continueRequest', { requestId }); return; }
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
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/features/variations/history', requestStage: 'Request' }, { urlPattern: '*/api/features/variations/history\\?*', requestStage: 'Request' }, { urlPattern: '*/api/features/variations/history/*/open', requestStage: 'Request' }, { urlPattern: '*/api/features/variations/history/*/leases/*', requestStage: 'Response' }] });
    await dialog();
    const detail = await (await fetch(`${ENGINE}${history}/${single.id}`)).json();
    assert.equal(detail.targets[0].host, 'fake');
    assert.equal(detail.destination.source, DESTINATION);
    assert.equal(await evaluate(`${KZ}.state.host()`), 'fake');
    assert.equal(await page.evaluate(`document.querySelector('.vz-run-on-select').value`), 'fake');
    const few = clone(items);
    items = []; await open(); await page.poll('document.querySelector(".vh-menu-list").textContent.includes("No saved runs yet")'); await shot('empty-open'); await close();
    items = [few[2]]; await open(); await page.poll('document.querySelector(".vh-menu-heading").textContent.endsWith("1 run")'); await close();
    let watching = true;
    const historyRequests = [];
    await page.send('Network.enable');
    page.ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method !== 'Network.requestWillBeSent') return;
      const { url, method } = message.params.request, path = new URL(url).pathname;
      if (watching && path.startsWith(history)) historyRequests.push(path);
      if (watchRun && (method === 'POST' && (path === history || path.startsWith(`${history}/`) || path === '/api/features/variations/run') ||
        method === 'DELETE' && path.startsWith(history) && path.includes('/leases/'))) runRequests.push({ method, path });
    });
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
    watching = false;
    assert(historyRequests.includes(history), JSON.stringify(historyRequests));
    assert(historyRequests.every(path => path === history || /\/resources\/target-0\/bytes$/.test(path)), JSON.stringify(historyRequests));
    const sources = await sourceGeometry();
    assert.deepEqual(sources.map(row => row.source?.text), ['fake', 'fake', DESTINATION]);
    assert.equal(sources[2].source.title, DESTINATION);
    assert(options.some(node => node.name.value.includes('flux-controlnet.png') && node.name.value.includes(DESTINATION)));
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
    items[1].summary.destinationSources = [LONG_SOURCE];
    items[2].id = '00000000-0000-4000-8000-000000000000';
    delete items[2].summary.destinationSources;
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
    await press('Tab');
    assert.equal(await page.evaluate('document.activeElement.classList.contains("vh-more")'), true);
    assert.equal(await page.evaluate('!!document.querySelector(".vh-menu")'), true);
    await press('Tab', 8);
    assert.equal(await page.evaluate('document.activeElement.classList.contains("vh-menu-list")'), true);
    await page.evaluate('document.querySelector(".vh-menu-list").scrollTop=99999'); await shot('many-runs-bottom-older-year');
    assert((await page.evaluate('document.querySelector(".vh-menu-list").innerText')).includes(oldestFixtureYear(items)));
    console.log('many runs and older-year headers passed');
    await close(); fail = true; await open(); await page.poll('!!document.querySelector(".vh-menu-status .vh-error")');
    assert.equal(await page.evaluate('document.querySelector(".vh-menu-list").contains(document.querySelector(".vh-menu-status .vh-error"))'), false);
    await press('Tab', 8);
    assert.equal(await page.evaluate('document.activeElement.closest(".vh-menu-status") !== null'), true);
    assert.equal(await page.evaluate('!!document.querySelector(".vh-menu")'), true);
    await press('Tab');
    assert.equal(await page.evaluate('document.activeElement.classList.contains("vh-menu-list")'), true);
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
    await viewport(760, 700); await dialog();
    items = [clone(refused), clone(bulk), clone(single)];
    items[0].summary.destinationSources = [];
    items[1].summary.destinationSources = [LONG_SOURCE];
    await open(); await page.poll('document.querySelectorAll(".vh-menu [role=option]").length===3');
    const narrow = await sourceGeometry();
    assert.deepEqual(narrow.map(row => row.source?.text), ['Host unknown', LONG_SOURCE, DESTINATION]);
    assert(narrow[1].source.clipped && narrow[1].source.title === LONG_SOURCE && narrow[1].name.includes(LONG_SOURCE));
    assert(narrow[1].extensionFits, 'the filename extension still fits beside a long source');
    assert(narrow.every(({ source, filename, time }) => source.whiteSpace === 'nowrap' && filename.width > 0 &&
      filename.right <= source.left && source.right <= time.left && Math.abs((filename.top + filename.bottom) - (source.top + source.bottom)) < 1));
    assert(narrow.every(row => row.time.right === narrow[0].time.right));
    await shot('narrow-source-pills'); await close(); await closeDialog(); items = few;
    await viewport(1280, 800); await dialog(true); await open(); await shot('bulk-dialog-open'); await close(); await closeDialog();
    const chipTexts = () => page.evaluate(`[...document.querySelectorAll('#statusStack .statuschip-message')].map(e => e.textContent)`);
    const isCleanup = /cleanup.*jobs are unaffected/i;
    const cleanupChips = async () => (await chipTexts()).filter(text => isCleanup.test(text));
    const band = selector => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    const retry = '.vh-menu-status .btn';
    const panelBand = '.vh-panel > [role=status]';
    const waitForReplies = async count => {
      for (let i = 0; i < 100 && leaseReplies.length < count; i++) await new Promise(r => setTimeout(r, 30));
      assert.equal(leaseReplies.length, count, JSON.stringify(leaseReplies)); await settle();
    };
    await page.poll(`document.querySelector('#statusStack .statuschip.error') === null`);
    await dialog(); await open(); await press('End'); await press('Enter');
    await page.poll('!document.querySelector(".vh-menu")');
    assert.equal(await page.evaluate('document.querySelector(".vz-prefix").value'), 'history_');
    const start = leaseReplies.length;
    loseCleanupReplies = true; await closeDialog(); await waitForReplies(start + 1);
    const firstWarning = await cleanupChips();
    await evaluate(`${KZ}.handles.invoke('workspace.select',{space:'variation-history'})`);
    await page.poll('document.querySelectorAll(".vh-panel .vh-entry").length===3 && !document.querySelector(".vh-panel .vh-status")');
    const panelWarning = await band(panelBand); await shot('cleanup-panel-warning');
    await dialog(); await open(); await page.poll(`!!document.querySelector('${retry}') && !document.querySelector('.vh-menu-status .vh-status')`);
    const menuWarning = await band('.vh-menu-status'); await shot('cleanup-warning');
    await page.clickAt(retry); await waitForReplies(start + 2);
    const repeatedWarning = await cleanupChips();
    const unrelated = await evaluate(`${KZ}.actions.status.error('Unrelated status for cleanup verification')`);
    loseCleanupReplies = false; await page.clickAt(retry); await waitForReplies(start + 3);
    await page.poll(`!document.querySelector('${retry}')`);
    const recovered = await cleanupChips(), recoveredBand = await band('.vh-menu-status');
    const unrelatedSurvives = (await chipTexts()).includes('Unrelated status for cleanup verification');
    await evaluate(`(${KZ}.actions.status.dismiss(${JSON.stringify(unrelated)}), true)`);
    await shot('cleanup-recovered');
    const replies = leaseReplies.slice(start);
    const cleanupFacts = { firstWarning, panelWarning, menuWarning, repeatedWarning, recovered, recoveredBand, unrelatedSurvives,
      sameLease: replies.every(r => r.url === replies[0].url), replies: replies.map(({ lost, status }) => ({ lost, status })) };
    fs.writeFileSync(E + '/cleanup-facts.json', JSON.stringify(cleanupFacts, null, 1));
    assert.deepEqual(cleanupFacts, { firstWarning: [CLEANUP], panelWarning: `${CLEANUP}\nRetry cleanup`,
      menuWarning: `${CLEANUP}\nRetry cleanup`, repeatedWarning: [CLEANUP], recovered: [], recoveredBand: '', unrelatedSurvives: true,
      sameLease: true, replies: [{ lost: true, status: 200 }, { lost: true, status: 200 }, { lost: false, status: 200 }] });
    await close(); await closeDialog();
    await page.poll('document.querySelectorAll(".vh-panel .vh-entry").length===3');
    assert.equal(await band(panelBand), '');

    // A stale original recall and its unused lease are independent outcomes.
    holdRecall = true; heldRecall = null;
    await evaluate(`(window.originalRecall = ${KZ}.handles.invoke('variations.history.open', {id:${JSON.stringify(single.id)}}).catch(error => ({error:error.message})), true)`);
    for (let i = 0; i < 100 && !heldRecall; i++) await new Promise(r => setTimeout(r, 30));
    assert(heldRecall, 'original recall reached the lease acquisition');
    await dialog();
    holdRecall = false; loseCleanupReplies = true;
    const originalStart = leaseReplies.length;
    await page.send('Fetch.continueRequest', { requestId: heldRecall });
    await waitForReplies(originalStart + 1);
    assert.deepEqual(await evaluate('window.originalRecall'), { status: 'stale' });
    assert.deepEqual(await cleanupChips(), [CLEANUP]);
    loseCleanupReplies = false; await page.poll('!!document.querySelector(".vz-panel")'); await closeDialog();
    // Exercise native keyboard activation in the workspace, in addition to
    // pointer activation in the dropdown above.
    await page.evaluate(`document.querySelector('${panelBand} .btn').focus()`);
    await press('Enter'); await waitForReplies(originalStart + 2);
    assert.deepEqual(await cleanupChips(), []);
    assert.equal(await band(panelBand), '');
    assert((await chipTexts()).some(text => /session changed|editor changed/i.test(text)), 'stale original recall feedback survives cleanup');

    // Lose one real DELETE acknowledgment, then hold its retry at the response
    // boundary. Only the next trusted Run click may trigger that retry.
    await dialog(); await open(); await press('End'); await press('Enter');
    await page.poll('!document.querySelector(".vh-menu")');
    const autoStart = leaseReplies.length;
    loseCleanupReplies = true; await closeDialog(); await waitForReplies(autoStart + 1);
    loseCleanupReplies = false;
    await post(FAKE, '/__test/activity', { captureEnqueue: true });
    await dialog(); await open(); await press('End'); await press('Enter');
    await page.poll('!document.querySelector(".vh-menu")');
    assert((await page.evaluate('document.querySelector(".vh-trigger").textContent')).includes('flux-controlnet.png'));
    await settledCount(page, 1);
    assert.equal(leaseReplies.length, autoStart + 1, 'opening/recalling alone did not retry cleanup');
    const beforeRun = await (await fetch(ENGINE + history)).json();
    watchRun = true; holdCleanupReply = true;
    await page.clickAt('button.vz-run:not(:disabled)');
    await page.poll('[...document.querySelectorAll(".vz-messages .vz-queued.vz-ok")].filter(el=>el.textContent==="1 confirmed, 0 partial, 0 unknown, 0 unsent; 1 sent.").length===1', 10000);
    assert(heldCleanup, 'admitted Run did not retry the failed lease cleanup');
    assert.equal(heldCleanup.url, leaseReplies[autoStart].url, 'only the failed lease is retried');
    assert.equal(heldCleanup.status, 200);
    assert.equal(leaseReplies.length, autoStart + 1, 'job accepted while cleanup response is still held');
    assert.deepEqual(await cleanupChips(), [CLEANUP]);
    const afterRun = await (await fetch(ENGINE + history)).json();
    const newRuns = afterRun.items.filter(item => !beforeRun.items.some(old => old.id === item.id));
    assert.equal(newRuns.length, 1, 'exactly one new saved Run'); assert.equal(newRuns[0].outcome, 'submitted');
    assert.equal(newRuns[0].summary.effects.confirmed, 1);
    const acceptedAt = new Date().toISOString();
    assert.deepEqual(runRequests.filter(request => request.method === 'DELETE').map(request => request.path), [new URL(heldCleanup.url).pathname]);
    await shot('cleanup-run-held');
    holdCleanupReply = false;
    const releasedAt = new Date().toISOString();
    await page.send('Fetch.continueRequest', { requestId: heldCleanup.requestId });
    await page.poll(`!document.querySelector('${panelBand} .btn') && ![...document.querySelectorAll('#statusStack .statuschip-message')].some(e => ${isCleanup}.test(e.textContent))`);
    watchRun = false;
    const newRunPath = `${history}/${newRuns[0].id}`;
    assert.deepEqual(runRequests.filter(request => request.method === 'POST').map(request => request.path), [
      history, `${newRunPath}/prepare`, `${newRunPath}/targets/0/run`, `${newRunPath}/finish`,
    ]);
    assert.deepEqual(await cleanupChips(), []);
    fs.writeFileSync(E + '/cleanup-auto-retry.json', JSON.stringify({ acceptedAt, releasedAt, noticeClearedAt: new Date().toISOString(), cleanup: { status: heldCleanup.status },
      run: { id: newRuns[0].id, outcome: newRuns[0].outcome, confirmed: newRuns[0].summary.effects.confirmed }, requests: runRequests, remainingNotices: await cleanupChips() }, null, 1));
    await shot('cleanup-run-confirmed');
    console.log('PASS saved-run cleanup: both manual Retry controls; one new saved Run and one accepted job before releasing its held cleanup response; warning cleared on confirmation');
    assert.deepEqual(errors, []);
    fs.writeFileSync(E + '/facts.json', JSON.stringify({ facts, visible, geometry, sources, narrow, historyRequests }, null, 1));
    console.log('PASS: option content, keyboard/focus, AX names/roles, whole-row recall, selected caption, fixed error/loading bands, 34 runs, long names, outcomes, 760/1024/1920 geometry');
  } catch (error) {
    await require('./failure-report.cjs').reportFailure(error, [
      () => shot('failure'),
      async () => fs.writeFileSync(E + '/failure.json', JSON.stringify({ errors, text: await page.evaluate('document.body.innerText') })),
    ]);
    throw error;
  } finally { await page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
