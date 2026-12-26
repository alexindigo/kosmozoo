const assert = require('node:assert/strict');
const fs = require('node:fs');
// The guest runner discards Chromium stderr by default; retain it for diagnosis.
const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = (bin, args, options) => {
  if (!args.includes('--headless=new')) return spawn(bin, args, options);
  const fd = fs.openSync(`${process.env.E2E_EVIDENCE}/chromium.stderr`, 'w');
  try { return spawn(bin, args, {...options, stdio:['ignore','ignore',fd]}); }
  finally { fs.closeSync(fd); }
};
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { E2E_ENGINE: engine, E2E_FAKE: fake, E2E_EVIDENCE: evidence } = process.env;
const name = i => `advance-${String(i).padStart(2, '0')}.png`;
const names = Array.from({length: 25}, (_, i) => name(i));
const q = JSON.stringify;
const state = expr => `(async()=>{const s=(await import('/store/instance.js')).appStore;return (${expr});})()`;
function advanceFixture(name, index) {
  return {name, mtime:2100003000-index, width:420, height:index%2 ? 780 : 480};
}
async function request(base, route, method = 'GET', body) {
  const res = await fetch(base + route, {method, ...(body && {headers:{'Content-Type':'application/json'}, body:q(body)})});
  assert(res.ok, `${method} ${route}: ${res.status}`);
  return res.json();
}
async function checkGridLandingYield(page) {
  await page.evaluate(state(`(async()=>{
    const {createSignal}=await import('/vendor/solid/solid.mjs');
    const [gate, setGate]=createSignal(true);
    const events=[];
    const register=s.actions.feed.registerGrid;
    const snapshot=()=>{
      const col=document.querySelector('#candidatesCol');
      return {current:s.state.current()?.image, top:col.scrollTop, ready:gate(),
        visible:s.state.entriesWithKnownSize().map(i=>s.state.images[i].filename)};
    };
    const record=(event, extra={})=>events.push({event,...snapshot(),...extra});
    const onWheel=e=>record('wheel',{trusted:e.isTrusted,dy:e.deltaY});
    const onScroll=e=>{if(e.isTrusted) record(e.type);};
    s.actions.feed.registerGrid=seams=>{
      const col=document.querySelector('#candidatesCol');
      col.addEventListener('wheel',onWheel,{capture:true,passive:true});
      col.addEventListener('scroll',onScroll);
      col.addEventListener('scrollend',onScroll);
      return register({...seams,ready:()=>seams.ready()&&gate(),reveal(position){
        record('reveal',{target:s.state.feedEntryAt(position)?.filename});
        seams.reveal(position);
      }});
    };
    window.gridLanding={events, snapshot, record, setGate, restoreRegistration(){s.actions.feed.registerGrid=register;}};
    s.actions.feed.resizeTiles(256);
    s.actions.current.set('fake',${q(name(24))});
    s.actions.feed.swapView('grid');
  })()`));
  try {
    await page.poll(`gridLanding.events.some(e=>e.event==='reveal'&&e.target===${q(name(24))}) &&
      document.querySelector('#candidatesCol').scrollHeight-document.querySelector('#candidatesCol').clientHeight>300`);
  } catch (error) {
    await require('./failure-report.cjs').reportFailure(error, [async () => {
    const setup=await page.evaluate(`(()=>{const col=document.querySelector('#candidatesCol');return {
      label:col.getAttribute('aria-label'), max:col.scrollHeight-col.clientHeight,
      events:gridLanding.events.map(({event,target,top})=>({event,target,top})), ...gridLanding.snapshot()};})()`);
    console.error(`Grid landing setup: ${q(setup)}`);
    }]);
    throw error;
  } finally { await page.evaluate('gridLanding.restoreRegistration()'); }

  for (const [origin, dest, wheel] of [[24,23,false],[22,21,true]]) {
    const start=name(origin), expected=name(dest), mode=wheel?'grid-wheel':'grid-control';
    const previousTop=await page.evaluate(state(`(()=>{
      s.handles.invoke('preference.nextImage',{value:'newer'});
      s.actions.feed.selectTile(${q('fake:'+start)});
      const col=document.querySelector('#candidatesCol'), top=col.scrollTop;
      col.scrollTop=0;
      return top;
    })()`));
    await page.poll(`${previousTop ? "gridLanding.events.at(-1)?.event==='scrollend' && " : ''}
      gridLanding.snapshot().top===0 && gridLanding.snapshot().current===${q(start)}`);
    await page.evaluate(state(`(async()=>{
      const g=gridLanding;
      g.events.length=0;
      g.setGate(false);
      g.record('blocked');
      await s.handles.invoke('judgment.apply',${q({id:'fake:'+start,intent:{type:'set',patch:{vote:'down'}}})});
    })()`));
    await page.poll(`!gridLanding.snapshot().visible.includes(${q(start)}) && gridLanding.snapshot().current===${q(expected)}`);
    const point=await page.evaluate(`(()=>{
      const g=gridLanding, col=document.querySelector('#candidatesCol'), r=col.getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;
      g.record('replacement');
      return {x,y,hit:col.contains(document.elementFromPoint(x,y))};
    })()`);
    assert(point.hit, `${mode}: wheel point belongs to Grid`);
    // A native notification for the preceding reset can arrive at top=0.
    // The closed gate forbids a reveal or movement, not a position report.
    const blocked=await page.evaluate('gridLanding.events');
    assert(blocked.every(e=>e.top===0 && e.event!=='reveal'), `${mode}: no movement or reveal while blocked`);

    if (wheel) {
      await page.mouse('mouseWheel',point.x,point.y,{deltaY:125});
      await page.poll(`gridLanding.events.some(e=>e.event==='scrollend' && e.top>0)`);
    }
    const trace=await page.evaluate(`(async()=>{
      const g=gridLanding;
      g.record('open');
      g.setGate(true);
      // Flush the reactive layout and native scroll delivery, not a wall-clock delay.
      ${wheel ? 'await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));' : ''}
      g.record('after-ready');
      return g.events;
    })()`);
    if (!wheel) {
      await page.poll(`gridLanding.events.some(e=>e.event==='scrollend' && e.top>300)`);
      trace.push(...await page.evaluate(`gridLanding.events.slice(${trace.length})`));
    }
    fs.writeFileSync(`${evidence}/${mode}.json`,q({mode,start,expected,trace},null,2));
    console.log(`TRACE ${mode} ${start}->${expected}: ${trace.map(e=>`${e.event}@${e.top}${e.target?`(${e.target})`:''}`).join(' -> ')}`);
    const replacement=trace.findIndex(e=>e.event==='replacement');
    const open=trace.findIndex(e=>e.event==='open');
    const reveals=trace.filter(e=>e.event==='reveal');
    assert(trace.slice(replacement).every(e=>e.current===expected), `${mode}: selection stays on replacement`);
    assert.equal(trace.find(e=>e.event==='after-ready')?.ready,true,`${mode}: gate opened`);
    if (wheel) {
      const input=trace.findIndex(e=>e.event==='wheel' && e.trusted && e.dy>0);
      const scroll=trace.findIndex(e=>e.event==='scroll' && e.top>0);
      const end=trace.findIndex(e=>e.event==='scrollend' && e.top>0);
      assert(replacement<input && input<scroll && scroll<end && end<open,`${mode}: replacement, trusted wheel, native scroll, settle, ready`);
      assert.equal(reveals.length,0, `${mode}: wheel cancels deferred reveal after readiness`);
      assert.equal(trace.at(-1).top,trace[end].top,`${mode}: no later offset jump`);
    } else {
      assert.deepEqual(reveals.map(e=>e.target),[expected],`${mode}: gate releases one landing on the replacement`);
      assert(trace.findIndex(e=>e.event==='reveal')>open && trace.at(-1).top>300,`${mode}: readiness precedes the native jump`);
    }
    console.log(`PASS ${mode}: ${wheel?'trusted wheel yields pending landing without a later jump':'no wheel releases the pending landing'}`);
  }
}
(async () => {
  await request(fake, '/__test/activity', 'POST', {publish:names.map(advanceFixture)});
  await request(engine, '/api/settings/core.judgment', 'PATCH', {downvoteHides:true});
  const page = await CDP.launch(9475, {windowSize:'1440,900'});
  const errors = await collectPageErrors(page);
  const failures = [];
  function check(mode, step, fn) {
    try { fn(); console.log(`PASS ${mode}: ${step}`); }
    catch(e) { failures.push(`${mode}: ${step}: ${e.message}`); console.log(`FAIL ${failures.at(-1)}`); }
  }
  try {
    await page.send('Emulation.setDeviceMetricsOverride', {width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await page.goto(engine+'/?filter=advance-');
    await page.poll(state('s.state.judgmentPrefs.downvoteHides && s.state.entriesWithKnownSize().length === 25'), 20000);
    assert.deepEqual(await page.evaluate('[innerWidth,innerHeight]'), [1440,900]);
    assert.deepEqual(await page.evaluate(state('s.state.entriesWithKnownSize().map(i=>s.state.images[i].filename)')),names);
    await page.evaluate(state(`(()=>{
      const col=document.querySelector('#candidatesCol');
      let nativeScrolls=0;
      col.addEventListener('scroll', countNativeScroll);
      function countNativeScroll(event) {if(event.isTrusted) nativeScrolls++;}
      const row=()=>{const r=col.getBoundingClientRect(), mid=r.top+col.clientTop+col.clientHeight/2;
        const cards=[...col.querySelectorAll('.card[data-name]')].map(c=>{const b=c.getBoundingClientRect();return {name:c.dataset.name,top:b.top,bottom:b.bottom,delta:(b.top+b.bottom)/2-mid};});
        const center=cards.find(c=>c.top<=mid&&mid<c.bottom)??null;
        return {current:s.state.current()?.image, decorated:col.querySelector('.card.current')?.dataset.name??null,
          center:center?.name??null, delta:center?.delta??null, top:col.scrollTop, activity:s.state.feedActivity(), nativeScrolls,
          visible:s.state.entriesWithKnownSize().map(i=>s.state.images[i].filename)};
      };
      window.readDownvote=row;
      window.startDownvote=()=>{
        const records=[];let active=true;
        let last='';const log=event=>{const x=row(),k=JSON.stringify(x);if(k!==last||event==='click'||event==='scroll'){records.push({event,...x});last=k;}};
        const scroll=e=>{if(e.isTrusted)log('scroll');}, click=e=>{if(e.isTrusted&&e.target.closest('.down'))log('click');};
        const obs=new MutationObserver(()=>log('mutation'));
        col.addEventListener('scroll',scroll);col.addEventListener('click',click,true);
        obs.observe(col,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});
        const frame=()=>{if(active){log('frame');requestAnimationFrame(frame);}};
        log('before');requestAnimationFrame(frame);
        return ()=>{active=false;obs.disconnect();col.removeEventListener('scroll',scroll);col.removeEventListener('click',click,true);log('after');return records;};
      };
    })()`));
    async function waitForNativeSettle(previousCount) {
      return page.poll(`readDownvote().nativeScrolls>${previousCount} && readDownvote().activity==='settled'`);
    }
    async function revealStart(start, withCurrent) {
      const before = await page.evaluate('readDownvote()');
      const select = withCurrent ? `s.actions.current.set('fake',${q(start)}),` : '';
      await page.evaluate(state(`(${select}s.handles.invoke('feed.revealEntry',{id:${q('fake:'+start)}}))`));
      await waitForNativeSettle(before.nativeScrolls);
      await page.poll(`readDownvote().center===${q(start)} && Math.abs(readDownvote().delta)<=8`);
    }
    const cases = [['newer',5,4,0],['older',10,11,0],['auto-newer',15,14,-96],['auto-older',20,21,96]];
    for (const [mode, origin, dest, wheel] of cases) {
      const start=name(origin), expected=name(dest);
      await page.evaluate(state(`s.handles.invoke('preference.nextImage',{value:${q(mode.split('-')[0])}})`));
      await revealStart(start, true);
      if (wheel) {
        const b = await page.evaluate(`(()=>{const el=document.querySelector('#candidatesCol'),r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,top:el.scrollTop,nativeScrolls:readDownvote().nativeScrolls};})()`);
        await page.mouse('mouseWheel',b.x,b.y,{deltaY:wheel});
        await page.poll(`(readDownvote().top-${b.top})*${Math.sign(wheel)}>0`);
        await waitForNativeSettle(b.nativeScrolls);
        await revealStart(start, false);
      }
      const before = await page.evaluate('readDownvote()');
      assert.equal(before.current,start,'setup current'); assert.equal(before.center,start,'setup midpoint'); assert(Math.abs(before.delta)<=8,'setup centered');
      const target = await page.evaluate(`(()=>{const el=document.querySelector(${q(`.card[data-name="${start}"] button.down`)}),r=el?.getBoundingClientRect();if(!r)return null;
        const x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,hit:el.contains(document.elementFromPoint(x,y))};})()`);
      assert(target?.hit, `downvote button hit-test without scrolling: ${q(target)}`);
      await page.evaluate('window.stopDownvote=startDownvote()');
      await page.mouse('mousePressed',target.x,target.y,{clickCount:1,buttons:1});
      await page.mouse('mouseReleased',target.x,target.y,{clickCount:1,buttons:0});
      await page.poll(`!readDownvote().visible.includes(${q(start)})`);
      await page.poll(`(async()=> (await (await fetch(${q(`/api/collections/fake/entries/${start}`)})).json()).judgment?.vote==='down')()`);
      // A deadline only bounds the red case; native scroll and settle are required evidence.
      let settleError;
      try { await waitForNativeSettle(before.nativeScrolls); }
      catch (error) { settleError = error; }
      const trace = await page.evaluate('stopDownvote()');
      fs.writeFileSync(`${evidence}/${mode}.json`,q({mode,start,expected,trace},null,2));
      assert(trace.some(t=>t.event==='click'),'trusted click reached target');
      const hidden = trace.findIndex(t=>!t.visible.includes(start));
      const first = trace.findIndex((t,i)=>i>=hidden && t.current===expected && t.decorated===expected);
      const scroll = trace.findIndex((t,i)=>i>=first && t.event==='scroll' && t.top!==before.top);
      const center = trace.findIndex((t,i)=>i>=Math.max(first,scroll) && t.center===expected && Math.abs(t.delta)<=8);
      const last = trace.at(-1);
      check(mode,'hidden card is followed by intended current and highlight',()=>{
        assert(hidden>=0);
        assert(first>=hidden,`expected ${expected} current and decorated; observed ${last.current}/${last.decorated}`);
      });
      check(mode,'advance causes native scrolling after the replacement is selected',()=>assert(scroll>=first && first>=0,`scrollTop ${before.top} -> ${last.top}, native scrolls ${last.nativeScrolls-before.nativeScrolls}`));
      check(mode,'intended current card is centered',()=>assert(center>=0 && last.center===expected && Math.abs(last.delta)<=8,`expected ${expected} at center; observed ${last.center} (${last.delta}px)`));
      check(mode,'native settle does not overwrite intended current',()=>{
        assert.ifError(settleError);
        assert(center>=scroll && scroll>=first && first>=0);
        assert.deepEqual([...new Set(trace.slice(first).map(t=>t.current))],[expected]);
        assert.equal(last.current,expected);
        assert.equal(last.decorated,expected);
        assert.equal(last.activity,'settled');
      });
      console.log(`TRACE ${mode} ${start}->${expected}: first=${trace[first]?.current}/${trace[first]?.center}; settled=${last.current}/${last.center}; top ${before.top}->${last.top}; scroll events=${trace.filter(t=>t.event==='scroll').length}`);
    }
    await checkGridLandingYield(page);
    assert.deepEqual(errors,[]);
    assert.equal(failures.length,0,`${failures.length} behavior assertions failed`);
  } finally { await page.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
