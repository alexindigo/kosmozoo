// Same deterministic generated-image scroll probe runs against release and tip.
// All timing, network and rendering observations come from a real CDP browser.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CDP, collectPageErrors, sleep } = require(path.join(process.cwd(), 'tests/e2e/cdp.cjs'));
const { addParameter } = require(path.join(process.cwd(), 'tests/e2e/variation-add-helpers.cjs'));
const ENGINE = process.env.E2E_ENGINE, E = process.env.E2E_EVIDENCE;
const KZ = `(await import('/store/instance.js')).appStore`;
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] : null;

(async () => {
  assert(ENGINE && E);
  const page = await CDP.launch(9478, { windowSize: '1400,1000' });
  const errors = await collectPageErrors(page), requests = new Map(), sent = new Set();
  let recording = false, maxRequests = 0, maxWire = 0;
  const measureWire = () => { maxWire = Math.max(maxWire, [...requests].filter(([id, r]) => sent.has(id) && !r.end).length); };
  page.ws.addEventListener('message', event => {
    const { method, params: p } = JSON.parse(event.data);
    if (!recording || !p) return;
    if (method === 'Network.requestWillBeSent' && p.type === 'Image' && p.request.url.startsWith(ENGINE)) {
      requests.set(p.requestId, { url: p.request.url, start: p.timestamp, bytes: 0 });
      maxRequests = Math.max(maxRequests, [...requests.values()].filter(r => !r.end).length);
      measureWire();
    }
    if (method === 'Network.requestWillBeSentExtraInfo') {
      sent.add(p.requestId);
      measureWire();
    }
    const r = requests.get(p.requestId);
    if (r && method === 'Network.responseReceived') { r.status = p.response.status; r.mime = p.response.mimeType; }
    if (r && method === 'Network.dataReceived') r.bytes += p.encodedDataLength;
    if (r && (method === 'Network.loadingFinished' || method === 'Network.loadingFailed')) {
      r.end = p.timestamp; r.encoded = p.encodedDataLength ?? r.bytes; r.cancelled = !!p.canceled; r.error = p.errorText;
    }
  });
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    await page.send('Network.enable');
    await page.goto(ENGINE + '/#fake');
    await page.poll(`(async()=>${KZ}.state.images.length>=3000)()`, 30000);
    console.log('picker perf: 3000-image inventory ready');
    await page.evaluate(`fetch('/api/collections/fake/entries/flux-controlnet.png/bytes').then(r=>r.arrayBuffer())`);
    await page.evaluate(`(async()=>${KZ}.handles.invoke('variations.open',{id:'fake:flux-controlnet.png'}))()`);
    await addParameter(page, '43.image');
    // v0.5.1 keeps acquisition controls open; newer versions expose Add first.
    if (await page.evaluate(`!!document.querySelector('.vz-image-plus')`)) await page.clickAt('.vz-image-plus');
    await page.clickAt('.vz-input-trigger');
    await page.poll(`!!document.querySelector('.vz-input-popover.is-placed:popover-open:not([inert])')`);
    console.log('picker perf: input picker open');
    await page.send('Network.clearBrowserCache');
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    // Stable LAN-like service envelope isolates main-thread work from lucky cache hits.
    await page.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 8 * 1024 * 1024, uploadThroughput: 8 * 1024 * 1024 });
    recording = true;
    await page.clickAt('.vz-input-feeds [data-value="output"]');
    await page.poll(`document.querySelectorAll('.vz-input-option').length>=12`, 30000);
    await page.poll(`[...document.querySelectorAll('.vz-input-option img')].filter(img=>{const r=img.getBoundingClientRect(),v=document.querySelector('.vz-input-list').getBoundingClientRect();return r.bottom>v.top&&r.top<v.bottom}).every(img=>img.complete&&img.naturalWidth>0)`, 30000);
    await sleep(400);
    console.log('picker perf: generated first screen decoded');
    fs.writeFileSync(`${E}/picker-initial.png`, Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await page.send('Profiler.enable');
    await page.send('Profiler.start');
    const result = await page.evaluate(`(async()=>{
      const list=document.querySelector('.vz-input-list'), seen=new Map(), tasks=[], frames=[];
      const longTasks=new PerformanceObserver(entries=>tasks.push(...entries.getEntries().map(e=>({start:e.startTime,duration:e.duration}))));
      longTasks.observe({type:'longtask'});
      let previous=null, maxMounted=0;
      const sample=now=>{
        if(previous!=null)frames.push(now-previous);previous=now;
        const viewport=list.getBoundingClientRect();
        const options=list.querySelectorAll('.vz-input-option'); maxMounted=Math.max(maxMounted,options.length);
        for(const tile of options){const r=tile.getBoundingClientRect(),img=tile.querySelector('img'),name=tile.dataset.inputName;
          const visible=r.bottom>viewport.top&&r.top<viewport.bottom;
          if(!visible)continue;
          let record=seen.get(name);if(!record){record={name,visible:now,paint:null};seen.set(name,record)}
          // Next rendering-frame readiness: decoded native pixels and visible CSS,
          // not just a completed HTTP response or a src attribute.
          if(record.paint==null&&img?.complete&&img.naturalWidth>0&&Number(getComputedStyle(img).opacity)>0)record.paint=now;
        }
      };
      const height=list.clientHeight,start=performance.now();
      await new Promise(resolve=>{const frame=now=>{
        const elapsed=now-start;
        // Four viewport heights/sec for 3 seconds, then a full reverse pass.
        list.scrollTop=elapsed<3000?elapsed/1000*height*4:Math.max(0,(6-elapsed/1000)*height*4);
        sample(now);if(elapsed<6000)requestAnimationFrame(frame);else resolve();
      };requestAnimationFrame(frame)});
      const stop=performance.now();
      await new Promise(resolve=>{const frame=now=>{sample(now);if(now-stop<1500)requestAnimationFrame(frame);else resolve()};requestAnimationFrame(frame)});
      longTasks.disconnect();
      return{tiles:[...seen.values()],frames,tasks,maxMounted,height,scrollMs:stop-start};
    })()`);
    const { profile } = await page.send('Profiler.stop');
    fs.writeFileSync(`${E}/picker-thumbnail-performance.cpuprofile`, JSON.stringify(profile));
    const images = [...requests.values()].map(r => ({ ...r }));
    const scrollMaxRequests = maxRequests, scrollMaxWire = maxWire;
    // A cold jump under a deliberately slow connection keeps native work in
    // flight long enough to prove retirement, rather than infer it from counts.
    const beforeCancel = new Set(requests.keys());
    await page.send('Network.emulateNetworkConditions', { offline: false, latency: 5000, downloadThroughput: 8 * 1024 * 1024, uploadThroughput: 8 * 1024 * 1024 });
    await page.evaluate(`document.querySelector('.vz-input-list').scrollTop=30000`);
    await sleep(120);
    const obsolete = await page.evaluate(`[...document.querySelectorAll('.vz-input-option')].map(t=>t.dataset.inputName)`);
    await page.evaluate(`document.querySelector('.vz-input-list').scrollTop=60000`);
    await sleep(200);
    const remaining = await page.evaluate(`[...document.querySelectorAll('.vz-input-option')].map(t=>t.dataset.inputName)`);
    const obsoleteRequests = [...requests].filter(([id, r]) => !beforeCancel.has(id) && obsolete.some(name=>r.url.includes('/'+encodeURIComponent(name)+'/bytes')));
    const cancellation = { started: obsoleteRequests.length, cancelled: obsoleteRequests.filter(([, r])=>r.cancelled).length,
      obsoleteStillMounted: obsolete.filter(name=>remaining.includes(name)).length };
    await page.keyTrusted('Escape', { vk: 27 });
    await sleep(150);
    const atClose = requests.size;
    await sleep(500);
    recording = false;
    await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    // The shared projection must remain live, not a frozen memoized snapshot.
    // This also exercises root/reopen invalidation on today's UI; the release
    // predates the filter controls and still runs the identical timed workload.
    await page.clickAt('.vz-input-trigger');
    await page.poll(`!!document.querySelector('.vz-input-popover.is-placed')`);
    if (await page.evaluate(`!!document.querySelector('.vz-input-filters')`)) {
      const name = 'bulk-00005.png';
      const change = patch => page.evaluate(`(async()=>${KZ}.handles.invoke('judgment.apply',{id:'fake:${name}',intent:{type:'set',patch:${JSON.stringify(patch)}}}))()`);
      await change({ vote: 'up', favorite: true, bookmark: true });
      for (const label of ['Only up-voted', 'Only starred', 'Only bookmarked']) await page.clickAt(`.vz-input-filters button[aria-label="${label}"]`);
      await page.poll(`document.querySelectorAll('.vz-input-option').length===1&&document.querySelector('.vz-input-option').dataset.inputName==='${name}'&&document.querySelectorAll('.vz-input-judgment').length===3`);
      await change({ favorite: false });
      await page.poll(`document.querySelectorAll('.vz-input-option').length===0`);
      await change({ favorite: true });
      await page.poll(`document.querySelectorAll('.vz-input-option').length===1`);
      await page.clickAt('.vz-input-feeds [data-value="input"]');
      await page.poll(`document.querySelectorAll('.vz-input-option').length>1&&[...document.querySelectorAll('.vz-input-filters button')].every(b=>b.disabled)&&!document.querySelector('.vz-input-judgment')`);
      await page.clickAt('.vz-input-feeds [data-value="output"]');
      await page.poll(`document.querySelectorAll('.vz-input-option').length===1&&document.querySelectorAll('.vz-input-judgment').length===3`);
      await page.keyTrusted('Escape', { vk: 27 });
      await page.clickAt('.vz-input-trigger');
      await page.poll(`document.querySelectorAll('.vz-input-option').length===1&&document.querySelectorAll('.vz-input-judgment').length===3`);
    }
    await page.keyTrusted('Escape', { vk: 27 });
    const latencies = result.tiles.filter(t => t.paint != null).map(t => t.paint - t.visible);
    const summary = {
      tiles: result.tiles.length, painted: latencies.length, unpainted: result.tiles.length - latencies.length,
      visibleToPaintMs: { p50: percentile(latencies, .5), p95: percentile(latencies, .95), max: Math.max(...latencies) },
      blankAtEntry: result.tiles.filter(t => t.paint !== t.visible).length,
      frameMs: { p50: percentile(result.frames, .5), p95: percentile(result.frames, .95), max: Math.max(...result.frames) },
      droppedFrames: result.frames.reduce((n, ms) => n + Math.max(0, Math.round(ms / (1000 / 60)) - 1), 0),
      longTasks: result.tasks.length, longTaskMs: result.tasks.reduce((n, t) => n + t.duration, 0),
      requests: images.length, bytes: images.reduce((n, r) => n + (r.encoded ?? r.bytes), 0),
      responseBytes: { p50: percentile(images.map(r => r.encoded ?? r.bytes), .5), max: Math.max(...images.map(r => r.encoded ?? r.bytes)) },
      cancelled: images.filter(r => r.cancelled).length, maxRequests: scrollMaxRequests, maxWire: scrollMaxWire, cancellation,
      requestsAfterClose: requests.size - atClose, maxMounted: result.maxMounted, height: result.height, scrollMs: result.scrollMs,
      errors,
    };
    fs.writeFileSync(`${E}/picker-thumbnail-performance.json`, JSON.stringify({ summary, ...result, requests: images }, null, 2));
    console.log('PICKER_THUMBNAIL_PERFORMANCE ' + JSON.stringify(summary));
    assert.deepEqual(errors, []);
    // v0.5.1: 114/117 painted, p95 117ms, frame p95 17ms, 12 dropped
    // frames, 0 long tasks. Tolerances cover shared-VM jitter, not seconds of work.
    if (process.env.E2E_PERF_MEASURE_ONLY !== '1') {
      assert(summary.tiles >= 100, 'fixed scroll must encounter at least 100 distinct tiles');
      assert(summary.painted / summary.tiles >= .9, 'at least 90% of encountered tiles paint');
      assert(summary.visibleToPaintMs.p95 <= 200, 'visible-to-paint p95 <= 200ms');
      assert(summary.frameMs.p95 <= 34, 'frame p95 <= two 60Hz refreshes');
      assert(summary.droppedFrames <= 36, 'at most 10% missed refreshes during six-second scroll');
      assert(summary.longTaskMs <= 500, 'main-thread long tasks consume <= 500ms');
      assert.equal(summary.requestsAfterClose, 0, 'closing retires queued thumbnail demand');
      assert(summary.maxWire <= 4, 'native transfers preserve the control connection');
      assert(cancellation.started > 0 && cancellation.cancelled === cancellation.started && !cancellation.obsoleteStillMounted,
        'leaving the mounted band cancels every in-flight native request');
    }
    console.log('PASS generated picker scroll, native cancellation, close retirement and live projection');
  } finally { await page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
