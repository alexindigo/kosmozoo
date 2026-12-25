// Real edited configuration -> actual fake enqueue -> clean close, never a second Run.
const assert=require('node:assert/strict');
const { pickInput } = require('./image-picker-helpers.cjs');
const { freshRecipe } = require('./recipe-helpers.cjs');
const { installRunTransport } = require('./run-transport.cjs');
const { addParameter, toggleParameter, settledCount, removeRecordedImage, installFileIdentityProbe } = require('./variation-add-helpers.cjs');
module.exports=async({cdp,FAKE,KZ,check})=>{
  const invoke=async(id,args={})=>{if(id==='variations.run')await settledCount(cdp);return cdp.evaluate(`(async()=>${KZ}.handles.invoke(${JSON.stringify(id)},${JSON.stringify(args)}))()`);};
  const open=async(file='flux-basic.png',fresh=true)=>{await invoke('variations.open',{id:'fake:'+file});await cdp.poll("document.querySelectorAll('.vz-catalogue-row').length>0");if(fresh)await freshRecipe(cdp);await addParameter(cdp,'9.denoise');};
  const type=async(selector,text)=>{await cdp.clickAt(selector);await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.select()})()`);await cdp.send('Input.insertText',{text});await cdp.poll(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(text)}`);};
  const enqueues=async()=>await(await fetch(FAKE+'/__test/enqueues')).json();
  const close=async()=>{
    if(!await cdp.evaluate("!!document.querySelector('.vz-discard')")) await cdp.evaluate(`(async()=>{window.__ackLeave=${KZ}.handles.invoke('variations.close');return true})()`);
    if(await cdp.evaluate("!!document.querySelector('.vz-discard')"))await cdp.clickAt('.vz-discard-confirm');
    await cdp.poll("!document.querySelector('.vz-panel')");
  };
  const dirtyClose=async()=>{await cdp.clickAt('.vz-close');await cdp.poll("!!document.querySelector('.vz-discard')");await cdp.clickAt('.vz-discard-confirm');await cdp.poll("!document.querySelector('.vz-panel')");};
  let transport=null;
  const held=async()=>{
    await settledCount(cdp);
    transport=await installRunTransport(cdp,[{id:'held',kind:'target',action:'hold'}]);
    await cdp.evaluate(`(async()=>{window.__ackRun=${KZ}.handles.invoke('variations.run');return true})()`);
    await transport.waitForMatch('held');
  };
  const release=async()=>{
    try { await transport.release('held');const result=await cdp.evaluate('window.__ackRun');assert.deepEqual((await transport.snapshot()).rules,[{id:'held',matches:1}]);return result; }
    finally { await transport.restore();transport=null; }
  };
  const stays=async()=>{await new Promise(resolve=>setTimeout(resolve,3200));assert(await cdp.evaluate("!!document.querySelector('.vz-panel')"));};
  await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:true})});
  const fileProbe=await installFileIdentityProbe(cdp);
  try{
    await open();await type('.vz-prefix','ack-auto_');const before=(await enqueues()).length;
    await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    const jobs=(await enqueues()).slice(before);assert(jobs.length>0);assert(jobs.every(job=>job.prompt && job.extra_data));
    await cdp.poll("!document.querySelector('.vz-panel')",6000);
    assert.equal((await enqueues()).length,before+jobs.length);
    check('acknowledged edited submission automatically closes without another enqueue',true);
    await open();await type('.vz-prefix','ack-manual_');await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    await cdp.clickAt('.vz-close');await cdp.poll("!document.querySelector('.vz-panel')",2000);
    assert.equal(await cdp.evaluate("!!document.querySelector('.vz-discard')"),false);
    check('acknowledged edited submission manually closes without discard confirmation',true);

    // Widen only the displayed catalogue so the real enum search is available;
    // the selected value and every submitted graph still use the stock fixture.
    // Close the clean draft before installing its mount-private fetch fixture.
    await open('flux-lora.png');await close();
    await cdp.evaluate(`(()=>{window.__presentationFetch=window.fetch;window.fetch=(url,options)=>window.__presentationFetch(url,options).then(async response=>{
      if(!String(url).includes('/features/variations/probe/'))return response;const data=await response.json();
       for(const row of data.enumParams??[])row.values=[...row.values,...Array.from({length:11},(_,i)=>'search-only-'+i)];
       for(const row of data.parameters??[])if(row.id==='20.lora_name'){row.values=[...row.values,...Array.from({length:11},(_,i)=>'search-only-'+i)];row.schema.options=row.values;}
      return new Response(JSON.stringify(data),{status:response.status})})})()`);
    await open('flux-lora.png',false);await addParameter(cdp,'20.lora_name');
    await held();await type('.vz-enum-filter','search-only-3');
    assert.deepEqual(await cdp.evaluate("[...document.querySelectorAll('.vz-enumrow[data-enum-id=\"20.lora_name\"] .vz-enum-opt-name')].map(el=>el.textContent)"),['detail.safetensors','search-only-3']);
    assert.equal((await release()).adopted,true);
    await cdp.poll("!document.querySelector('.vz-panel')",6000);
    await cdp.evaluate("window.fetch=window.__presentationFetch;window.__presentationFetch=null");
    check('enum search during a held Run is presentation only and cannot block acceptance or automatic close',true);

    await open();await type('.vz-prefix','before-held_');await held();await type('.vz-prefix','newer-edit_');
    await require('./run-result.cjs').assertRunSubmitted(cdp, await release());await stays();
    assert.equal(await cdp.evaluate("document.querySelector('.vz-prefix').value"),'newer-edit_');await dirtyClose();
    check('held genuine acknowledgement preserves newer edits and their discard guard',true);

    await open();await type('.vz-prefix','same-capture_');await held();
    await type('.vz-prefix','intermediate_');await type('.vz-prefix','same-capture_');
    await release();await stays();await dirtyClose();
    check('edit-and-revert revision fences the old acknowledgement',true);

    await open();await type('.vz-prefix','keep-editing_');await held();
    await cdp.clickAt('.vz-close');await cdp.poll("!!document.querySelector('.vz-discard')");await cdp.clickAt('.vz-keep');
    await release();await stays();await cdp.clickAt('.vz-close');await cdp.poll("!document.querySelector('.vz-panel')");
    check('Keep editing during a held Run invalidates future auto-close creation, but permits clean manual close',true);

    await open();await type('.vz-prefix','pending-decision_');await held();
    await cdp.clickAt('.vz-close');await cdp.poll("!!document.querySelector('.vz-discard')");await release();
    assert(await cdp.evaluate("!!document.querySelector('.vz-discard')"));await cdp.clickAt('.vz-keep');await stays();await dirtyClose();
    check('acknowledgement received under a pending leave decision cannot clear that protected draft',true);

    await open();await type('.vz-prefix','countdown_');await invoke('variations.run');await type('.vz-prefix','countdown-newer_');
    await stays();await dirtyClose();check('edits during the close countdown cancel it and stay dirty',true);

    await open();await type('.vz-prefix','active_');
    await toggleParameter(cdp,'9.steps');
    await type('.vz-slider-row[data-param-key="9.steps"] .vz-row-inc-input','1e');
    await toggleParameter(cdp,'9.steps');
    await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));await cdp.poll("!document.querySelector('.vz-panel')",6000);
    await open('flux-basic.png',false);
    assert.equal(await cdp.evaluate("!!document.querySelector('.vz-slider-row[data-param-key=\"9.steps\"] .vz-numeric-editor')"),false);
    await toggleParameter(cdp,'9.steps');
    assert.notEqual(await cdp.evaluate("document.querySelector('.vz-slider-row[data-param-key=\"9.steps\"] .vz-row-inc-input').value"),'1e');
    await toggleParameter(cdp,'9.steps');
    await close();check('successful Run closes; reopened numeric controls have fresh raw defaults',true);

    await open();await addParameter(cdp,'2.text');
    await type('.vz-text-values','{{dormant}}');await cdp.poll("!!document.querySelector('.vz-tpl-input')");await type('.vz-tpl-input','one; two');
    await type('.vz-text-values','literal submitted text');await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    await cdp.poll("!document.querySelector('.vz-panel')",6000);await open('flux-basic.png',false);
    await addParameter(cdp,'2.text');
    await type('.vz-text-values','{{dormant}}');await cdp.poll("!!document.querySelector('.vz-tpl-input')");
    assert.equal(await cdp.evaluate("document.querySelector('.vz-tpl-input').value"),'');
    await dirtyClose();check('successful literal text Run closes; dormant substitutions do not survive reopen',true);

    await open();await type('.vz-prefix','uncorrelated_');
    transport=await installRunTransport(cdp,[{id:'target',kind:'target'}, {id:'foreign',kind:'proof-header',action:'mutate',mutation:{name:'set',path:['acknowledgement','requestId'],value:'foreign'}}]);
    try {
    const count=(await enqueues()).length;await invoke('variations.run');await stays();
    assert(await cdp.evaluate("document.querySelector('.vz-messages').textContent.includes('binding, count or operation coverage mismatch')"));
    const record=await transport.snapshot();assert.deepEqual(record.rules.map(rule=>rule.matches),[1,1]);
    const target=JSON.parse(record.events.find(event=>event.kind==='target').responseText),proof=record.events.find(event=>event.kind==='proof-header');
    assert.equal(JSON.parse(proof.responseText).acknowledgement.requestId,target.requestId);
    assert.equal(JSON.parse(proof.deliveredText).requestId,target.requestId);
    assert.equal(JSON.parse(proof.deliveredText).acknowledgement.requestId,'foreign');
    const after=(await enqueues()).length;assert.equal(after-count,target.effectCounts.sent);assert(after>count);
    assert.equal(await cdp.evaluate("document.querySelector('.vz-prefix').value"),'uncorrelated_');
    await dirtyClose();assert.equal((await enqueues()).length,after);
    } finally { await transport.restore();transport=null; }
    check('actual queued work with foreign acknowledgement keeps edits and reports unavailable proof without retry',true);

    await invoke('variations.open',{ids:['fake:flux-basic.png','fake:flux-lora.png'],bulk:true});await addParameter(cdp,'9.denoise');
    await type('.vz-prefix','all-targets_');
    transport=await installRunTransport(cdp,[{id:'capture',kind:'capture'},{id:'target',kind:'target'},{id:'missing',kind:'proof-header',targetIndex:1,action:'mutate',mutation:{name:'splice',path:['operations'],index:0,count:1}}]);
    try {
    const before=(await enqueues()).length;
    const draft=await cdp.evaluate("[...document.querySelectorAll('.vz-panel input:not([type=file]),.vz-panel textarea,.vz-panel select')].map(el=>[el.value,el.checked])");
    const result=await invoke('variations.run');assert.notEqual(result.adopted,true);await stays();
    assert.deepEqual(await cdp.evaluate("[...document.querySelectorAll('.vz-panel input:not([type=file]),.vz-panel textarea,.vz-panel select')].map(el=>[el.value,el.checked])"),draft);
    const record=await transport.snapshot();assert.deepEqual(record.rules.map(rule=>rule.matches),[1,2,1]);
    const proof=record.events.find(event=>event.ruleId==='missing');
    assert.equal(JSON.parse(proof.deliveredText).operations.length,JSON.parse(proof.responseText).operations.length-1);
    const sent=record.events.filter(event=>event.kind==='target').reduce((sum,event)=>sum+JSON.parse(event.responseText).effectCounts.sent,0);
    assert(sent>0);assert.equal((await enqueues()).length-before,sent);
    await dirtyClose();assert.equal((await enqueues()).length-before,sent);
    } finally { await transport.restore();transport=null; }
    check('one invalid captured target keeps the entire batch draft unsent',true);

    await open();await type('.vz-slider-row[data-param-key="9.denoise"] .vz-row-inc-input','1e-1');
    await addParameter(cdp,'2.text');await type('.vz-text-values','First {{used}}.\n\nSecond {{used}}.\n');
    await cdp.poll("!!document.querySelector('.vz-tpl-input')");await type('.vz-tpl-input','cat; dog');
    const start=(await enqueues()).length;await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    const templateJobs=(await enqueues()).slice(start);assert.deepEqual([...new Set(templateJobs.map(job=>job.prompt['2'].inputs.text))],['First cat.\n\nSecond cat.\n','First dog.\n\nSecond dog.\n']);
    assert.equal(await cdp.evaluate("document.querySelector('.vz-row-inc-input').value"),'1e-1');
    await cdp.clickAt('.vz-close');await cdp.poll("!document.querySelector('.vz-panel')");
    check('valid raw increment spelling and contributing multiline-template entries are acknowledged without editor normalization',true);

    await open('flux-lora.png');await addParameter(cdp,'20.lora_name');
    await cdp.clickAt('.vz-enumrow[data-enum-id="20.lora_name"] .vz-enum-opt:last-child .checkbox');
    const enumStart=(await enqueues()).length;await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    const enumJobs=(await enqueues()).slice(enumStart);assert.deepEqual([...new Set(enumJobs.map(job=>job.prompt['20'].inputs.lora_name))],['detail.safetensors','other.safetensors']);
    assert(enumJobs.every(job=>job.prompt['21'].inputs.lora_name==='style.safetensors'));
    await cdp.clickAt('.vz-close');await cdp.poll("!document.querySelector('.vz-panel')");
    check('actual ordered per-node enum picks are acknowledged and permit clean close',true);

    await open('flux-controlnet.png');await addParameter(cdp,'43.image');
    await removeRecordedImage(cdp,'43.image');
    await pickInput(cdp, 'ref.png');
    await settledCount(cdp, { test: 'Number(count)>0' });
    const newStart=(await enqueues()).length;await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    assert((await enqueues()).slice(newStart).every(job=>job.prompt['43'].inputs.image==='ref.png'));
    await cdp.clickAt('.vz-close');await cdp.poll("!document.querySelector('.vz-panel')");
    check('actual selected existing input filename is acknowledged and permits clean close',true);

    await open('flux-controlnet.png');await addParameter(cdp,'43.image');
    await removeRecordedImage(cdp,'43.image');
    await cdp.poll("!!document.querySelector('.vz-imgfilespick')");
    await cdp.evaluate("(async()=>{const e=document.querySelector('.vz-imgfilespick'),data=new DataTransfer();for(const [name,fixture]of [['ack-a.png','flux-lora.png'],['ack-b.png','flux-controlnet.png']]){const bytes=await(await fetch('/api/collections/fake/entries/'+fixture+'/bytes')).arrayBuffer();data.items.add(new File([bytes],name,{type:'image/png'}))}e.files=data.files;window.__ackFiles=[...e.files];window.__ackInput=e;e.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await cdp.poll("document.querySelectorAll('[data-image-kind=upload]').length===2&&!document.querySelector('.vz-image-check')");
    await settledCount(cdp, { test: 'Number(count)>0' });
    const fileStart=(await enqueues()).length;await require('./run-result.cjs').assertRunSubmitted(cdp, await invoke('variations.run'));
    const fileJobs=(await enqueues()).slice(fileStart);assert.deepEqual([...new Set(fileJobs.map(job=>job.prompt['43'].inputs.image))],['ack-a.png','ack-b.png']);
    assert(await cdp.evaluate("document.querySelector('.vz-imgfilespick')===window.__ackInput && window.__ackFiles.length===2"));
    assert(await fileProbe.consumed('window.__ackFiles'), 'acknowledged Run consumed both original Files');
    await cdp.clickAt('.vz-close');await cdp.poll("!document.querySelector('.vz-panel')");
    check('actual validated uploads and accepted LoadImage writes acknowledge ordered native Files without replacing them',true);
  }finally{
    await fileProbe.restore();
    if(transport)await transport.restore();
    await cdp.evaluate("if(window.__presentationFetch)window.fetch=window.__presentationFetch");
    if(await cdp.evaluate("!!document.querySelector('.vz-panel')"))await close();
    await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({captureEnqueue:false})});
  }
};
