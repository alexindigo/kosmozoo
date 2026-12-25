// End-of-chain outcomes inside the existing cold variations suite.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { workPath } = require('./paths.cjs');
const { freshRecipe } = require('./recipe-helpers.cjs');
const { addParameter, settledCount, installFileIdentityProbe } = require('./variation-add-helpers.cjs');
const { installRunTransport } = require('./run-transport.cjs');
const fileControl = '.vz-imgrow:not(.vz-enumrow):not(.vz-textrow) .vz-parameter-remove';
const fileSetup = async (cdp) => {
  await addParameter(cdp, '43.image');
  await cdp.poll(`!!document.querySelector('.vz-imgfilespick')`);
  await cdp.evaluate(`(async()=>{const e=document.querySelector('.vz-imgfilespick'),dt=new DataTransfer(),key=crypto.randomUUID();for(const [name,fixture]of [['a','flux-lora.png'],['b','flux-controlnet.png']]){const bytes=await(await fetch('/api/collections/fake/entries/'+fixture+'/bytes')).arrayBuffer();dt.items.add(new File([bytes],name+'-'+key+'.png',{type:'image/png'}))}e.files=dt.files;window.__fileInput=e;window.__files=[...e.files];e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
};

async function verifyFileReadiness({ cdp, KZ, FAKE, check }) {
  const invoke = require('./variation-add-helpers.cjs').variationInvoker(cdp, KZ);
  for (const [name, args] of [
    ['single', { id: 'fake:flux-controlnet.png' }],
    ['mixed batch', { ids: ['fake:flux-controlnet.png', 'another:flux-controlnet.png'], bulk: true }],
    ['reopened single', { id: 'fake:flux-controlnet.png' }],
  ]) {
    let task, state = 'not started', setupError;
    await cdp.evaluate(`(()=>{
      window.__fileReadyFetch=window.fetch;window.__fileReadyRelease=null;window.__fileReadyResponse=null;
      window.fetch=async(url,options)=>{
        const response=await window.__fileReadyFetch(url,options);
        if(!String(url).includes('/entries?kind=input'))return response;
        window.__fileReadyResponse={status:response.status,body:await response.clone().json(),origin:JSON.parse(options.headers['X-Kosmozoo-Origin'])};
        return new Promise(resolve=>window.__fileReadyRelease=()=>resolve(response));
      };
    })()`);
    const transport=await installRunTransport(cdp,[{id:'resource',kind:'resource'},{id:'target',kind:'target'}]);
    const fileProbe=await installFileIdentityProbe(cdp);
    try {
      await invoke('variations.open', args);
      await cdp.poll(`document.querySelectorAll('.vz-catalogue-row').length>0 && typeof window.__fileReadyRelease==='function'`);
      const response = await cdp.evaluate('window.__fileReadyResponse');
      assert.equal(response.status, 200); assert.deepEqual(response.body.origin, response.origin); assert(response.body.files.length > 0);
      state = 'pending';
      task = fileSetup(cdp).then(() => { state = 'complete'; }, error => { state = 'rejected'; setupError = error; });
      await task; if (setupError) throw setupError;
      assert.equal(await cdp.evaluate(`!!document.querySelector(${JSON.stringify(fileControl)})`), true);
      assert.equal(state, 'complete', 'Files are editable independently of late listing readiness');
      await cdp.evaluate('window.__fileReadyRelease()');
      await task; if (setupError) throw setupError;
      assert.equal(state, 'complete');
      assert(await cdp.evaluate(`document.querySelector('.vz-imgfilespick')===window.__fileInput && window.__files.length===2`));
      if (name === 'mixed batch') {
        // Targets from different sources share one Run destination (the
        // header's ComfyUI), so local Files are no longer split across backends.
        assert.equal(await cdp.evaluate(`document.querySelector('.vz-run-on .select-face')?.textContent`), `Run on ${await cdp.evaluate(`(async()=>${KZ}.state.host())()`)}`);
        assert(await cdp.evaluate(`window.__files.every(file=>[...document.querySelectorAll('[data-image-kind="upload"]')].some(tile=>tile.dataset.imageName===file.name))`));
      }
      assert.deepEqual((await transport.snapshot()).rules.map(rule=>rule.matches),[0,0]);
      assert.deepEqual((await transport.snapshot()).events,[]);
      await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
      await settledCount(cdp, { test: 'Number(count)>0' });
      await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
      assert(await fileProbe.consumed('window.__files'), 'Run consumes both exact Files after late catalogue readiness');
      check(`File setup owns delayed input readiness: ${name}, no setup effects, later Run consumes exact Files`, true);
    } finally {
      await fileProbe.restore();
      await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:false})});
      await transport.restore();
      await cdp.evaluate('window.__fileReadyRelease?.();window.fetch=window.__fileReadyFetch');
      await task;
      if (await cdp.evaluate(`!!document.querySelector('.vz-panel')`)) {
        await cdp.evaluate(`(async()=>{window.__fileReadyLeave=${KZ}.handles.invoke('variations.close');return true})()`);
        if (await cdp.evaluate(`!!document.querySelector('.vz-discard')`)) await cdp.clickAt('.vz-discard-confirm');
        await cdp.poll(`!document.querySelector('.vz-panel')`);
      }
    }
  }
}

module.exports = async ({ cdp, check, FAKE, KZ }) => {
  const invoke = require('./variation-add-helpers.cjs').variationInvoker(cdp, KZ);
  const open = async (file = 'flux-basic.png', fresh = true) => {
    await invoke('variations.open', { id: `fake:${file}` });
    await cdp.poll(`document.querySelectorAll('.vz-catalogue-row').length>0`);
    if (fresh) await freshRecipe(cdp);
    await addParameter(cdp, '9.denoise');
  };
  const requestClose = () => cdp.evaluate(`(async()=>{window.__leave=${KZ}.handles.invoke('variations.close');return true})()`);
  const discard = async () => {
    await requestClose();
    if (await cdp.evaluate(`!!document.querySelector('.vz-discard')`)) await cdp.clickAt('.vz-discard-confirm');
    await cdp.poll(`!document.querySelector('.vz-root')`);
  };
  const type = async (selector, text) => {
    await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.select()})()`);
    await cdp.send('Input.insertText', { text });
    await cdp.poll(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(text)}`);
  };
  const state = () => cdp.evaluate(`(()=>{const p=document.querySelector('.vz-panel');return {session:p?.dataset.session,url:location.href,
    values:[...p.querySelectorAll('input:not([type=file]),textarea,select')].map(e=>[e.value,e.checked]),bounds:[...p.querySelectorAll('.vz-range-field > input')].map(e=>e.value)}})()`);
  const shot = async (name) => {
    fs.mkdirSync(workPath('tests/e2e/.shots'),{recursive:true});
    const image=await cdp.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(workPath(`tests/e2e/.shots/command-variations-${name}.png`),Buffer.from(image.data,'base64'));
  };
  const test = async (name, run) => {
    try { await run(); check(name, true); }
    catch (error) { check(name, false, error.stack ?? String(error)); throw error; }
  };

  await test('File setup readiness follows the input catalogue across single, batch and reopened modals',
    () => verifyFileReadiness({ cdp, KZ, FAKE, check }));

  await test('owned decision: raw incomplete increment, DOM/widget identity, caret, Tab and Escape', async () => {
    await open();
    const selector = '.vz-slider-row[data-param-key$="denoise"] .vz-row-inc-input';
    await type(selector, '1e');
    await cdp.evaluate(`(()=>{window.__panel=document.querySelector('.vz-panel');window.__increment=document.querySelector('${selector}');window.__widget=document.querySelector('.vz-slider');window.__increment.setSelectionRange(1,2);window.__increment.dispatchEvent(new Event('select'))})()`);
    const before = await state();
    await shot('before');
    await cdp.clickAt('.vz-close');
    await cdp.poll(`!!document.querySelector('.vz-discard')`);
    assert.deepEqual(await cdp.evaluate(`({focused:document.activeElement?.className,inert:document.querySelector('.vz-editor').inert,
      attribute:document.querySelector('.vz-editor').getAttribute('inert'),contained:document.querySelector('.vz-panel').contains(document.querySelector('.vz-discard'))})`),
      { focused:'vz-keep', inert:true, attribute:'', contained:true });
    await shot('decision');
    await cdp.keyTrusted('Tab', { vk: 9 });
    assert(await cdp.evaluate(`document.activeElement===document.querySelector('.vz-discard-confirm')`));
    await cdp.keyTrusted('Tab', { vk: 9 });
    assert(await cdp.evaluate(`document.activeElement===document.querySelector('.vz-keep')`));
    await cdp.keyTrusted('Escape', { vk: 27 });
    await cdp.poll(`!document.querySelector('.vz-discard')`);
    assert.deepEqual(await state(), before);
    assert(await cdp.evaluate(`document.querySelector('.vz-panel')===window.__panel && document.querySelector('${selector}')===window.__increment && document.querySelector('.vz-slider')===window.__widget && document.activeElement===window.__increment && window.__increment.selectionStart===1 && window.__increment.selectionEnd===2`));
    await shot('cancel');
    assert.equal((await invoke('variations.run')).status, 'invalid');
    assert.equal(await cdp.evaluate(`document.querySelector('${selector}').value`), '1e');
    await discard();
    await shot('discard');
  });

  await test('replacement: one Promise, captured destination, busy conflicting request and fresh scalar mount', async () => {
    await open();
    await type('.vz-prefix', 'edited');
    await settledCount(cdp);
    const original = await state();
    const requested = await cdp.evaluate(`(async()=>{const kz=${KZ};kz.handles.invoke('selection.clear');kz.handles.invoke('selection.set',{id:'fake:flux-lora.png',value:true});
      window.__replace=kz.handles.invoke('variations.open',{target:'selected',bulk:true});
      window.__same=kz.handles.invoke('variations.open',{target:'selected',bulk:true});
      const same=window.__replace===window.__same;
      const busy=await kz.handles.invoke('variations.open',{id:'fake:flux-controlnet.png'});
      const run=await kz.handles.invoke('variations.run');kz.handles.invoke('selection.clear');return {same,busy,run}})()`);
    assert.equal(requested.same, true);
    assert.equal(requested.busy.status, 'busy');
    assert.equal(requested.run.status, 'busy');
    await cdp.clickAt('.vz-discard-confirm');
    await cdp.poll(`document.querySelector('.vz-panel')?.dataset.session!==${JSON.stringify(original.session)}`);
    assert.deepEqual(await cdp.evaluate('window.__replace'), { status: 'applied' });
    assert.deepEqual(await cdp.evaluate(`(async()=>${KZ}.state.variations.images.map(i=>i.id))()`), ['fake:flux-lora.png']);
    await discard();
  });

  await test('editable domains and exact File objects survive Cancel and SPA navigation', async () => {
    const fileProbe=await installFileIdentityProbe(cdp);
    try {
    await open('flux-controlnet.png');
    await fileSetup(cdp);
    await addParameter(cdp, '2.text');
    await type('.vz-text-values', 'a {{kept}} template');
    await type('.vz-tpl-input', 'first; second');
    await addParameter(cdp, '9.scheduler');
    await cdp.clickAt('.vz-enumrow.on .vz-enum-opt:last-child .checkbox');
    await type('.vz-prefix', 'files-kept');
    const before = await state();
    await requestClose();
    await cdp.clickAt('.vz-keep');
    assert.deepEqual(await cdp.evaluate('window.__leave'), { status: 'cancelled' });
    assert.deepEqual(await state(), before);
    assert(await cdp.evaluate(`document.querySelector('.vz-imgfilespick')===window.__fileInput && window.__files.length===2`));
    await invoke('source.folder', { folder: 'missing-scope' });
    await invoke('feed.filter', { value: 'excluded' });
    assert.equal((await state()).session, before.session);
    assert.equal(await cdp.evaluate(`document.querySelector('.vz-prefix').value`), 'files-kept');
    await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
    await settledCount(cdp, { test: 'Number(count)>0' });
    await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    assert(await fileProbe.consumed('window.__files'), 'Run consumes exact Files after Cancel and SPA navigation');
    await discard();
    await invoke('source.folder', { folder: '' });
    await invoke('feed.filter', { value: '' });
    } finally {
      await fileProbe.restore();
      await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:false})});
    }
  });

  await test('held slider drag stays quiescent through confirmation, Cancel and physical release', async () => {
    await open();
    const selector = '.vz-slider-row[data-param-key$="denoise"] .noUi-handle[data-handle="1"]';
    const point = () => cdp.evaluate(`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    let p = await point();
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...p, button: 'left', buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x-27, y:p.y, buttons: 1 });
    const before = await state();
    await requestClose();
    await cdp.poll(`!!document.querySelector('.vz-discard')`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x:p.x-70, y:p.y, buttons:1 });
    assert.deepEqual(await state(), before);
    await cdp.keyTrusted('Escape', { vk:27 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x:p.x-100, y:p.y, buttons:1 });
    assert.deepEqual(await state(), before);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x:p.x-100, y:p.y, button:'left', buttons:0 });
    assert.deepEqual(await state(), before);
    p=await point(); await cdp.drag(p.x,p.y,p.x-25,p.y);
    assert.notDeepEqual((await state()).bounds,before.bounds);
    await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});
    p=await point();
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...p,id:7}]});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:p.x-11,y:p.y,id:7}]});
    const touchBefore=await state();
    await requestClose();
    await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    await cdp.keyTrusted('Escape',{vk:27});
    assert.deepEqual(await state(),touchBefore);
    p=await point();
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...p,id:8}]});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:p.x-23,y:p.y,id:8}]});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    assert.notDeepEqual((await state()).bounds,touchBefore.bounds);
    await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:false});
    await discard();
  });

  await test('early edits remain dirty after delayed probe defaults arrive',async()=>{
    await cdp.evaluate(`(()=>{window.__originalFetch=window.fetch;window.fetch=(url,options)=>String(url).includes('/features/variations/probe/')?new Promise(resolve=>window.__probe=()=>resolve(window.__originalFetch(url,options))):window.__originalFetch(url,options)})()`);
    await invoke('variations.open',{id:'fake:flux-basic.png'});
    await cdp.poll(`!!document.querySelector('.vz-prefix') && typeof window.__probe==='function'`);
    await type('.vz-prefix','typed-before-probe');
    await requestClose(); await cdp.clickAt('.vz-keep');
    await cdp.evaluate(`window.__probe()`);
    await cdp.poll(`document.querySelectorAll('.vz-catalogue-row').length>0`);
    assert.equal(await cdp.evaluate(`document.querySelector('.vz-prefix').value`),'typed-before-probe');
    await requestClose(); assert(await cdp.evaluate(`!!document.querySelector('.vz-discard')`));
    await cdp.clickAt('.vz-discard-confirm'); await cdp.poll(`!document.querySelector('.vz-panel')`);
    await cdp.evaluate(`window.fetch=window.__originalFetch`);
  });

  await test('mixed-source files run on one destination; per-target zero cannot hide under aggregate success',async()=>{
    // Targets from two sources share the one Run on destination: every target
    // request executes there, so local Files are never split across backends.
    await invoke('variations.open',{ids:['fake:flux-controlnet.png','another:flux-controlnet.png'],bulk:true});
    await cdp.poll(`document.querySelectorAll('.vz-catalogue-row').length>0`); await fileSetup(cdp);
    await cdp.poll(`document.querySelector('.vz-run') && !document.querySelector('.vz-run').disabled`, 10000);
    await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
    try {
    let transport=await installRunTransport(cdp,[{id:'capture',kind:'capture'},{id:'target',kind:'target'}]);
    try {
    const before=(await(await fetch(FAKE+'/__test/enqueues')).json()).length;
    const destination = await cdp.evaluate(`(async()=>${KZ}.state.host())()`);
    const address=await cdp.evaluate(`(async()=>${KZ}.state.hosts[${JSON.stringify(destination)}].address)()`);
    await settledCount(cdp, { test: 'Number(count)>0' });
    const outcome = await invoke('variations.run');
    const record=await transport.snapshot(),runs=record.events.filter(event=>event.kind==='target');
    assert.deepEqual(record.rules.map(rule=>rule.matches),[1,2]);
    const capture=JSON.parse(record.events.find(event=>event.kind==='capture').requestText);
    assert.equal(capture.destination.source,destination);
    assert.deepEqual(capture.targets.map(target=>target.host),['fake','another']);
    assert(runs.every(event=>event.runId===capture.runId&&JSON.parse(event.requestText).destination.source===destination));
    await require('./run-result.cjs').assertRunSubmitted(cdp, outcome);
    const jobs=(await(await fetch(FAKE+'/__test/enqueues')).json()).slice(before);
    const hosts=(await(await fetch(FAKE+'/__test/enqueue-hosts')).json()).slice(before);
    const sent=runs.reduce((sum,event)=>sum+JSON.parse(event.responseText).effectCounts.sent,0);
    assert(sent>0);assert.equal(jobs.length,sent);assert.equal(hosts.length,sent);assert(hosts.every(host=>host===new URL('http://'+address).hostname));
    assert(await cdp.evaluate(`!document.querySelector('.vz-error').textContent.includes('different backends') && document.querySelector('.vz-imgfilespick')===window.__fileInput`));
    } finally { await transport.restore(); }
    if (await cdp.evaluate(`!!document.querySelector('.vz-panel')`)) await discard();
    await invoke('variations.open',{ids:['fake:flux-basic.png','another:flux-basic.png'],bulk:true});
    await addParameter(cdp, '9.denoise');
    await cdp.poll(`document.querySelector('.vz-run') && !document.querySelector('.vz-run').disabled`, 10000);
    transport=await installRunTransport(cdp,[{id:'targets',kind:'target'},{id:'zero',kind:'target',targetIndex:1,action:'mutate',mutation:{name:'set',path:['effectCounts','confirmed'],value:0}}]);
    try {
    const before=(await(await fetch(FAKE+'/__test/enqueues')).json()).length,draft=await state();
    assert.equal((await invoke('variations.run')).status,'failed');
    await new Promise(r=>setTimeout(r,3100));
    assert(await cdp.evaluate(`!!document.querySelector('.vz-panel') && !document.querySelector('.vz-error').classList.contains('vz-ok')`));
    assert.deepEqual(await state(),draft);
    const record=await transport.snapshot();assert.deepEqual(record.rules.map(rule=>rule.matches),[2,1]);
    const zero=record.events.find(event=>event.ruleId==='zero');assert.equal(JSON.parse(zero.deliveredText).effectCounts.confirmed,0);
    const sent=record.events.filter(event=>event.ruleId==='targets').reduce((sum,event)=>sum+JSON.parse(event.responseText).effectCounts.sent,0);
    assert(sent>0);assert.equal((await(await fetch(FAKE+'/__test/enqueues')).json()).length-before,sent);
    await discard();assert.equal((await(await fetch(FAKE+'/__test/enqueues')).json()).length-before,sent);
    } finally { await transport.restore(); }
    } finally { await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:false})}); }
  });

  await test('blocking decision outranks underlying popup; Escape cancels only the decision', async () => {
    // A clean close precedes the mount-private underlying popup setup.
    await open(); await discard();
    await invoke('workbench.openPair',{left:{source:'fake',file:'flux-basic.png'},right:{source:'fake',file:'flux-lora.png'}});
    await invoke('workbench.mode',{mode:'two-up'});
    await open('flux-basic.png', false); await type('.vz-prefix','popup-guard');
    await invoke('workbench.popup.toggle',{control:'active'});
    await cdp.poll(`!!document.querySelector('.dz-vpop')`);
    await requestClose(); await cdp.keyTrusted('Escape',{vk:27});
    await cdp.poll(`!document.querySelector('.vz-discard')`);
    assert(await cdp.evaluate(`!!document.querySelector('.dz-vpop') && !!document.querySelector('.vz-panel') && document.querySelector('.vz-prefix').value==='popup-guard'`));
    await invoke('workbench.popup.close'); await discard(); await invoke('workbench.close');
  });

  await test('Run snapshots before upload; stale A completion cannot publish or auto-close B', async () => {
    await open('flux-controlnet.png'); await fileSetup(cdp);
    await addParameter(cdp, '2.text');
    await type('.vz-text-values','before upload text');
    await fetch(`${FAKE}/__test/activity`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
    let transport=await installRunTransport(cdp,[{id:'capture',kind:'capture'},{id:'uploads',kind:'resource',action:'hold',phase:'request'},{id:'target',kind:'target'}]);
    try {
    const before=(await(await fetch(FAKE+'/__test/enqueues')).json()).length;
    await type('.vz-prefix','before-upload');
    await settledCount(cdp, { test: 'Number(count)>0' });
    await cdp.evaluate(`(async()=>{window.__run=${KZ}.handles.invoke('variations.run');return true})()`);
    await transport.waitForMatch('uploads',2);
    await type('.vz-prefix','after-upload');
    await type('.vz-text-values','after upload text');
    // Archive writes are concurrent; neither has reached the engine before
    // release. Upstream materialization and acceptance stay entirely real.
    await transport.release('uploads');
    await require('./run-result.cjs').assertRunSubmitted(cdp, await cdp.evaluate('window.__run'));
    const record=await transport.snapshot();assert.deepEqual(record.rules.map(rule=>rule.matches),[1,2,1]);
    const capture=JSON.parse(record.events.find(event=>event.kind==='capture').requestText);
    assert.equal(capture.recipe.naming.root.values.prefix,'before-upload');
    assert.equal(capture.recipe.texts['2.text'].values.text,'before upload text');
    const target=record.events.find(event=>event.kind==='target');assert.equal(target.runId,capture.runId);
    const jobs=(await(await fetch(FAKE+'/__test/enqueues')).json()).slice(before);
    assert.equal(jobs.length,JSON.parse(target.responseText).effectCounts.sent);assert(jobs.length>0);
    assert(jobs.every(job=>job.prompt['2'].inputs.text==='before upload text'));
    assert(jobs.every(job=>Object.values(job.prompt).some(node=>node.class_type==='SaveImage'&&node.inputs.filename_prefix.startsWith('before-upload'))));
    assert.equal(await cdp.evaluate(`document.querySelector('.vz-prefix').value`),'after-upload');
    await new Promise(r=>setTimeout(r,3200)); assert(await cdp.evaluate(`!!document.querySelector('.vz-panel')`));
    // The stale-terminal scenario owns a fresh draft and fresh input names.
    // Earlier real uploads are completed effects, not fixtures to overwrite.
    await transport.restore();transport=null;
    await discard(); await open('flux-controlnet.png'); await fileSetup(cdp);
    transport=await installRunTransport(cdp,[{id:'completion',kind:'target',action:'hold'}]);
    await settledCount(cdp, { test: 'Number(count)>0' });
    await cdp.evaluate(`(async()=>{window.__oldRun=${KZ}.handles.invoke('variations.run');return true})()`);
    await transport.waitForMatch('completion');
    await cdp.evaluate(`(async()=>{window.__replacement=${KZ}.handles.invoke('variations.open',{id:'fake:flux-basic.png'});return true})()`);
    await cdp.clickAt('.vz-discard-confirm');
    const sessionB=(await state()).session;
    await invoke('variations.open',{id:'fake:flux-controlnet.png'});
    await cdp.poll(`document.querySelector('.vz-panel')?.dataset.session!==${JSON.stringify(sessionB)}`);
    const reopenedA=(await state()).session;
    await transport.release('completion');
    assert.equal((await cdp.evaluate('window.__oldRun')).status,'stale');
    assert.deepEqual((await transport.snapshot()).rules,[{id:'completion',matches:1}]);
    assert.equal((await state()).session,reopenedA);
    assert.equal(await cdp.evaluate(`document.querySelector('.vz-error')?.textContent??''`),'');
    await discard();
    } finally {
      if(transport)await transport.restore();
      await fetch(`${FAKE}/__test/activity`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:false})});
    }
  });

  await test('partial/zero/malformed counts stay open; acknowledged edited fields manually close; clean success auto-closes', async () => {
    const problem=await cdp.evaluate(`(async()=>{const {variationProblem}=await import('/shared/features/variations/problems.mjs');return variationProblem('run-receipt',{phase:'submission',detail:'controlled confirmed receipt problem'})})()`);
    await fetch(`${FAKE}/__test/activity`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
    try {
    for(const mutation of [
      {name:'set',path:['state'],value:'partial'},
      {name:'set',path:['effectCounts','confirmed'],value:0},
      {name:'delete',path:['effectCounts']},
      {name:'insert',path:['problem'],value:problem},
    ]){
      await open();
      await settledCount(cdp, { test: 'Number(count)>0' });
      const transport=await installRunTransport(cdp,[{id:'invalid',kind:'target',action:'mutate',mutation}]);
      try {
      const before=(await(await fetch(FAKE+'/__test/enqueues')).json()).length,draft=await state();
      assert.equal((await invoke('variations.run')).status,'failed');
      await new Promise(r=>setTimeout(r,3100));
      assert(await cdp.evaluate(`!!document.querySelector('.vz-panel') && !document.querySelector('.vz-error').classList.contains('vz-ok')`));
      assert.deepEqual(await state(),draft);
      const record=await transport.snapshot();assert.deepEqual(record.rules,[{id:'invalid',matches:1}]);
      const original=JSON.parse(record.events[0].responseText),delivered=JSON.parse(record.events[0].deliveredText);
      assert.equal(original.state,'confirmed');assert(original.effectCounts.confirmed>0);
      const expected=structuredClone(original),parent=mutation.path.slice(0,-1).reduce((value,key)=>value[key],expected),key=mutation.path.at(-1);
      if(mutation.name==='delete')delete parent[key];else parent[key]=mutation.value;
      assert.deepEqual(delivered,expected);
      assert.equal((await(await fetch(FAKE+'/__test/enqueues')).json()).length-before,original.effectCounts.sent);
      await discard();assert.equal((await(await fetch(FAKE+'/__test/enqueues')).json()).length-before,original.effectCounts.sent);
      } finally { await transport.restore(); }
    }
    await fetch(`${FAKE}/__test/activity`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
    await open(); await type('.vz-prefix','edited-acknowledged');
    await settledCount(cdp, { test: 'Number(count)>0' });
    await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    const jobs=await(await fetch(`${FAKE}/__test/enqueues`)).json();
    assert(jobs.length>0); assert(jobs.every(job=>job.prompt && job.extra_data));
    await requestClose(); await cdp.poll(`!document.querySelector('.vz-panel')`);
    assert.equal(await cdp.evaluate(`!!document.querySelector('.vz-discard')`),false);
    await open(); await settledCount(cdp, { test: 'Number(count)>0' });
    await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    await cdp.poll(`!document.querySelector('.vz-panel')`,6000);
    } finally { await fetch(`${FAKE}/__test/activity`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:false})}); }
  });
};
module.exports.verifyFileReadiness = verifyFileReadiness;
