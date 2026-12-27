// Real pointer selection followed by the shared scroll workload. Reference
// membership must not wait for advisory byte reads or background editor work.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { sleep } = require('./cdp.cjs');
const { settledCount } = require('./variation-add-helpers.cjs');
const { canonicalEntryUrl, recordEntryRead, assertExactEntryReads, installEntryReplyHold } = require('./entry-read-helpers.cjs');

function scrollTurn(elapsed, visited, atEnd) {
  if (atEnd && visited < 100) throw new Error(`Listing ended after ${visited} distinct tiles; at least 100 required`);
  return elapsed >= 3000 && visited >= 100;
}

function viewportPainted(tiles) {
  return tiles.length > 0 && tiles.every(tile =>
    tile.complete && tile.naturalWidth > 0 && tile.opacity > 0);
}

function viewportPaintState() {
  const list = document.querySelector('.vz-input-list');
  if (!list) return [];
  const viewport = list.getBoundingClientRect();
  return [...list.querySelectorAll('.vz-input-option')].filter(tile => {
    const rect = tile.getBoundingClientRect();
    return rect.bottom > viewport.top && rect.top < viewport.bottom &&
      rect.right > viewport.left && rect.left < viewport.right;
  }).map(tile => {
    const image = tile.querySelector('img');
    return { name: tile.dataset.inputName, complete: !!image?.complete,
      naturalWidth: image?.naturalWidth ?? 0,
      opacity: image ? Number(getComputedStyle(image).opacity) : 0 };
  });
}

async function waitViewportPaint(page) {
  await page.poll(`(${viewportPainted})((${viewportPaintState})())`, 30000);
  return page.evaluate(`(${viewportPaintState})()`);
}

const scroll = page => page.evaluate(`(async()=>{
  const list=document.querySelector('.vz-input-list'), seen=new Map(), tasks=[], frames=[];
  const observer=new PerformanceObserver(entries=>tasks.push(...entries.getEntries().map(e=>({start:e.startTime,duration:e.duration}))));
  observer.observe({type:'longtask'});
  let previous=null,maxMounted=0,maxAbove=0,maxBelow=0,landing=null,turn=null;
  const sample=now=>{
    if(previous!==null)frames.push(now-previous);previous=now;
    const viewport=list.getBoundingClientRect(),options=list.querySelectorAll('.vz-input-option');
    maxMounted=Math.max(maxMounted,options.length);
    let above=0,below=0;
    for(const tile of options){const r=tile.getBoundingClientRect(),img=tile.querySelector('img');
      if(r.bottom<=viewport.top){above++;continue}if(r.top>=viewport.bottom){below++;continue}
      const name=tile.dataset.inputName;
      if(!seen.has(name))seen.set(name,{name,visible:now,paint:null});
      const item=seen.get(name);
      if(item.paint===null&&img?.complete&&img.naturalWidth>0&&Number(getComputedStyle(img).opacity)>0)item.paint=now;
    }
    maxAbove=Math.max(maxAbove,above);maxBelow=Math.max(maxBelow,below);
  };
  const height=list.clientHeight,start=performance.now(),origin=list.scrollTop;
  await new Promise((resolve,reject)=>{const frame=now=>{
    const elapsed=now-start;
    list.scrollTop=origin+(turn===null?elapsed:Math.max(0,2*turn-elapsed))/1000*height*4;
    sample(now);
    if(turn===null){
      try { if((${scrollTurn})(elapsed,seen.size,list.scrollTop+list.clientHeight>=list.scrollHeight-1))turn=elapsed; }
      catch(error){observer.disconnect();reject(error);return}
    }
    if(turn!==null&&!landing){const v=list.getBoundingClientRect(),tiles=[...list.querySelectorAll('.vz-input-option')].filter(t=>{const r=t.getBoundingClientRect();return r.bottom>v.top&&r.top<v.bottom});landing={visible:tiles.length,painted:tiles.filter(t=>{const i=t.querySelector('img');return i?.complete&&i.naturalWidth>0&&Number(getComputedStyle(i).opacity)>0}).length};}
    if(turn===null||elapsed<2*turn)requestAnimationFrame(frame);else resolve();
  };requestAnimationFrame(frame)});
  const stop=performance.now();
  await new Promise(resolve=>{const frame=now=>{sample(now);if(now-stop<1500)requestAnimationFrame(frame);else resolve()};requestAnimationFrame(frame)});
  await new Promise(resolve=>setTimeout(resolve,0));observer.disconnect();
  const resources=performance.getEntriesByType('resource');
  const ahead=[...seen.values()].map(tile=>({...tile,request:resources.find(r=>r.name.includes('/'+encodeURIComponent(tile.name)+'/bytes'))?.startTime??null}));
  return {tiles:[...seen.values()],frames,tasks,maxMounted,maxAbove,maxBelow,landing,ahead,height,scrollMs:stop-start};
})()`);

const stats = result => ({ tiles: result.tiles.length, painted: result.tiles.filter(t=>t.paint!==null).length,
  droppedFrames: result.frames.reduce((n,ms)=>n+Math.max(0,Math.round(ms/(1000/60))-1),0),
  longTasks: result.tasks.length, longTaskMs: result.tasks.reduce((n,t)=>n+t.duration,0),
  maxTaskMs: Math.max(0,...result.tasks.map(t=>t.duration)), maxFrameMs: Math.max(...result.frames) });

async function acquisition(page, { engine, evidence, baseline }) {
  const KZ = `(await import('/store/instance.js')).appStore`;
  // Another logical source has a separate origin, even on this same fake backend.
  assert((await page.evaluate(`(async()=>${KZ}.handles.invoke('source.add',{name:'another',address:${JSON.stringify(new URL(process.env.E2E_FAKE).host)}}))()`)).ok);
  await page.keyTrusted('Escape', { vk: 27 });
  await page.evaluate(`(async()=>{${KZ}.handles.invoke('variations.close');return true})()`);
  if (await page.evaluate(`!!document.querySelector('.vz-discard-confirm')`)) await page.clickAt('.vz-discard-confirm');
  await page.poll(`!document.querySelector('.vz-panel')`);
  await page.evaluate(`(async()=>${KZ}.handles.invoke('variations.open',{id:'fake:flux-controlnet.png'}))()`);
  await require('./variation-add-helpers.cjs').addParameter(page, '43.image');
  await page.clickAt('.vz-input-trigger');
  await page.clickAt('.vz-input-tabs [data-value="another"]');
  await page.clickAt('.vz-input-feeds [data-value="output"]');
  await page.poll(`document.querySelectorAll('.vz-input-option').length>=12`);
  await page.poll(`[...document.querySelectorAll('.vz-input-option img')].slice(0,9).every(img=>img.complete&&img.naturalWidth>0)`);
  await page.evaluate(`window.__acquisition={heads:0,gets:0,puts:0,inspections:0,clicks:[]};
    window.__originalFetch=window.fetch;window.fetch=(...args)=>{
      const url=String(args[0]),s=window.__acquisition;
      if(url.includes('/bytes')) { if((args[1]?.method??'GET')==='HEAD')s.heads++;else s.gets++; }
      if(args[1]?.method==='PUT')s.puts++;
      if(url.includes('/inspect-image/'))s.inspections++;
      return window.__originalFetch(...args);
    };
    document.addEventListener('click',event=>{
      const option=event.target.closest('.vz-input-option');if(!option)return;
      const start=performance.now();
      const record={name:option.dataset.inputName,ms:null,selected:false,pending:false};window.__acquisition.clicks.push(record);
      const observer=new MutationObserver(()=>{if(option.getAttribute('aria-selected')==='true'&&record.ms===null){record.ms=performance.now()-start;record.selected=true;record.pending=!!option.closest('.vz-thumbnail').querySelector('.vz-thumbnail-acquiring')}});
      observer.observe(option,{attributes:true,attributeFilter:['aria-selected']});
      requestAnimationFrame(()=>{record.firstFrameSelected=option.getAttribute('aria-selected')==='true'&&!option.closest('.vz-thumbnail').querySelector('.vz-thumbnail-acquiring');observer.disconnect()});
    },true)`);
  const network = new Map(), expected = [];
  const onRead = event => { const { method, params } = JSON.parse(event.data); recordEntryRead(network, method, params, 'selected'); };
  page.ws.addEventListener('message', onRead);
  await page.send('Network.enable');
  const held = await installEntryReplyHold(page);
  await page.send('Performance.enable');await page.send('Profiler.start');
  const before = await page.send('Performance.getMetrics');
  const names=Array.from({length:20},(_,i)=>`bulk-${String(i).padStart(5,'0')}.png`);
  for(const name of names) {
    const selector = `[data-input-name="${name}"]`;
    const url = canonicalEntryUrl(await page.evaluate(`document.querySelector(${JSON.stringify(selector+' img')}).src`));
    const metadata = await fetch(url, { method: 'HEAD' });
    assert.equal(metadata.status, 200);
    expected.push({ phase: 'selected', caller: 'readBurnItem', url, bytes: Number(metadata.headers.get('content-length')) });
    await page.clickAt(selector);
  }
  await page.evaluate(`document.querySelector('.vz-input-list').scrollTop=0`);
  const result=await scroll(page);
  const viewport = await waitViewportPaint(page);
  const {profile}=await page.send('Profiler.stop');
  const after=await page.send('Performance.getMetrics');
  await page.poll(`document.querySelectorAll('.vz-image-tile').length===21&&!document.querySelector('.vz-image-check')`,30000);
  const reads=await page.evaluate(`({...window.__acquisition})`);
  const advisory = await held.snapshot();
  assert(advisory.every(read => !read.released), 'first-frame membership and scrolling complete before any advisory reply is released');
  await held.release();
  const entryReads = assertExactEntryReads(network, expected);
  await held.restore();
  page.ws.removeEventListener('message', onRead);
  const nativeImages = [...network.values()].filter(read => read.type === 'Image').length;
  const summary={...stats(result),viewport,selected:names.length,reads,nativeImages,entryReads,advisory,baseline:stats(baseline)};
  fs.writeFileSync(`${evidence}/picker-acquisition.cpuprofile`,JSON.stringify(profile));
  fs.writeFileSync(`${evidence}/picker-acquisition-performance.json`,JSON.stringify({summary,...result,before,after},null,2));
  console.log('PICKER_ACQUISITION_PERFORMANCE '+JSON.stringify(summary));
  if(process.env.E2E_PERF_MEASURE_ONLY!=='1'){
    assert.equal(reads.puts+reads.inspections,0,'reference membership sends no PUT or multipart inspection');
    assert.equal(reads.clicks.length,20);
    assert(reads.clicks.every(c=>c.selected&&!c.pending&&c.firstFrameSelected),'selection is visible on the first frame, with no pending mark');
    assert(viewportPainted(viewport), 'stopped viewport paints before advisory replies are released');
  }
  return summary;
}

async function predictive(page,evidence){
  await page.evaluate(`performance.setResourceTimingBufferSize(10000);performance.clearResourceTimings();document.querySelector('.vz-input-list').scrollTop=10200`);
  await sleep(400);
  await page.poll(`[...document.querySelectorAll('.vz-input-option img')].every(i=>i.complete&&i.naturalWidth>0)`,30000);
  const initial=await page.evaluate(`(()=>{const l=document.querySelector('.vz-input-list'),v=l.getBoundingClientRect(),t=[...l.querySelectorAll('.vz-input-option')];return{above:t.filter(t=>t.getBoundingClientRect().bottom<=v.top).length,below:t.filter(t=>t.getBoundingClientRect().top>=v.bottom).length}})()`);
  const result=await scroll(page);
  const viewport = await waitViewportPaint(page);
  const summary={...stats(result),viewport,initial,maxAbove:result.maxAbove,maxBelow:result.maxBelow,landing:result.landing,
    requestedBeforeVisible:result.ahead.filter(t=>t.request!==null&&t.request<t.visible).length};
  fs.writeFileSync(`${evidence}/picker-predictive-performance.json`,JSON.stringify({summary,...result},null,2));
  console.log('PICKER_PREDICTIVE_PERFORMANCE '+JSON.stringify(summary));
  if(process.env.E2E_PERF_MEASURE_ONLY!=='1'){
    assert(initial.above>=45&&initial.below>=45,'generous decoded base windows above and below');
    assert(result.maxAbove>initial.above&&result.maxBelow>initial.below,'velocity expands the travel side in both directions');
    assert(summary.requestedBeforeVisible>=summary.tiles*.9,'ahead requests precede visibility');
    assert(viewportPainted(viewport), 'stopped predictive viewport paints');
  }
  return summary;
}
async function runReferences(page,evidence){
  const KZ=`(await import('/store/instance.js')).appStore`;
  const fake=process.env.E2E_FAKE;
  assert((await fetch(fake+'/__test/activity',{method:'POST',body:JSON.stringify({captureEnqueue:true})})).ok);
  await page.keyTrusted('Escape',{vk:27});
  await settledCount(page, undefined, { and: "(()=>{const b=document.querySelector('.vz-run');return b&&!b.disabled})()", timeout: 30000 });
  const result=await page.evaluate(`(async()=>${KZ}.handles.invoke('variations.run'))()`);
  fs.writeFileSync(`${evidence}/picker-reference-run.json`,JSON.stringify(result,null,2));
  assert.equal(result.adopted,true,JSON.stringify(result));
  const jobs=await(await fetch(fake+'/__test/enqueues')).json();
  assert(jobs.length>0,'browser reference Run enqueues actual fixture jobs');
  const reads=await page.evaluate(`({...window.__acquisition})`);
  assert.equal(reads.puts,0,'reference Run does not PUT image bytes from the browser');
  await page.evaluate(`window.fetch=window.__originalFetch`);
  console.log('PICKER_REFERENCE_RUN '+JSON.stringify({adopted:result.adopted,jobs:jobs.length,browserPuts:reads.puts}));
}
module.exports={scrollTurn,viewportPainted,viewportPaintState,waitViewportPaint,scroll,stats,acquisition,predictive,runReferences};
