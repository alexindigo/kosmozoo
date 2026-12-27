// Contract consumers: metadata is not editable work, and effects retain one origin.
const assert=require('node:assert/strict');
const { freshRecipe } = require('./recipe-helpers.cjs');
const { addParameter, settledCount, installFileIdentityProbe } = require('./variation-add-helpers.cjs');
const { installRunTransport } = require('./run-transport.cjs');
async function waitForUploadGate(base,{read=fetch,pause=require('node:timers/promises').setTimeout,signal=AbortSignal.timeout(20000)}={}) {
  while(true){
    const response=await read(base+'/__fixture/upload-gate',{signal});assert(response.ok);
    const gate=await response.json();if(gate?.reached)return gate;
    await pause(25,undefined,{signal});
  }
}
function startLifecycleRun(cdp, store) {
  return cdp.evaluate(`(async()=>{
    window.__lifecycleRunOutcome={state:'pending'};
    window.__lifecycleRun=${store}.handles.invoke('variations.run');
    window.__lifecycleRun.then(value=>window.__lifecycleRunOutcome={state:'settled',value},
      error=>window.__lifecycleRunOutcome={state:'rejected',error:String(error)});
    return true;
  })()`);
}
async function lifecycleUploadGate(cdp, base, { wait = waitForUploadGate, report = console.error } = {}) {
  try { return await wait(base); }
  catch (error) {
    try {
      report('lifecycle upload gate failure', await cdp.evaluate(`({
        outcome:window.__lifecycleRunOutcome,
        count:document.querySelector('.vz-count')?.textContent,
        busy:document.querySelector('.vz-count')?.getAttribute('aria-busy'),
        disabled:document.querySelector('.vz-run')?.disabled,
        messages:document.querySelector('.vz-messages')?.textContent
      })`));
    } catch (diagnosticError) { report('lifecycle diagnostic unavailable', diagnosticError.message); }
    throw error;
  }
}
module.exports=async({cdp,ENGINE,FAKE,KZ,check})=>{
  const invoke=require('./variation-add-helpers.cjs').variationInvoker(cdp,KZ);
  const http=async(base,path,method='GET',body)=>{const r=await fetch(base+path,{method,headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});assert(r.ok,`${path}: ${r.status}`);return r.json()};
  const type=async(selector,text)=>{await cdp.clickAt(selector);await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.select()})()`);await cdp.send('Input.insertText',{text});await cdp.poll(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(text)}`)};
  const dismiss=async()=>{if(!await cdp.evaluate("!!document.querySelector('.vz-panel')"))return;await cdp.evaluate(`(async()=>{window.__lifecycleLeave=${KZ}.handles.invoke('variations.close');return true})()`);if(await cdp.evaluate("!!document.querySelector('.vz-discard')"))await cdp.clickAt('.vz-discard-confirm');await cdp.poll("!document.querySelector('.vz-panel')")};
  const OTHER='http://'+await cdp.evaluate(`(async()=>${KZ}.state.hosts.another.address)()`);
  let alias=false,transport=null,uploadGate=false;
  await http(FAKE,'/__test/activity','POST',{captureEnqueue:true});
  const fileProbe = await installFileIdentityProbe(cdp);
  try{
    await cdp.evaluate("(async()=>{await fetch('/api/collections/fake/entries/flux-controlnet.png/bytes')})()");
    await invoke('variations.open',{id:'fake:flux-controlnet.png'});await cdp.poll("document.querySelectorAll('.vz-catalogue-row').length>0");
    await freshRecipe(cdp);await invoke('variations.close');await cdp.poll("!document.querySelector('.vz-panel')");
    await cdp.evaluate(`(()=>{window.__lifecycleFetch=window.fetch;window.__inputs=null;window.fetch=async(url,options)=>{
      if(String(url).includes('/entries?kind=input'))return new Promise(resolve=>window.__inputs=()=>window.__lifecycleFetch(url,options).then(resolve));
      return window.__lifecycleFetch(url,options)}})()`);
    transport=await installRunTransport(cdp,[{id:'completion',kind:'target',action:'hold'}]);
    await invoke('variations.open',{id:'fake:flux-controlnet.png'});
    await cdp.poll("document.querySelectorAll('.vz-catalogue-row').length>0&&typeof window.__inputs==='function'");
    await addParameter(cdp,'9.denoise');
    await type('.vz-prefix','lifecycle-clean-defaults_');
    const before=(await http(FAKE,'/__test/enqueues')).length;
    await settledCount(cdp);
    await cdp.evaluate(`(async()=>{window.__lifecycleRun=${KZ}.handles.invoke('variations.run');return true})()`);
    await transport.waitForMatch('completion');await cdp.evaluate('window.__inputs();window.__inputs=null');
    await cdp.poll("!!document.querySelector('[data-catalogue-id=\"43.image\"]')");
    await transport.release('completion');
    await require('./run-result.cjs').assertRunSubmitted(cdp, await cdp.evaluate('window.__lifecycleRun'));
    assert.deepEqual((await transport.snapshot()).rules,[{id:'completion',matches:1}]);
    await transport.restore();transport=null;await cdp.evaluate('window.fetch=window.__lifecycleFetch;window.__lifecycleFetch=null');
    await cdp.poll("!document.querySelector('.vz-panel')",6000);assert((await http(FAKE,'/__test/enqueues')).length>before);
    check('lifecycle: actual submitted work closes after clean late input defaults, without a synthetic edit or discard',true);

    await invoke('variations.open',{id:'fake:flux-controlnet.png'});await addParameter(cdp,'9.denoise');
    await type('.vz-slider-row[data-param-key="9.denoise"] .vz-row-inc-input','1e-1');
    await cdp.clickAt('.vz-slider-row[data-param-key="9.denoise"] .noUi-handle[data-handle="0"]');await cdp.keyTrusted('ArrowRight',{vk:39});
    await cdp.clickAt('.vz-slider-row[data-param-key="9.denoise"] .noUi-handle[data-handle="1"]');await cdp.keyTrusted('ArrowLeft',{vk:37});
    await addParameter(cdp,'43.image');
    await require('./variation-add-helpers.cjs').removeRecordedImage(cdp,'43.image');
    await cdp.poll("!!document.querySelector('.vz-imgfilespick')");
    await cdp.evaluate("(async()=>{const e=document.querySelector('.vz-imgfilespick'),dt=new DataTransfer();for(const [name,fixture]of [['lifecycle-combined-a.png','flux-lora.png'],['lifecycle-combined-b.png','flux-controlnet.png']]){const bytes=await(await fetch('/api/collections/fake/entries/'+fixture+'/bytes')).arrayBuffer();dt.items.add(new File([bytes],name,{type:'image/png'}))}e.files=dt.files;window.__combinedInput=e;window.__combinedFiles=[...e.files];e.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await addParameter(cdp,'9.scheduler');await cdp.clickAt('.vz-enumrow[data-enum-id="9.scheduler"] .vz-enum-opt:last-child .checkbox');
    await addParameter(cdp,'2.text');await type('.vz-textrow[data-text-id="2.text"] .vz-text-values','  First {{used}}.\n\nSecond {{used}}.\n');
    await cdp.poll("!!document.querySelector('.vz-tpl-input')");await type('.vz-tpl-input','cat; dog');await type('.vz-prefix','combined_');await type('.vz-suffix','_result');
    const combinedStart=(await http(FAKE,'/__test/enqueues')).length,combined=await invoke('variations.run');await require('./run-result.cjs').assertRunSubmitted(cdp, combined);assert.equal(combined.adopted,true);
    const combinedJobs=(await http(FAKE,'/__test/enqueues')).slice(combinedStart);assert.equal(combinedJobs.length,16);
    assert.deepEqual([...new Set(combinedJobs.map(job=>job.prompt['43'].inputs.image))],['lifecycle-combined-a.png','lifecycle-combined-b.png']);
    assert.deepEqual([...new Set(combinedJobs.map(job=>job.prompt['2'].inputs.text))].sort(),['  First cat.\n\nSecond cat.\n','  First dog.\n\nSecond dog.\n'].sort());
    assert.deepEqual([...new Set(combinedJobs.map(job=>job.prompt['9'].inputs.scheduler))],['simple','exponential']);
    assert(await cdp.evaluate("document.querySelector('.vz-imgfilespick')===window.__combinedInput&&window.__combinedFiles.length===2"));
    assert(await fileProbe.consumed('window.__combinedFiles'), 'Combined Run consumes both exact selected Files');
    assert.equal(await cdp.evaluate("document.querySelector('.vz-slider-row[data-param-key=\"9.denoise\"] .vz-row-inc-input').value"),'1e-1');
    await cdp.poll("!document.querySelector('.vz-panel')",6000);check('lifecycle: one combined numeric/File/enum/multiline-template/naming configuration reaches 16 exact graphs and clean closure',true);

    // Reconstruct this known fixture's graph through its retained history/PNG source.
    const history=await http(FAKE,'/api/history');
    const item=Object.values(history).find(entry=>entry.outputs?.['9']?.images?.some(image=>image.filename==='flux-controlnet.png'));
    assert(item);const graph=structuredClone(item.prompt[2]);graph['2'].inputs.text='a|b';graph['42'].inputs.text='c';
    await http(FAKE,'/__test/activity','POST',{publish:[{name:'lifecycle-tuple.png',fixture:'flux-controlnet.png',graph,mtime:2100000000}]});
    await cdp.evaluate("(async()=>{await fetch('/api/collections/fake/entries/lifecycle-tuple.png/bytes')})()");
    await invoke('variations.open',{id:'fake:lifecycle-tuple.png'});
    for(const id of ['2.text','42.text'])await addParameter(cdp,id);
    await type('.vz-textrow[data-text-id="2.text"] .vz-text-values','a');await type('.vz-textrow[data-text-id="42.text"] .vz-text-values','b|c');
    await settledCount(cdp, '1');const tupleStart=(await http(FAKE,'/__test/enqueues')).length;
    assert.equal((await invoke('variations.run')).submitted,1);
    const tupleJobs=(await http(FAKE,'/__test/enqueues')).slice(tupleStart);assert.equal(tupleJobs.length,1);assert.equal(tupleJobs[0].prompt['2'].inputs.text,'a');assert.equal(tupleJobs[0].prompt['42'].inputs.text,'b|c');
    await cdp.poll("!document.querySelector('.vz-panel')",6000);check('lifecycle: distinct arbitrary-text tuples count once, reach the actual backend unchanged, and close',true);

    const address=new URL(FAKE).host,otherAddress=new URL(OTHER).host;
    await http(ENGINE,'/api/collections','POST',{name:'lifecycle-owner',address});alias=true;
    await cdp.poll(`(async()=>${KZ}.state.hosts['lifecycle-owner']?.address===${JSON.stringify(address)})()`);
    await cdp.evaluate("(async()=>{await fetch('/api/collections/lifecycle-owner/entries/flux-controlnet.png/bytes')})()");
    await invoke('variations.open',{id:'lifecycle-owner:flux-controlnet.png'});await addParameter(cdp,'43.image');
    await require('./variation-add-helpers.cjs').removeRecordedImage(cdp,'43.image');
    await cdp.poll("!!document.querySelector('.vz-imgfilespick')");
    await cdp.evaluate("(async()=>{const e=document.querySelector('.vz-imgfilespick'),dt=new DataTransfer(),bytes=await(await fetch('/api/collections/fake/entries/flux-controlnet.png/bytes')).arrayBuffer();dt.items.add(new File([bytes],'lifecycle-handoff.png',{type:'image/png'}));e.files=dt.files;window.__lifecycleInput=e;window.__lifecycleFiles=[...e.files];e.dispatchEvent(new Event('change',{bubbles:true}))})()");
    const otherBytes=await(await fetch(OTHER+'/api/view?type=output&filename=flux-lora.png')).arrayBuffer();
    const form=new FormData();form.append('image',new Blob([otherBytes]),'lifecycle-handoff.png');assert((await fetch(OTHER+'/api/upload/image',{method:'POST',body:form})).ok);
    await http(OTHER,'/__test/activity','POST',{captureEnqueue:true});const replacementStart=(await http(OTHER,'/__test/enqueues')).length;
    await http(FAKE,'/__fixture/upload-gate','POST',{action:'arm',name:'lifecycle-handoff.png'});uploadGate=true;
    await cdp.poll("document.querySelectorAll('[data-image-kind=upload]').length===1&&!document.querySelector('.vz-image-check')");
    await settledCount(cdp, { test: 'Number(count)>0' });
    await startLifecycleRun(cdp,KZ);
    const gate=await lifecycleUploadGate(cdp,FAKE);
    assert.equal(gate.name,'lifecycle-handoff.png');assert.equal(gate.released,false);
    assert.equal(gate.receipt.name,'lifecycle-handoff.png');assert.equal(gate.receipt.status,200);
    const uploadedName=gate.receipt.response.name;
    const oldBytes=Buffer.from(await(await fetch(FAKE+'/api/view?type=input&filename='+encodeURIComponent(uploadedName))).arrayBuffer());
    const selectedBytes=await cdp.evaluate('(async()=>Array.from(new Uint8Array(await window.__lifecycleFiles[0].arrayBuffer())))()');
    assert.equal(gate.receipt.size,selectedBytes.length);assert.deepEqual(oldBytes,Buffer.from(selectedBytes));
    await http(ENGINE,'/api/collections/lifecycle-owner','DELETE');alias=false;
    await http(ENGINE,'/api/collections','POST',{name:'lifecycle-owner',address:otherAddress});alias=true;
    await cdp.poll(`(async()=>${KZ}.state.hosts['lifecycle-owner']?.address===${JSON.stringify(otherAddress)})()`);
    await http(FAKE,'/__fixture/upload-gate','POST',{action:'release'});assert.equal((await cdp.evaluate('window.__lifecycleRun')).status,'failed');
    assert.equal((await http(OTHER,'/__test/enqueues')).length,replacementStart);
    assert.deepEqual(Buffer.from(await(await fetch(OTHER+'/api/view?type=input&filename=lifecycle-handoff.png')).arrayBuffer()),Buffer.from(otherBytes));
    assert(await cdp.evaluate("!!document.querySelector('.vz-panel')&&document.querySelector('.vz-imgfilespick')===window.__lifecycleInput&&window.__lifecycleFiles.length===1&&!!document.querySelector('[data-image-kind=\"upload\"][data-image-name=\"lifecycle-handoff.png\"]')"));
    assert(await fileProbe.consumed('window.__lifecycleFiles'), 'Interrupted Run uploaded the exact original File');
    assert(await cdp.evaluate("document.querySelector('.vz-messages').textContent.includes('changed')"));
    await dismiss();check('lifecycle: source replacement after exact original File upload cannot dispatch on the replacement and preserves selection/widget identity',true);
  }finally{
    await fileProbe.restore();
    if(uploadGate)await http(FAKE,'/__fixture/upload-gate','DELETE');
    if(transport)await transport.restore();
    await cdp.evaluate('window.__inputs?.();if(window.__lifecycleFetch)window.fetch=window.__lifecycleFetch');await dismiss();
    if(alias)await http(ENGINE,'/api/collections/lifecycle-owner','DELETE');
    await http(FAKE,'/__test/activity','POST',{captureEnqueue:false});await http(OTHER,'/__test/activity','POST',{captureEnqueue:false});
  }
};
module.exports.waitForUploadGate=waitForUploadGate;
module.exports.startLifecycleRun=startLifecycleRun;
module.exports.lifecycleUploadGate=lifecycleUploadGate;
