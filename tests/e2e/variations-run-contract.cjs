// Run contracts independent of draft lifetime: exact prompts, bounded sidebar,
// preflight rejection and heterogeneous target applicability.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { workPath } = require('./paths.cjs');
const { addParameter } = require('./variation-add-helpers.cjs');
const { installRunTransport } = require('./run-transport.cjs');
module.exports = async ({ cdp, ENGINE, FAKE, KZ, check }) => {
  const invoke = require('./variation-add-helpers.cjs').variationInvoker(cdp,KZ);
  const http = async (base,path,method='GET',body) => {
    const response = await fetch(base+path,{method,headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});
    assert(response.ok,`${path}: ${response.status}`); return response.json();
  };
  const jobs = () => http(FAKE,'/__test/enqueues');
  const open = async () => { await invoke('variations.open',{id:'fake:recipe_00001_.png'}); await addParameter(cdp,'9.denoise'); };
  const close = async () => { await cdp.clickAt('.vz-close'); await cdp.poll("!document.querySelector('.vz-panel')"); };
  const type = async (selector,text) => {
    await cdp.clickAt(selector); await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.select()})()`);
    await cdp.send('Input.insertText',{text}); await cdp.poll(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(text)}`);
  };
  const capture = async name => { const shot = await cdp.send('Page.captureScreenshot',{format:'png'}); fs.mkdirSync(workPath('artifacts'),{recursive:true}); fs.writeFileSync(workPath('artifacts',name+'.png'),Buffer.from(shot.data,'base64')); };
  const fixedSummary = async (expectOverflow=false) => {
    await cdp.evaluate('document.querySelector(".vz-run").focus()');
    const geometry=await cdp.evaluate(`(()=>{const box=selector=>document.querySelector(selector).getBoundingClientRect(),column=document.querySelector('.vz-right'),sidebar=column.getBoundingClientRect(),run=box('.vz-run'),status=box('.vz-status-group'),spinner=box('.vz-submission-slot'),scaling=box('.vz-input-scaling'),title=document.querySelector('.vz-title'),panel=box('.vz-panel'),left=box('.vz-left'),messages=document.querySelector('.vz-messages'),body=column.querySelector('.vz-sidebar-body');return{contained:[...column.children].every(element=>{const box=element.getBoundingClientRect();return box.top>=sidebar.top-1&&box.bottom<=sidebar.bottom+1}),unclipped:[...column.querySelectorAll('.single-line-text')].every(element=>element.scrollHeight<=element.clientHeight+1),title:title.scrollHeight<=title.clientHeight+1,anchored:Math.abs(run.bottom-sidebar.bottom)<1,withinDialog:sidebar.top>=panel.top&&sidebar.bottom<=panel.bottom&&sidebar.right<=panel.right,sameRow:Math.abs(left.top-sidebar.top)<1&&Math.abs(left.bottom-sidebar.bottom)<1,otherRowsFit:[...column.children].filter(element=>element!==messages&&element!==body).every(element=>element.scrollHeight<=element.clientHeight+1),intrinsicBodyRows:[...body.children].every(element=>element.scrollHeight<=element.clientHeight+1),ownedBody:body.clientHeight>0&&getComputedStyle(body).overflowY==='auto',oneMessage:column.querySelectorAll('.vz-messages').length===1,hasMessage:!!messages.textContent.trim(),messageHeight:messages.clientHeight,messageScroll:messages.scrollHeight,messageOverflow:getComputedStyle(messages).overflowY,sidebarHeight:sidebar.height,messageAbove:[status,spinner,scaling,run].every(element=>element.left>=sidebar.left&&element.right<=sidebar.right)&&status.top>=sidebar.top&&status.bottom<=spinner.top&&spinner.bottom<=scaling.top&&scaling.bottom<=run.top&&run.bottom<=sidebar.bottom}})()`);
    const rows=await cdp.evaluate("[...document.querySelectorAll('.vz-right .single-line-text')].map(element=>({class:element.className,text:element.textContent,height:element.clientHeight,scroll:element.scrollHeight,line:getComputedStyle(element).lineHeight,shrink:getComputedStyle(element).flexShrink}))");
    assert(geometry.contained&&geometry.unclipped&&geometry.title&&geometry.anchored,JSON.stringify({geometry,rows}));
    const shell=await cdp.evaluate(`(()=>{const panel=document.querySelector('.vz-panel').getBoundingClientRect(),outer=document.querySelector('.vz-root > .modal-panel').getBoundingClientRect(),title=document.querySelector('.vz-title').getBoundingClientRect(),close=document.querySelector('.vz-close').getBoundingClientRect();return{panel:panel.toJSON(),outer:outer.toJSON(),contained:panel.left>=outer.left&&panel.right<=outer.right&&panel.top>=outer.top&&panel.bottom<=outer.bottom,viewport:outer.left>=0&&outer.right<=innerWidth&&outer.top>=0&&outer.bottom<=innerHeight,titleLeads:Math.abs(title.top-close.top)<20&&title.left<close.left,closeInside:close.left>=panel.left&&close.right<=panel.right&&close.top>=panel.top&&close.bottom<=panel.bottom}})()`);
    assert(shell.contained&&shell.viewport&&shell.titleLeads&&shell.closeInside,JSON.stringify(shell));
    assert(geometry.withinDialog&&geometry.sameRow&&geometry.otherRowsFit&&geometry.intrinsicBodyRows&&geometry.ownedBody&&geometry.oneMessage&&geometry.messageAbove,JSON.stringify({geometry,rows}));
    assert(!geometry.hasMessage||geometry.messageHeight>0,JSON.stringify(geometry));
    assert(geometry.messageHeight<=geometry.sidebarHeight*.4+1,JSON.stringify(geometry));
    assert(await cdp.evaluate("(()=>{const body=document.querySelector('.vz-sidebar-body'),saved=body.scrollTop,box=body.getBoundingClientRect();body.scrollTop=0;const first=body.firstElementChild.getBoundingClientRect().top>=box.top-1;body.scrollTop=body.scrollHeight;const last=body.lastElementChild.getBoundingClientRect().bottom<=box.bottom+1;body.scrollTop=saved;return first&&last})()"));
    if(expectOverflow){
      assert(await cdp.evaluate("(()=>{const content=document.querySelector('.vz-message-content');return getComputedStyle(content).webkitLineClamp==='3'&&content.scrollHeight>content.clientHeight&&content.parentElement.title.length>2000})()"));
    }
  };
  const graph = {
    '470': {class_type:'LoadImage',inputs:{image:'canny.png'}},
    '475': {class_type:'LoadImage',inputs:{image:'canny.png'}},
    '9': {class_type:'BasicScheduler',inputs:{denoise:1,steps:20,scheduler:'simple'}},
    '2': {class_type:'CLIPTextEncode',inputs:{text:'original prompt'}},
    '461': {class_type:'SaveImage',inputs:{filename_prefix:'recipe',images:['470',0]}},
  };
  await http(FAKE,'/__test/activity','POST',{captureEnqueue:true,publish:[{name:'recipe_00001_.png',fixture:'flux-basic.png',graph,mtime:2100000100},{name:'recipe-b.png',fixture:'flux-basic.png',graph,mtime:2100000099}]});
  await cdp.evaluate("(async()=>{await fetch('/api/collections/fake/entries/recipe_00001_.png/bytes')})()");
  await cdp.evaluate(`(()=>{window.__recipeCreate=URL.createObjectURL;window.__recipeRevoke=URL.revokeObjectURL;window.__recipeURLs=[];window.__recipeRevoked=[];
    URL.createObjectURL=file=>{const url=window.__recipeCreate(file);window.__recipeURLs.push({url,file});return url};URL.revokeObjectURL=url=>{window.__recipeRevoked.push(url);window.__recipeRevoke(url)}})()`);
  try {
    await open();await fixedSummary(); await type('.vz-suffix','_naming-suffix'); const namingStart=(await jobs()).length;
    assert.equal((await invoke('variations.run')).adopted,true);
    const namingJobs=(await jobs()).slice(namingStart);assert.equal(namingJobs.length,3);
    assert(namingJobs.every(job=>job.prompt['461'].inputs.filename_prefix==='recipe_00001__naming-suffix_'+job.prompt['9'].inputs.denoise));
    await cdp.poll("!document.querySelector('.vz-panel')",6000);await open();
    assert.equal(await cdp.evaluate("document.querySelector('.vz-suffix').value"),'');
    check('Run naming suffix reaches every actual prompt and automatically closes',true);
    await cdp.poll("!!document.querySelector('[data-catalogue-id=\"475.image\"]')");
    await addParameter(cdp,'9.steps');
    await cdp.clickAt('[data-param-key="9.steps"] .noUi-handle[data-handle="0"]');await cdp.keyTrusted('ArrowRight',{vk:39});
    await cdp.evaluate("window.__recipeRange=document.querySelector('[data-param-key=\"9.steps\"] .noUi-handle[data-handle=\"0\"]').getAttribute('aria-valuenow')");
    await type('[data-param-key="9.steps"] .vz-row-inc-input','1e');await cdp.clickAt('[data-param-key="9.steps"] .vz-parameter-remove');
    await addParameter(cdp,'9.scheduler');await cdp.clickAt('[data-enum-id="9.scheduler"] .vz-enum-opt:last-child .checkbox');await cdp.clickAt('[data-enum-id="9.scheduler"] .vz-parameter-remove');
    await addParameter(cdp,'2.text');await type('.vz-text-values','{{parked}}');await type('.vz-tpl-input','one; two');await type('.vz-text-values','literal submitted');
    for(const id of ['470.image','475.image'])await addParameter(cdp,id);
    await require('./variation-add-helpers.cjs').removeRecordedImage(cdp,'470.image');
    const { testPng } = await import('../helpers/png.mjs');
    const fileBytes=[0,1,2].map(index=>Buffer.from(testPng(48,32,[index*80,60,120,255])).toString('base64'));
    await cdp.evaluate(`(async()=>{const bytes=await(await fetch('/api/collections/fake/entries/flux-lora.png/bytes')).arrayBuffer(),encoded=${JSON.stringify(fileBytes)};
      window.__recipeFiles=['#%.png','question?.png','spaces Ω [input].png'].map((name,index)=>new File([Uint8Array.from(atob(encoded[index]),c=>c.charCodeAt(0))],name,{type:'image/png'}));
      window.__recipeDormant=new File([bytes],'dormant.png',{type:'image/png'});
      for(const [id,files] of [['470.image',window.__recipeFiles],['475.image',[window.__recipeDormant]]]){const input=document.querySelector('[data-image-id="'+id+'"] .vz-imgfilespick'),dt=new DataTransfer();files.forEach(file=>dt.items.add(file));input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}))}})()`);
    await cdp.poll("document.querySelectorAll('[data-image-kind=upload]').length===4&&!document.querySelector('.vz-image-check')");
    await cdp.clickAt('[data-image-id="475.image"] .vz-parameter-remove');
    await cdp.poll("!document.querySelector('[data-image-id=\"475.image\"]')");
    await cdp.clickAt('[data-param-key="9.denoise"] .vz-parameter-remove');
    await cdp.poll("!document.querySelector('[data-param-key=\"9.denoise\"]')");
    await type('.vz-suffix','_{470.image}');await cdp.poll("!document.querySelector('.vz-image-check')");
    await capture('recipe-captured');const before=(await jobs()).length;
    assert.equal((await invoke('variations.run')).adopted,true);
    const submitted=(await jobs()).slice(before);assert.equal(submitted.length,3);
    assert.deepEqual(submitted.map(job=>job.prompt['470'].inputs.image),['#%.png','question?.png','spaces Ω [input].png']);
    assert(submitted.every(job=>job.prompt['9'].inputs.steps===20&&job.prompt['475'].inputs.image==='canny.png'&&job.prompt['2'].inputs.text==='literal submitted'));
    assert.deepEqual(submitted.map(job=>job.prompt['461'].inputs.filename_prefix),submitted.map(job=>'recipe_00001__'+job.prompt['470'].inputs.image.replace(/\.[^.]+$/,'')+'_'+job.prompt['470'].inputs.image.replace(/\.[^.]+$/,'')));
    await cdp.poll("!document.querySelector('.vz-panel')",6000);
    assert(await cdp.evaluate("window.__recipeURLs.every(item=>window.__recipeRevoked.includes(item.url))"));
    check('Run sends three exact hostile-name graphs; disabled rows stay unapplied and object URLs retire on close',true);
    await open();

    // Enabled-empty and unresolved naming reject without a single fake enqueue.
    await addParameter(cdp,'475.image');await cdp.poll("!!document.querySelector('[data-image-id=\"475.image\"].on .vz-parameter-remove')");
    await require('./variation-add-helpers.cjs').removeRecordedImage(cdp,'475.image');
    await cdp.poll("document.querySelectorAll('[data-image-id=\"475.image\"] .vz-image-tile').length===0");
    let count=(await jobs()).length;assert.equal((await invoke('variations.run')).status,'invalid');assert.equal((await jobs()).length,count);
    assert(await cdp.evaluate("document.querySelector('.vz-messages').textContent.includes('at least one image')"));
    await cdp.clickAt('[data-image-id="475.image"] .vz-parameter-remove');await cdp.poll("!document.querySelector('[data-image-id=\"475.image\"]')");
    await type('.vz-suffix','_{unknown}');
    count=(await jobs()).length;await invoke('variations.run');assert.equal((await jobs()).length,count);
    assert(await cdp.evaluate("document.querySelector('.vz-messages').textContent.includes('token')"),await cdp.evaluate("document.querySelector('.vz-messages').textContent"));
    await fixedSummary();await capture('recipe-preflight');
    await type('.vz-suffix','');
    const transport=await installRunTransport(cdp,[{id:'long-error',kind:'target',action:'fail',status:400,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({error:'Long preflight reason: '+('This operation cannot be applied. '.repeat(200))})}]);
    try{count=(await jobs()).length;await invoke('variations.run');assert.equal((await jobs()).length,count);await fixedSummary(true);await capture('recipe-long-error');assert.deepEqual((await transport.snapshot()).rules,[{id:'long-error',matches:1}]);}
    finally{await transport.restore();}
    check('recipe layout: normal, preflight and long-error states keep intrinsic content reachable through the sidebar body, bounded messages directly above pinned Run',true);
    await type('.vz-suffix','_{470.image}');
    await addParameter(cdp,'470.image');
    await require('./variation-add-helpers.cjs').removeRecordedImage(cdp,'470.image');
    await cdp.evaluate(`(async()=>{const bytes=await(await fetch('/api/collections/fake/entries/flux-lora.png/bytes')).arrayBuffer(),input=document.querySelector('[data-image-id="470.image"] .vz-imgfilespick'),dt=new DataTransfer();dt.items.add(new File([bytes],'x'.repeat(196)+'.png',{type:'image/png'}));input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await cdp.poll("!!document.querySelector('[data-image-id=\"470.image\"].on .vz-parameter-remove')&&!document.querySelector('.vz-image-check')");count=(await jobs()).length;
    await require('./variation-add-helpers.cjs').settledCount(cdp);
    const displayedExample=await cdp.evaluate("document.querySelector('.vz-output-example').textContent");
    assert.equal((await invoke('variations.run')).adopted,true);
    const longJobs=(await jobs()).slice(count);assert(longJobs.length>0);
    assert.equal(longJobs[0].prompt['461'].inputs.filename_prefix,displayedExample);
    assert(longJobs.every(job=>job.prompt['461'].inputs.filename_prefix==='recipe_00001__'+'x'.repeat(19)+'~'+'x'.repeat(20)+'_'+job.prompt['9'].inputs.denoise));
    await close();await open();
    await type('.vz-prefix','p'.repeat(210));await type('.vz-suffix','');
    count=(await jobs()).length;await invoke('variations.run');assert.equal((await jobs()).length,count);
    // The separate automatic denoise suffix contributes five bytes to the 210 manual bytes.
    assert(await cdp.evaluate("(()=>{const text=document.querySelector('.vz-messages').textContent;return text.includes('215')&&text.includes('200')&&text.includes('bytes')})()"),await cdp.evaluate("document.querySelector('.vz-messages').textContent"));
    await cdp.clickAt('.vz-close');await cdp.poll("!!document.querySelector('.vz-discard')");await cdp.clickAt('.vz-discard-confirm');await cdp.poll("!document.querySelector('.vz-panel')");
    check('recipe preflight: enabled-empty, unknown naming and literal affix overflow reject with zero jobs; a 200-character image filename queues with a bounded token',true);

    const missing=structuredClone(graph);delete missing['9'].inputs.steps;
    await http(FAKE,'/__test/activity','POST',{publish:[{name:'recipe-batch-full.png',fixture:'flux-basic.png',graph},{name:'recipe-batch-missing.png',fixture:'flux-basic.png',graph:missing}]});
    await cdp.evaluate("(async()=>{for(const name of ['recipe-batch-full.png','recipe-batch-missing.png'])await fetch('/api/collections/fake/entries/'+name+'/bytes')})()");
    await invoke('variations.open',{ids:['fake:recipe-batch-full.png','fake:recipe-batch-missing.png'],bulk:true});await addParameter(cdp,'9.denoise');
    await addParameter(cdp,'9.steps');await type('.vz-suffix','');
    count=(await jobs()).length;const batch=await invoke('variations.run');assert.equal(batch.adopted,true);
    const batchJobs=(await jobs()).slice(count);assert.equal(batchJobs.length,batch.submitted);
    const fullJobs=batchJobs.filter(job=>job.extra_data.extra_pnginfo.kz.source==='fake:recipe-batch-full.png'),missingJobs=batchJobs.filter(job=>job.extra_data.extra_pnginfo.kz.source==='fake:recipe-batch-missing.png');
    assert(fullJobs.length>0&&missingJobs.length>0);assert(fullJobs.every(job=>Object.hasOwn(job.extra_data.extra_pnginfo.kz.params,'9.steps')));assert(missingJobs.every(job=>!Object.hasOwn(job.prompt['9'].inputs,'steps')&&!Object.hasOwn(job.extra_data.extra_pnginfo.kz.params,'9.steps')));
    await cdp.poll("!document.querySelector('.vz-panel')",6000);
    check('Run applicability: heterogeneous batch explicitly excludes absent relative numeric work and closes only after both targets accept',true);
  } finally {
    await cdp.evaluate("if(window.__recipeCreate){URL.createObjectURL=window.__recipeCreate;URL.revokeObjectURL=window.__recipeRevoke}");
    if(await cdp.evaluate("!!document.querySelector('.vz-panel')")){await cdp.evaluate(`(async()=>{${KZ}.handles.invoke('variations.close');return true})()`);if(await cdp.evaluate("!!document.querySelector('.vz-discard')"))await cdp.clickAt('.vz-discard-confirm');}
    await http(FAKE,'/__test/activity','POST',{captureEnqueue:false});
  }
};
