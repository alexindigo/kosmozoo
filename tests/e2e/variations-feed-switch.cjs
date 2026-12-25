// Real popup, root bytes and engine-owned reference acquisition at Run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, removeRecordedImage, settledCount } = require('./variation-add-helpers.cjs');
const { openImageAdd, waitForInputPicker } = require('./image-picker-helpers.cjs');
const { canonicalEntryUrl, recordEntryRead, assertExactEntryReads, waitForEntryReads } = require('./entry-read-helpers.cjs');
const ENGINE = process.env.E2E_ENGINE, FAKE = process.env.E2E_FAKE, OTHER = process.env.E2E_FAKE2;
const E = process.env.E2E_EVIDENCE, KZ = `(await import('/store/instance.js')).appStore`;
const NAME = 'feeds-same.png', TARGET = 'feeds-target.png';
const control = (base, body) => fetch(base + '/__test/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
(async () => {
  assert(ENGINE && FAKE && OTHER && E, 'Explicit owned stack and evidence required');
  const page = await CDP.launch(9396, { windowSize: '1400,1000' });
  const errors = await collectPageErrors(page), requests = [];
  const entryReads = new Map();
  let entryPhase;
  const record = event => {
    const { method, params } = JSON.parse(event.data);
    recordEntryRead(entryReads, method, params, entryPhase);
  };
  page.ws.addEventListener('message', event => { const message = JSON.parse(event.data); if (message.method === 'Network.requestWillBeSent') requests.push({ ...message.params.request, resourceType: message.params.type }); });
  await page.send('Network.enable');
  const evaluate = text => page.evaluate(`(async()=>(${text}))()`);
  const invoke = (command, args = {}) => evaluate(`${KZ}.handles.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  const shot = async name => {
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    fs.writeFileSync(E + '/' + name + '.png', Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    fs.mkdirSync(E + '/review/' + name, { recursive: true });
    for (const [region, selector] of [['header', '#chrome'], ['title', '.vz-title'], ['catalogue', '.vz-catalogue'], ['editor', '.vz-sliders'], ['summary', '.vz-right'], ['picker', '.vz-input-popover'], ['footer', '.vz-input-summary']]) {
      const clip = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;const r=el.getBoundingClientRect();return{x:Math.max(0,r.x),y:Math.max(0,r.y),width:Math.min(r.right,innerWidth)-Math.max(0,r.x),height:Math.min(r.bottom,innerHeight)-Math.max(0,r.y),scale:2}})()`);
      if (clip && clip.width > 0 && clip.height > 0) fs.writeFileSync(E + '/review/' + name + '/' + region + '.png', Buffer.from((await page.send('Page.captureScreenshot', { format: 'png', clip })).data, 'base64'));
    }
  };
  const feed = root => page.clickAt(`.vz-input-feeds [data-value="${root}"]`);
  const option = name => `.vz-input-option[data-input-name=${JSON.stringify(name)}]`;
  const waitName = name => page.poll(`!!document.querySelector(${JSON.stringify(option(name))})`, 15000);
  const key = async (name, vk) => {
    // Native focus restoration and popup placement commit on rendering frames.
    // Do not deliver the next key into a focus target still being restored.
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await page.keyTrusted(name, { vk });
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  };
  const expectSelectionRead = async (src, phase) => {
    entryReads.clear();
    entryPhase = phase;
    const url = canonicalEntryUrl(src), response = await fetch(url, { method: 'HEAD' });
    assert.equal(response.status, 200);
    return [{ phase, url, bytes: Number(response.headers.get('content-length')), caller: 'readBurnItem' }];
  };
  const archivedImage = async name => {
    const listing = await (await fetch(ENGINE + '/api/features/variations/history')).json();
    const saved = listing.items[0];
    const detail = await (await fetch(`${ENGINE}/api/features/variations/history/${saved.id}`)).json();
    const item = detail.recipe.images['11.image'].values.items.find(item => item.name === name);
    assert(item?.resourceId, 'Run archives the selected image reference');
    const response = await fetch(`${ENGINE}/api/features/variations/history/${saved.id}/resources/${item.resourceId}/bytes`);
    assert(response.ok);
    return { run: saved.id, resource: item.resourceId, hash: hash(Buffer.from(await response.arrayBuffer())) };
  };
  const waitJobs = async count => {
    const start = Date.now();
    while (Date.now() - start < 30000) {
      const jobs = await (await fetch(FAKE + '/__test/enqueues')).json();
      if (jobs.length === count) return jobs;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await shot('feeds-missing-enqueue');
    fs.writeFileSync(E + '/missing-enqueue-requests.json', JSON.stringify(requests, null, 2));
    throw new Error('Missing captured enqueue: ' + await evaluate(`document.querySelector('.vz-right')?.textContent`));
  };
  const geometryProbe = `(()=>{
    const popup=document.querySelector('.vz-input-popover'),foot=popup.querySelector('.vz-input-summary'),count=foot.querySelector('[role=status]'),group=foot.querySelector('.tabs');
    const source=popup.querySelector('.vz-input-tabs .tabs-tab'),button=group.querySelector('.tabs-tab');
    const a=count.getBoundingClientRect(),b=group.getBoundingClientRect(),s=getComputedStyle(source),t=getComputedStyle(button),f=foot.getBoundingClientRect(),p=popup.getBoundingClientRect();
    const box=el=>{const {x,y,width,height}=el.getBoundingClientRect();return [x,y,width,height]};
    return{center:Math.abs((a.top+a.bottom-b.top-b.bottom)/2),overlap:a.right>b.left,
      contained:p.left>=0&&p.right<=innerWidth+1&&p.top>=0&&p.bottom<=innerHeight+1&&a.width>0&&a.left>=f.left&&b.right<=f.right+1,
      hits:[...group.querySelectorAll('[role=tab]')].map(tab=>{const r=tab.getBoundingClientRect();return document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2)?.closest('[role=tab]')===tab}),
      slots:[popup,foot,count,group,foot.querySelector('.vz-input-status')].map(box),
      height:[source.offsetHeight,button.offsetHeight],tokens:['paddingTop','paddingBottom','paddingLeft','paddingRight','borderWidth','borderRadius','fontSize','lineHeight'].map(k=>[s[k],t[k]])};
  })()`;
  const checkGeometry = async () => {
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const data=await evaluate(geometryProbe); assert(data.center < 1); assert(!data.overlap); assert(data.contained);
    assert.deepEqual(data.hits,[true,true]); assert.equal(data.height[0],data.height[1]);
    for(const [a,b] of data.tokens)assert.equal(a,b); return data;
  };
  try {
    const graph = { '11': { class_type: 'LoadImage', inputs: { image: NAME } }, '14': { class_type: 'SaveImage', inputs: { images: ['11', 0], filename_prefix: 'feeds' } } };
    assert((await control(FAKE, { reset: true, captureEnqueue: true, publishInputs: [{ name: NAME, fixture: 'flux-basic.png', width: 96, height: 64, color: [210, 30, 30, 255] }],
      publish: [{ name: NAME, fixture: 'flux-basic.png', width: 96, height: 64, color: [30, 180, 60, 255] }, { name: TARGET, fixture: 'flux-lora.png', graph, mtime: 2100009002 }] })).ok);
    assert((await control(OTHER, { reset: true, publish: [{ name: 'feeds-foreign.png', fixture: 'flux-ipadapter.png', width: 96, height: 64, color: [40, 60, 210, 255] }] })).ok);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    await page.goto(ENGINE + '/#fake'); await page.poll(`(async()=>${KZ}.state.images.length>0)()`, 20000);
    await evaluate(`fetch('/api/collections/fake/entries/${TARGET}/bytes')`);
    await invoke('variations.open', { id: 'fake:' + TARGET }); await addParameter(page, '11.image');
    await openImageAdd(page); await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page); await waitName(NAME);
    // Retain actual popup and search DOM across root/source switches.
    const countBefore = await settledCount(page);
    await evaluate(`(async()=>{window.feedPopup=document.querySelector('.vz-input-popover');window.feedSearch=document.querySelector('.vz-input-search');window.feedBefore={url:location.href,host:${KZ}.state.host(),current:${KZ}.state.currentEntry()?.id};return true})()`);
    await shot('feeds-imported');
    const imported = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(option(NAME))});return{selected:el.getAttribute('aria-selected'),current:!!el.querySelector('.vz-image-same'),src:el.querySelector('img')?.src}})()`);
    assert.equal(imported.selected, 'true'); assert(imported.current);
    await evaluate(`(()=>{window.feedOldNative=document.querySelector(${JSON.stringify(option(NAME) + ' img')});return true})()`);
    await feed('output'); await waitName(NAME);
    assert(await evaluate(`document.querySelector('.vz-input-popover')===window.feedPopup&&document.querySelector('.vz-input-search')===window.feedSearch`));
    assert(await evaluate(`!window.feedOldNative.isConnected`), 'root change retires old native thumbnail element');
    const output = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(option(NAME))});return{selected:el.getAttribute('aria-selected'),current:!!el.querySelector('.vz-image-same'),src:el.querySelector('img')?.src}})()`);
    assert.equal(output.selected, 'false'); assert(!output.current);
    await page.poll(`document.querySelector(${JSON.stringify(option(NAME) + ' img')})?.complete&&document.querySelector(${JSON.stringify(option(NAME) + ' img')})?.naturalWidth>0`);
    const bytes = await evaluate(`Promise.all([${JSON.stringify(imported.src)},document.querySelector(${JSON.stringify(option(NAME) + ' img')}).src].map(async url=>{const r=await fetch(url),bytes=await r.arrayBuffer();return{root:new URL(url).searchParams.get('kind'),hash:[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('')}}))`);
    assert.deepEqual(bytes.map(row => row.root ?? 'output'), ['input', 'output']); assert.notEqual(bytes[0].hash, bytes[1].hash);
    const geometryResults = [await checkGeometry()];
    await shot('feeds-generated');
    // Both tab groups own their own dispatcher routing; native activation never picks a tile.
    await key('Home', 36); await page.poll(`document.querySelector('.vz-input-feeds [data-value=input]').getAttribute('aria-selected')==='true'`);
    await key('End', 35); await waitName(NAME); await key('Enter', 13); await key(' ', 32);
    assert.equal(await evaluate(`document.querySelectorAll('.vz-image-tile').length`), 1);
    await page.clickAt('.vz-input-tabs [data-value="fake"]'); await key('End', 35);
    await page.poll(`document.querySelector('.vz-input-tabs [data-value=another]').getAttribute('aria-selected')==='true'`);
    assert.equal(await evaluate(`document.querySelector('.vz-input-feeds [aria-selected=true]').dataset.value`), 'output');
    await key('Home', 36); await waitName(NAME);
    for (const [selector, expected] of [['.vz-input-feeds [data-value="output"]', 'input'], ['.vz-input-tabs [data-value="fake"]', 'another']]) {
      await page.clickAt(selector); await key('ArrowRight', 39);
      const group = selector.includes('feeds') ? '.vz-input-feeds' : '.vz-input-tabs';
      await page.poll(`document.querySelector('${group} [aria-selected=true]')?.dataset.value===${JSON.stringify(expected)}`);
      await key('ArrowLeft', 37);
      await page.poll(`document.querySelector('${group} [aria-selected=true]')?.dataset.value===${JSON.stringify(selector.includes('feeds') ? 'output' : 'fake')}`);
    }
    await waitName(NAME);
    await key('Enter', 13); await key(' ', 32);
    assert.equal(await evaluate(`document.querySelectorAll('.vz-image-tile').length`), 1, 'source tab activation does not toggle the grid');
    // Search state and ordered set stay intact through both contexts.
    await page.clickAt('.vz-input-search'); await page.send('Input.insertText', { text: 'feeds-' });
    await feed('input'); await waitName(NAME); await feed('output'); await waitName(NAME);
    assert.equal(await evaluate(`document.querySelector('.vz-input-search').value`), 'feeds-');
    assert(await evaluate(`location.href===window.feedBefore.url&&${KZ}.state.host()===window.feedBefore.host&&${KZ}.state.currentEntry()?.id===window.feedBefore.current`));
    assert.equal(await settledCount(page), countBefore, 'feed switching keeps the settled count');
    const sameReads = await expectSelectionRead(output.src, 'same-source output');
    page.ws.addEventListener('message', record);
    await page.clickAt(option(NAME));
    await settledCount(page, undefined, { and: `document.querySelectorAll('.vz-image-tile').length===2` });
    await waitForEntryReads(entryReads, sameReads);
    await feed('input'); await waitName(NAME); assert.equal(await evaluate(`document.querySelector(${JSON.stringify(option(NAME))}).getAttribute('aria-selected')`), 'true');
    await feed('output'); await waitName(NAME); assert.equal(await evaluate(`document.querySelector(${JSON.stringify(option(NAME))}).getAttribute('aria-selected')`), 'true');
    // Narrow geometry retains the feed's hit targets; only the count may ellipsize.
    const countSelector = '.vz-input-summary .vz-input-count';
    const countText = await evaluate(`document.querySelector('${countSelector}').textContent`);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 270, height: 1000, deviceScaleFactor: 1, mobile: false });
    await page.poll(`document.querySelector('.vz-input-popover').getBoundingClientRect().right<=innerWidth+1`);
    geometryResults.push({ viewport: 270, actualCount: true, ...await checkGeometry() });
    for (const width of [380, 270, 250, 210]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
      await page.poll(`document.querySelector('.vz-input-popover').getBoundingClientRect().right<=innerWidth+1`);
      const allocated = await checkGeometry();
      for (const count of ['', '1 selected', '80 selected', '999 selected', `${'9'.repeat(40)} selected in listing; ${'9'.repeat(40)} in image set.`]) {
        // Typography/allocation only; the real selection path is covered separately.
        await evaluate(`document.querySelector('${countSelector}').textContent=${JSON.stringify(count)}`);
        const data = await checkGeometry();
        assert.deepEqual(data.slots, allocated.slots, `count text must not allocate layout at ${width}px`);
        geometryResults.push({ count, viewport: width, ...data });
      }
      await evaluate(`document.querySelector('${countSelector}').textContent=${JSON.stringify(countText)}`);
      if (width === 250) await shot('feeds-narrow');
    }
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    await page.poll(`document.querySelector('.vz-input-popover').getBoundingClientRect().width>300`);
    const restoredGeometry = await checkGeometry();
    assert.equal(restoredGeometry.slots[0][2], geometryResults[0].slots[0][2], 'restored viewport does not retain a narrow allocation');
    geometryResults.push({ viewport: 1400, restored: true, ...restoredGeometry });
    // Discard suspension retains this exact root/search/DOM and resumes focus/caret.
    await page.clickAt('.vz-input-search'); await evaluate(`(()=>{const s=document.querySelector('.vz-input-search');s.setSelectionRange(2,4);return true})()`);
    await evaluate(`(async()=>{${KZ}.handles.invoke('variations.close');return true})()`); await page.poll(`!!document.querySelector('.vz-discard')&&!document.querySelector('.vz-input-popover:popover-open')`);
    await page.clickAt('.vz-keep'); await waitForInputPicker(page);
    assert(await evaluate(`document.querySelector('.vz-input-search')===window.feedSearch&&document.querySelector('.vz-input-search').value==='feeds-'&&document.querySelector('.vz-input-feeds [data-value=output]').getAttribute('aria-selected')==='true'`));
    await key('Escape', 27); await page.poll(`!document.querySelector('.vz-input-popover')`);
    await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page);
    assert(await evaluate(`document.querySelector('.vz-input-feeds [aria-selected=true]').dataset.value==='output'&&document.querySelector('.vz-input-search').value==='feeds-'`));
    await key('Escape', 27); await page.poll(`!document.querySelector('.vz-input-popover')`);
    // Same-source generated selection reaches the actual graph, with no upload request.
    await settledCount(page, undefined, { and: `!document.querySelector('.vz-run').disabled` }); await page.clickAt('.vz-run');
    let jobs = await waitJobs(1); assert.equal(jobs[0].prompt['11'].inputs.image, NAME + ' [output]');
    assert.equal(requests.filter(row => row.method === 'POST' && /\/entries(?:\?|$)/.test(new URL(row.url).pathname)).length, 0);
    assert.equal(fs.readdirSync(E).filter(name => /^upload-\d+\.json$/.test(name)).length, 0, 'same-source output makes no backend upload');
    await page.poll(`!document.querySelector('.vz-panel')`, 8000);
    fs.writeFileSync(E + '/same-source-entry-reads.json', JSON.stringify(assertExactEntryReads(entryReads, sameReads), null, 2));
    page.ws.removeEventListener('message', record);
    // Foreign generated selection captures its root without reading bytes in the
    // browser. Run acquires, archives and uploads that reference in the engine.
    await invoke('variations.open', { id: 'fake:' + TARGET }); await addParameter(page, '11.image'); await removeRecordedImage(page, '11.image');
    await openImageAdd(page); await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page);
    await feed('output'); await page.clickAt('.vz-input-tabs [data-value="another"]'); await waitName('feeds-foreign.png');
    const foreignSrc = await evaluate(`document.querySelector(${JSON.stringify(option('feeds-foreign.png') + ' img')}).src`);
    const expected = hash(Buffer.from(await (await fetch(OTHER + '/api/view?' + new URLSearchParams({ filename: 'feeds-foreign.png', type: 'output' }))).arrayBuffer()));
    assert.equal(new URL(foreignSrc).searchParams.get('kind') ?? 'output', 'output');
    const foreignReads = await expectSelectionRead(foreignSrc, 'foreign output');
    page.ws.addEventListener('message', record);
    await page.clickAt(option('feeds-foreign.png'));
    await settledCount(page, '1', { and: `document.querySelectorAll('.vz-image-tile').length===1&&!document.querySelector('.vz-image-check')` });
    await waitForEntryReads(entryReads, foreignReads);
    await feed('input');
    await settledCount(page, '1', { and: `document.querySelectorAll('.vz-image-tile').length===1&&!document.querySelector('.vz-image-check')` });
    fs.writeFileSync(E + '/foreign-before-run.json', JSON.stringify(await evaluate(`({summary:document.querySelector('.vz-right').textContent,images:[...document.querySelectorAll('.vz-image-tile')].map(el=>({name:el.dataset.imageName,kind:el.dataset.imageKind,text:el.textContent}))})`), null, 2));
    assert(await evaluate(`!!document.querySelector('.vz-input-popover:popover-open')`));
    await key('Escape', 27); await page.poll(`!document.querySelector('.vz-input-popover')`);
    await settledCount(page, undefined, { and: `!document.querySelector('.vz-run').disabled` }); await page.clickAt('.vz-run');
    jobs = await waitJobs(2);
    fs.writeFileSync(E + '/foreign-entry-reads.json', JSON.stringify(assertExactEntryReads(entryReads, foreignReads), null, 2));
    page.ws.removeEventListener('message', record);
    const uploaded = jobs[1].prompt['11'].inputs.image;
    assert.equal(hash(Buffer.from(await (await fetch(FAKE + '/api/view?' + new URLSearchParams({ filename: uploaded.replace(/ \[input\]$/, ''), type: 'input' }))).arrayBuffer())), expected);
    assert.equal(fs.readdirSync(E).filter(name => /^upload-\d+\.json$/.test(name)).length, 1, 'foreign output materializes one actual backend upload');
    await page.poll(`!document.querySelector('.vz-panel')`, 8000);
    const foreignArchive = await archivedImage('feeds-foreign.png');
    assert.equal(foreignArchive.hash, expected, 'Run archives the exact foreign output bytes under the captured root');
    console.log('PASS generated enqueue, zero browser acquisition, foreign output archive and uploaded bytes');
    const currentTarget = 'feeds-output-current.png';
    const outputGraph = { ...graph, '11': { ...graph['11'], inputs: { image: NAME + ' [output]' } } };
    assert((await control(FAKE, { publish: [{ name: currentTarget, fixture: 'flux-lora.png', graph: outputGraph }] })).ok);
    await evaluate(`fetch('/api/collections/fake/entries/${currentTarget}/bytes')`);
    await invoke('variations.open', { id: 'fake:' + currentTarget }); await addParameter(page, '11.image');
    await openImageAdd(page); await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page); await feed('output'); await waitName(NAME);
    assert(await evaluate(`!!document.querySelector(${JSON.stringify(option(NAME) + ' .vz-image-same')})`));
    await settledCount(page, '0');
    await page.clickAt(option(NAME)); await page.clickAt(option(NAME));
    await settledCount(page, '0', { and: `document.querySelector(${JSON.stringify(option(NAME))})?.getAttribute('aria-selected')==='true'` });
    await feed('input'); await waitName(NAME);
    assert(!await evaluate(`!!document.querySelector(${JSON.stringify(option(NAME) + ' .vz-image-same')})`));
    await key('Escape', 27); await page.clickAt('.vz-current-image');
    await settledCount(page, '1');
    await settledCount(page, undefined, { and: `!document.querySelector('.vz-run').disabled` }); await page.clickAt('.vz-run'); jobs = await waitJobs(3);
    assert.equal(jobs[2].prompt['11'].inputs.image, currentTarget + ' [output]', 'Current image remains target-relative, separate from the concrete current output');
    assert.equal(fs.readdirSync(E).filter(name => /^upload-\d+\.json$/.test(name)).length, 1);
    await page.poll(`!document.querySelector('.vz-panel')`, 8000);
    // Defer real catalogue reads at the transport boundary. Feed switching must
    // not cancel a captured read or let its later settlement replace another root.
    const paused = [];
    const onPause = event => { const message = JSON.parse(event.data); if (message.method === 'Fetch.requestPaused') paused.push(message.params); };
    page.ws.addEventListener('message', onPause);
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*catalogue=images-v1*', requestStage: 'Request' }] });
    const take = async root => {
      const start = Date.now();
      while (!paused.some(row => new URL(row.request.url).searchParams.get('kind') === root)) {
        if (Date.now() - start > 10000) throw new Error('Missing intercepted ' + root + ' catalogue');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return paused.splice(paused.findIndex(row => new URL(row.request.url).searchParams.get('kind') === root), 1)[0];
    };
    const fail = row => page.send('Fetch.fulfillRequest', { requestId: row.requestId, responseCode: 503, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{"error":"controlled catalogue failure"}').toString('base64') });
    try {
      await invoke('variations.open', { id: 'fake:' + TARGET });
      const oldInput = await take('input'); await addParameter(page, '11.image'); await openImageAdd(page); await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page);
      await page.poll(`document.querySelector('.vz-input-activity[role=status]')?.textContent.includes('imported')`);
      await feed('output'); const currentOutput = await take('output');
      await page.send('Fetch.continueRequest', { requestId: currentOutput.requestId }); await waitName(NAME);
      await fail(oldInput);
      await page.poll(`!document.querySelector('.vz-input-failure:not([hidden])')`);
      assert.equal(await evaluate(`document.querySelector('.vz-input-feeds [aria-selected=true]').dataset.value`), 'output');
      await feed('input'); const failedRetry = await take('input'); await fail(failedRetry);
      await page.poll(`!!document.querySelector('.vz-input-failure:not([hidden])')`);
      assert.equal(await evaluate(`document.querySelectorAll('.vz-input-feeds [role=tab]').length`), 2);
      await shot('feeds-error');
      await page.clickAt('.vz-input-failure .vz-thumbnail-retry'); const retry = await take('input');
      await page.send('Fetch.continueRequest', { requestId: retry.requestId }); await waitName(NAME);
      assert(!await evaluate(`!!document.querySelector('.vz-input-failure:not([hidden])')`));
      await feed('output'); await page.clickAt('.vz-input-tabs [data-value="another"]'); const empty = await take('output');
      const header = Object.entries(empty.request.headers).find(([name]) => name.toLowerCase() === 'x-kosmozoo-origin')[1];
      await page.send('Fetch.fulfillRequest', { requestId: empty.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify({ files: [], origin: JSON.parse(header), root: 'output' })).toString('base64') });
      await page.poll(`document.querySelector('.vz-input-list .vz-image-empty')?.textContent==='No generated images available.'`);
      assert.equal(await evaluate(`document.querySelectorAll('.vz-input-feeds [role=tab]').length`), 2); await shot('feeds-empty');
      await feed('input'); const otherInput = await take('input'); await page.send('Fetch.continueRequest', { requestId: otherInput.requestId });
      await feed('output'); assert.equal(await evaluate(`document.querySelectorAll('.vz-input-option').length`), 0);
    } finally {
      page.ws.removeEventListener('message', onPause); await page.send('Fetch.disable');
    }
    await evaluate(`(async()=>{${KZ}.handles.invoke('variations.close');return true})()`);
    if (await evaluate(`!!document.querySelector('.vz-discard')`)) await page.clickAt('.vz-discard-confirm');
    await page.poll(`!document.querySelector('.vz-panel')`);
    assert.deepEqual(errors, []);
    fs.writeFileSync(E + '/feeds-proof.json', JSON.stringify({ bytes, geometryResults, foreignArchive, jobs, requests: requests.filter(row => /catalogue=images-v1|kind=output|\/entries$/.test(row.url)) }, null, 2));
    console.log('PASS boxed tabs, root thumbnails, retained set/query/context, scoped keyboard, narrow geometry, suspend/resume, generated enqueue zero uploads, foreign output archived/uploaded by engine at Run');
  } finally { await page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
