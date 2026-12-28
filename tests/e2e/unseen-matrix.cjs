// Actual consumer outcomes. No substituted visibility or product CSS/state policy.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {CDP,collectPageErrors}=require('./cdp.cjs');
const {analyzeNamePaint}=require('./name-paint.cjs');
const ENGINE=process.env.E2E_ENGINE??'http://127.0.0.1:20480',FAKE=process.env.E2E_FAKE??'http://127.0.0.1:20482';
const KZ='(await import("/store/instance.js")).appStore';
function traceFeedWrites(){
  const {Element}=globalThis;
  const writes=globalThis.feedWriteTrace=[];
  function record(element,operation,value){
    if(element.id!=='candidatesCol')return;
    writes.push({at:performance.now(),operation,value,before:element.scrollTop,stack:new Error().stack});
    if(writes.length>32)writes.shift();
  }
  const descriptor=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
  Object.defineProperty(Element.prototype,'scrollTop',{...descriptor,set(value){record(this,'scrollTop',value);descriptor.set.call(this,value);}});
  const scrollTo=Element.prototype.scrollTo;
  Element.prototype.scrollTo=function(...args){record(this,'scrollTo',args);return scrollTo.apply(this,args);};
}
async function run(page){
  const run=require('node:crypto').randomUUID(),root=process.env.E2E_EVIDENCE,shots=process.env.E2E_SHOTS??path.join(root,'shots');
  fs.mkdirSync(shots,{recursive:true});const records=[];
  const control=async body=>{const r=await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200);await r.json();};
  const owned=require('./owned-fixtures.cjs').fakeFixtures(FAKE,control);
  const invoke=(id,args={})=>page.evaluate(`(async()=>${KZ}.handles.invoke(${JSON.stringify(id)},${JSON.stringify(args)}))()`);
  const fresh=label=>`matrix/${run}/${label}`;
  const has=name=>`(async()=>${KZ}.state.entryHasNew(${JSON.stringify('another:'+name)}))()`;
  const seen=name=>`(async()=>!await ${has(name)})()`;
  const attention=`(async()=>${KZ}.state.sourceHasNew('another'))()`;
  const frame=()=>page.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const refresh=()=>page.evaluate(`(async()=>${KZ}.actions.ui.refresh())()`);
  const select=()=>page.evaluate(`(async()=>{const s=${KZ};await s.actions.hosts.select('another');s.actions.ui.setFilter('');s.actions.folders.select('');})()`);
  const anchor=async()=>{
    // A CDP viewport change returns before Grid's ResizeObserver has updated
    // the virtualizer. Let native layout settle before the ONE restore.
    await frame();
    await page.evaluate(`(async()=>{const s=${KZ};s.actions.diff.hide();s.actions.ui.setFilter('');s.actions.folders.select('');
      const i=s.state.images.findIndex(e=>e.filename==='bulk-00035.png');s.actions.current.set('another','bulk-00035.png');s.actions.feed.restoreToIndex(i);})()`);
    await page.poll(`document.querySelector('.card[data-name="bulk-00035.png"] img')?.naturalWidth>0`,20000);await frame();
  };
  const publish=async(label,options={})=>{
    const name=fresh(label);
    await owned.publish([{name,fixture:'flux-basic.png',width:150,height:90,mtime:1,...options}]);await refresh();
    await page.poll(`(async()=>${KZ}.state.images.some(e=>e.filename===${JSON.stringify(name)}))()`,20000);
    return name;
  };
  const remove=async names=>{await control({remove:names});await refresh();};
  const diagnoseReveal=async(name,error)=>{
    const detail=await page.evaluate(`(async()=>{
      const s=${KZ},col=document.querySelector('#candidatesCol'),index=s.state.images.findIndex(e=>e.filename===${JSON.stringify(name)});
      return {name:${JSON.stringify(name)},scrollTop:col?.scrollTop,scrollHeight:col?.scrollHeight,clientHeight:col?.clientHeight,
        index,knownPosition:s.state.entriesWithKnownSize().indexOf(index),knownCount:s.state.entriesWithKnownSize().length,
        virtualItems:s.state.feedVirtualizer()?.getVirtualItems(),current:s.state.current(),
        ...s.state.feedDiagnostics(),lastWrites:globalThis.feedWriteTrace??[]};
    })()`);
    detail.error=String(error);
    if(root)fs.writeFileSync(path.join(root,'reveal-timeout.json'),JSON.stringify(detail,null,2));
    console.error('REVEAL_TIMEOUT',JSON.stringify(detail));
  };
  const reveal=async(name,{loaded=true}={})=>{
    try{
    const navigation=await page.evaluate(`(async()=>{const s=${KZ},i=s.state.images.findIndex(e=>e.filename===${JSON.stringify(name)});if(i<0)throw Error('missing matrix entry');
      if(s.state.entriesWithKnownSize().includes(i)){s.actions.feed.restoreToIndex(i);return {pending:false};}
      return {pending:true,result:await s.handles.invoke('entry.navigate',{source:'another',file:${JSON.stringify(name)}})};})()`);
    if(navigation.pending)assert.equal(navigation.result,true,'normal pending-size navigation accepted');
    await page.poll(`(async()=>{const s=${KZ};return s.state.entriesWithKnownSize().some(i=>s.state.images[i].filename===${JSON.stringify(name)});})()`,loaded?20000:90000);
    await page.poll(`!!document.querySelector('.card[data-name="${name}"]')`,20000);
    if(loaded)await page.poll(`(()=>{const b=document.querySelector('.card[data-name="${name}"] .media-box');return b?.classList.contains('ic-loaded');})()`,20000);
    await frame();
    }catch(error){await diagnoseReveal(name,error).catch(diagnostic=>console.error('reveal diagnostic failed',diagnostic));throw error;}
  };
  const checkSupersededCompensation=async()=>{
    const results=[];
    for(const order of ['restore-first','compensate-first']){
      await anchor();
      const result=await page.evaluate(`(async()=>{
        const s=${KZ},col=document.querySelector('#candidatesCol'),v=s.state.feedVirtualizer();
        const index=s.state.entriesWithKnownSize()[0],entry=s.state.images[index],count=s.state.feedAbsoluteWrites(),delta=2000;
        // The same pre-render offset rebase and delayed Store call as Grid.
        v.scrollOffset=col.scrollTop+delta;
        if(${JSON.stringify(order)}==='compensate-first')s.actions.feed.compensate(delta,count);
        s.actions.feed.restoreToIndex(index);
        const restored=col.scrollTop;
        if(${JSON.stringify(order)}==='restore-first')s.actions.feed.compensate(delta,count);
        return {order:${JSON.stringify(order)},name:entry.filename,id:entry.id,restored,actual:col.scrollTop,
          virtualOffset:v.scrollOffset,items:v.getVirtualItems().map(item=>item.key)};
      })()`);
      assert.equal(result.actual,result.restored,'a deferred compensation cannot defeat the later restore');
      assert.equal(result.virtualOffset,result.actual,'the next virtual window uses the applied DOM coordinates');
      await page.poll(`(async()=>{const s=${KZ};return s.state.feedVirtualizer().getVirtualItems().some(item=>item.key===${JSON.stringify(result.id)})})()`,20000);
      await page.poll(`!!document.querySelector('.card[data-name="${result.name}"]')`,20000);
      results.push(result);
    }
    if(root)fs.writeFileSync(path.join(root,'compensation-orders.json'),JSON.stringify(results,null,2));
    await anchor();
  };
  const shot=async name=>{const image=await page.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(shots,name+'.png'),Buffer.from(image.data,'base64'));};
  const record=async(name,detail={})=>{
    const value=await page.evaluate(`(async()=>{const s=${KZ},link=document.querySelector('link[rel="icon"]');return {visibility:document.visibilityState,source:s.state.sourceHasNew('another'),any:s.state.anySourceHasNew(),
      favicon:{href:link.getAttribute('href'),type:link.getAttribute('type'),sizes:link.getAttribute('sizes')},scroll:document.querySelector('#candidatesCol').scrollTop};})()`);
    records.push({name,...detail,...value});fs.writeFileSync(path.join(root,'matrix.json'),JSON.stringify({run,records},null,2));console.log('ok '+name);
  };
  const quiet=async()=>{await page.poll(`(async()=>!await ${attention})()`,20000);};
  const sourcePresentation=async({selected,pinned,online=true})=>{
    const actual=await page.evaluate(`(async()=>{const s=${KZ},row=document.querySelector('.hostpick[data-source="another"]'),chip=document.querySelector('.pinned-source[data-source="another"]');
      return {fact:s.state.sourceHasNew('another'),rowNew:row?.classList.contains('has-new'),rowCurrent:row?.classList.contains('current'),rowOffline:row?.classList.contains('off'),
        rowTitle:row?.title,rowAria:row?.getAttribute('aria-label'),chip:!!chip,chipNew:chip?.classList.contains('has-new'),chipOn:chip?.classList.contains('on')};})()`);
    assert(actual.fact);assert(actual.rowNew);assert.equal(actual.rowCurrent,selected);assert.equal(actual.rowOffline,!online);assert.equal(actual.rowTitle,actual.rowAria);assert(actual.rowTitle.includes('New images.'));
    assert.equal(actual.chip,pinned);if(pinned){assert(actual.chipNew);assert.equal(actual.chipOn,selected);}return actual;
  };
  await page.send('Page.addScriptToEvaluateOnNewDocument',{source:`(${traceFeedWrites.toString()})()`});
  await page.send('Emulation.setDeviceMetricsOverride',{width:1400,height:900,deviceScaleFactor:1,mobile:false});
  await page.goto(ENGINE+'/#another');await page.poll(`(async()=>${KZ}.state.sourceDelivery()==='ready'&&!${KZ}.state.inventory.loading)()`,20000);
  await page.evaluate(`(async()=>${KZ}.actions.hosts.patch('another',{pinned:true,autoRefresh:true}))()`);await select();await anchor();
  const original=await page.evaluate(`(()=>{const l=document.querySelector('link[rel="icon"]');return {href:l.getAttribute('href'),type:l.getAttribute('type'),sizes:l.getAttribute('sizes')};})()`);
  return owned.run(async()=>{try{
    await checkSupersededCompensation();
    if(!process.env.E2E_MATRIX_FROM||process.env.E2E_MATRIX_FROM==='source-edge'){
    // Observe the real source bindings before arrival, off-current, and after
    // actual feed exposure. Never toggle has-new/current or substitute CSS.
    const sourceStyles=async()=>{
      await page.poll(`(()=>{const b=document.querySelector('.pinned-source[data-source="another"]');return b&&b.getAnimations({subtree:true}).filter(a=>a instanceof CSSTransition).every(a=>a.playState==='finished');})()`);
      return page.evaluate(`(()=>{
        const probe=document.createElement('span');document.body.appendChild(probe);
        const color=token=>{probe.style.color='var('+token+')';return getComputedStyle(probe).color;};
        const colors={attention:color('--attention'),selection:color('--secondary')};probe.remove();
        const read=(selector,nameSelector,otherSelector)=>{
          const el=document.querySelector(selector),name=el.querySelector(nameSelector),s=getComputedStyle(el),r=el.getBoundingClientRect();
          return {color:s.color,name:getComputedStyle(name).color,
            edge:{borders:['Top','Right','Bottom','Left'].map(side=>[s['border'+side+'Color'],s['border'+side+'Width'],s['border'+side+'Style']]),shadow:s.boxShadow,outline:[s.outlineColor,s.outlineWidth,s.outlineStyle]},
            geometry:{width:r.width,height:r.height},box:r.toJSON(),nameBox:name.getBoundingClientRect().toJSON(),
            others:[...el.querySelectorAll(otherSelector)].map(child=>getComputedStyle(child).color)};
        };
        return {colors,chip:read('.pinned-source[data-source="another"]','.source-name','.source-progress'),
          row:read('.hostpick[data-source="another"]','.hname','.haddr,.hdot,.icon-button,.dl,.rm')};
      })()`);
    };
    const openSource=async()=>{
      await invoke('source.menu.open');await page.poll(`document.querySelector('#hostBtn').getAttribute('aria-expanded')==='true'`);
      await page.evaluate(`document.querySelector('.hostpick[data-source="another"]').scrollIntoView({block:'nearest'})`);await frame();
    };
    const sourceCapture=async(name,quiet=null)=>{
      await openSource();const styles=await sourceStyles();
      const image=await page.send('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(shots,name+'-open.png'),Buffer.from(image.data,'base64'));
      // Decode the full captured frame in the browser. Verify actual painted
      // name and edge colors, not just matching classes or computed tokens.
      const pixels=await page.evaluate(`(async()=>{
        const styles=${JSON.stringify(styles)},quiet=${JSON.stringify(quiet?.styles??null)},image=new Image();image.src='data:image/png;base64,${image.data}';await image.decode();
        const c=document.createElement('canvas');c.width=image.width;c.height=image.height;const ctx=c.getContext('2d');ctx.drawImage(image,0,0);
        const data=ctx.getImageData(0,0,c.width,c.height).data;
        const count=(box,color,edge=false)=>{
          const rgb=color.match(/[\\d.]+/g).slice(0,3).map(Number);let n=0;
          for(let y=Math.max(0,Math.floor(box.top));y<Math.min(c.height,Math.ceil(box.bottom));y++)
            for(let x=Math.max(0,Math.floor(box.left));x<Math.min(c.width,Math.ceil(box.right));x++){
              if(edge&&!(x>box.left+box.width/4&&x<box.right-box.width/4&&(y<box.top+2||y>=box.bottom-2)))continue;
              const i=(y*c.width+x)*4;if(rgb.every((v,k)=>Math.abs(data[i+k]-v)<=3)&&data[i+3]===255)n++;
            }
          return n;
        };
        const nameRaster=async box=>{
          const {data}=ctx.getImageData(Math.floor(box.left),Math.floor(box.top),Math.ceil(box.right)-Math.floor(box.left),Math.ceil(box.bottom)-Math.floor(box.top));
          return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data))).map(v=>v.toString(16).padStart(2,'0')).join('');
        };
        const paint=box=>{
          const samples=[];
          for(let y=Math.max(0,Math.floor(box.top));y<Math.min(c.height,Math.ceil(box.bottom));y++)
            for(let x=Math.max(0,Math.floor(box.left));x<Math.min(c.width,Math.ceil(box.right));x++){
              const i=(y*c.width+x)*4;samples.push([data[i],data[i+1],data[i+2]]);
            }
          return samples;
        };
        const analyze=${analyzeNamePaint.toString()};
        return Object.fromEntries(await Promise.all(['chip','row'].map(async surface=>{const s=styles[surface];return [surface,{
          nameAttention:count(s.nameBox,styles.colors.attention),nameRaster:await nameRaster(s.nameBox),
          namePaint:analyze(paint(s.nameBox),styles.colors.attention,quiet?.[surface].name??s.name),
          edgeAttention:count(s.box,styles.colors.attention,true),edgeSelection:count(s.box,styles.colors.selection,true)}];})));
      })()`);
      await record(name,{styles,pixels});await invoke('source.menu.close');await frame();await shot(name+'-closed');return {styles,pixels};
    };
    // Park the pointer outside chrome so hover never changes either baseline.
    await page.mouse('mouseMoved',1390,890,{buttons:0});await quiet();
    const baseline=await sourceCapture('source-edge-quiet-selected');
    await page.evaluate(`(async()=>${KZ}.actions.hosts.select('fixture-dir'))()`);
    const baselineOff=await sourceCapture('source-edge-quiet-unselected');
    await select();await page.poll(`(async()=>!${KZ}.state.inventory.loading)()`,20000);
    const name=await publish('source-edge.png');await page.poll(has(name));await page.poll(attention);
    const selected=await sourceCapture('source-edge-unseen-selected',baseline);
    await page.evaluate(`(async()=>${KZ}.actions.hosts.select('fixture-dir'))()`);
    const unselected=await sourceCapture('source-edge-unseen-unselected',baselineOff);
    await select();await page.poll(`(async()=>!${KZ}.state.inventory.loading)()`,20000);
    assert(await page.evaluate(has(name)),'opening the source is not exposure');
    const returned=await sourceCapture('source-edge-unseen-selected-again',baseline);
    await reveal(name);await page.poll(seen(name));await quiet();
    const exposed=await sourceCapture('source-edge-exposed-selected');
    await remove([name]);await anchor();
    // Keep all red-run frames and exposure outcomes before the first failing
    // assertion, so the original CSS supplies a complete visual comparison.
    for(const surface of ['chip','row']){
      const normal=baseline.styles[surface];
      for(const [label,snapshot] of [['selected',selected],['selected-again',returned]]){
        const actual=snapshot.styles[surface];
        assert.deepEqual(actual.edge,normal.edge,surface+' '+label+' keeps its quiet selected edge');
        assert.equal(actual.color,normal.color,surface+' '+label+' keeps parent color');
        assert.deepEqual(actual.others,normal.others,surface+' '+label+' colors only the name');
        assert.equal(actual.name,baseline.styles.colors.attention,surface+' '+label+' name is orange');
        assert.deepEqual(actual.geometry,normal.geometry,surface+' '+label+' geometry unchanged');
        assert.notEqual(snapshot.pixels[surface].nameRaster,baseline.pixels[surface].nameRaster,surface+' '+label+' changes quiet name paint');
        assert(snapshot.pixels[surface].namePaint.painted,surface+' '+label+' strongest text pixels follow attention, not quiet colour');
        assert(snapshot.pixels[surface].edgeSelection>0,surface+' '+label+' paints selected edge pixels');
        assert.equal(snapshot.pixels[surface].edgeAttention,0,surface+' '+label+' has no orange edge pixels');
      }
      const off=unselected.styles[surface],after=exposed.styles[surface];
      assert.equal(off.name,baseline.styles.colors.attention,surface+' off-current name remains orange');
      assert.notEqual(unselected.pixels[surface].nameRaster,baselineOff.pixels[surface].nameRaster,surface+' off-current changes its own quiet raster');
      assert(unselected.pixels[surface].namePaint.painted,surface+' off-current strongest text pixels follow attention, not quiet colour');
      assert(unselected.pixels[surface].edgeAttention>0,surface+' off-current paints orange edge');
      assert.deepEqual(after.edge,normal.edge,surface+' exposure restores quiet edge');
      assert.equal(after.name,normal.name,surface+' exposure restores quiet name');
      assert.equal(after.color,normal.color,surface+' exposure restores parent color');
      assert.deepEqual(after.others,normal.others,surface+' exposure preserves other colors');
      assert.deepEqual(after.geometry,normal.geometry,surface+' exposure preserves geometry');
      assert.equal(exposed.pixels[surface].nameAttention,0,surface+' exposure clears orange name pixels');
      // Antialiased text need not contain even one solid pixel of its computed
      // color. Compare the decoded name region with its own quiet raster.
      assert.equal(exposed.pixels[surface].nameRaster,baseline.pixels[surface].nameRaster,surface+' exposure restores the quiet name raster');
      assert(exposed.pixels[surface].edgeSelection>0,surface+' exposure paints selected edge');
    }
    assert.equal(unselected.styles.chip.color,baseline.styles.colors.attention,'off-current whole-button color remains orange');
    assert(unselected.styles.chip.edge.borders.every(([color,width,style])=>color===baseline.styles.colors.attention&&width==='1px'&&style==='solid'),'off-current pill retains its exact orange border');
    assert.equal(unselected.styles.row.edge.shadow,baseline.styles.colors.attention+' 0px 0px 0px 1px inset','off-current picker retains its exact orange inset shadow');
    await record('source-edge-contract-passes');
    if(process.env.E2E_MATRIX_FROM==='source-edge'){console.log('PASS focused source edge consumer outcomes');return records;}
    }
    if(!['sticky','failed','single'].includes(process.env.E2E_MATRIX_FROM)){
    // Navigation, current assignment, filter remount and unpinned membership.
    const browsing=()=>page.evaluate(`(async()=>{const s=${KZ};return {current:s.state.current(),trail:s.state.currentStack(),url:location.href,top:document.querySelector('.card[data-name="bulk-00035.png"]').getBoundingClientRect().top};})()`);
    const beforeBrowsing=await browsing(),above=await publish('above.png',{mtime:4102445000});
    const retained=await publish('retained.png');await page.poll(has(retained));await page.poll(has(above));
    await page.poll(`(async()=>{const s=${KZ};return s.state.entriesWithKnownSize().some(i=>s.state.images[i].filename===${JSON.stringify(above)});})()`,20000);await frame();
    const afterBrowsing=await browsing();assert.deepEqual(afterBrowsing.current,beforeBrowsing.current);assert.deepEqual(afterBrowsing.trail,beforeBrowsing.trail);assert.equal(afterBrowsing.url,beforeBrowsing.url);assert(Math.abs(afterBrowsing.top-beforeBrowsing.top)<=1);
    await record('above-below-arrivals-preserve-anchor',{before:beforeBrowsing,after:afterBrowsing});await remove([above]);
    await page.evaluate(`(async()=>${KZ}.actions.folders.select(${JSON.stringify('hidden-'+run)}))()`);await page.poll(`(async()=>${KZ}.state.view().length===0)()`);
    assert(await page.evaluate(has(retained)));assert(await page.evaluate(attention));await record('folder-hidden-item-retains-shared-attention');
    await page.evaluate(`(async()=>${KZ}.actions.folders.select(''))()`);
    await page.evaluate(`(async()=>${KZ}.actions.current.set('another',${JSON.stringify(retained)}))()`);await frame();assert(await page.evaluate(has(retained)));
    await page.evaluate(`(async()=>{const s=${KZ};s.actions.ui.setFilter('bulk-');await s.actions.hosts.select('fixture-dir');await s.actions.hosts.select('another');})()`);
    await page.poll(`(async()=>!${KZ}.state.inventory.loading)()`,20000);assert(await page.evaluate(has(retained)));
    await sourcePresentation({selected:true,pinned:true});
    await page.evaluate(`(async()=>${KZ}.actions.hosts.patch('another',{autoRefresh:false}))()`);await sourcePresentation({selected:true,pinned:true});
    await page.evaluate(`(async()=>${KZ}.actions.hosts.patch('another',{autoRefresh:true}))()`);await sourcePresentation({selected:true,pinned:true});
    await control({failures:{listing:503}});await refresh();await page.poll(`(async()=>${KZ}.state.hosts.another.online===false)()`);await sourcePresentation({selected:true,pinned:true,online:false});
    await control({failures:{}});await refresh();await page.poll(`(async()=>${KZ}.state.hosts.another.online===true)()`);await sourcePresentation({selected:true,pinned:true});
    await page.evaluate(`(async()=>${KZ}.actions.hosts.select('fixture-dir'))()`);await sourcePresentation({selected:false,pinned:true});
    await page.evaluate(`(async()=>${KZ}.actions.hosts.select('another'))()`);await sourcePresentation({selected:true,pinned:true});
    await page.evaluate(`(async()=>${KZ}.actions.hosts.patch('another',{pinned:false}))()`);await invoke('source.menu.open');
    await page.poll(`document.querySelector('.hostpick[data-source="another"]')?.classList.contains('has-new')`);assert(await page.evaluate(`(async()=>${KZ}.state.anySourceHasNew())()`));
    await record('navigation-filter-unpinned-retains',await sourcePresentation({selected:true,pinned:false}));await invoke('source.menu.close');await page.evaluate(`(async()=>${KZ}.actions.hosts.patch('another',{pinned:true}))()`);await sourcePresentation({selected:true,pinned:true});
    await anchor();await reveal(retained);await page.poll(seen(retained));await quiet();await remove([retained]);

    // Exact holes: view the higher arrival before removing the lower one.
    await anchor();const low=await publish('hole-a.png',{mtime:4102445001}),high=await publish('hole-b.png');await reveal(high);await page.poll(seen(high));
    assert(await page.evaluate(has(low)));assert(await page.evaluate(attention));
    const before=await (await fetch(ENGINE+'/api/collections/another/entries?inventory=1&arrivals=items-v1')).json();
    await remove([low]);await quiet();const after=await (await fetch(ENGINE+'/api/collections/another/entries?inventory=1&arrivals=items-v1')).json();
    assert.equal(after.arrivals.sequence,before.arrivals.sequence);assert.equal(after.arrivals.latestVisibleSeq,before.arrivals.latestVisibleSeq);assert(after.arrivals.revision>before.arrivals.revision);
    await record('out-of-order-hole-and-lower-removal',{before:before.arrivals,after:after.arrivals});await remove([high]);

    // A real second tab supplies actual browser visibility; no hidden overrides.
    await anchor();const hidden=await publish('hidden-tab.png');await invoke('keys.panel.toggle');await reveal(hidden);assert(await page.evaluate(has(hidden)));
    const {targetId}=await page.send('Target.createTarget',{url:'about:blank'}),port=new URL(page.wsUrl).port;
    const target=(await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.id===targetId);
    const other=new CDP(page.proc,target.webSocketDebuggerUrl);await other.connect();
    try{await other.send('Page.bringToFront');await page.poll(`document.visibilityState==='hidden'`,10000);await invoke('keys.panel.close');assert(await page.evaluate(has(hidden)));await record('native-hidden-tab-retains');}
    finally{await page.send('Page.bringToFront');await page.send('Target.closeTarget',{targetId});other.ws.close();}
    await page.poll(`(async()=>document.visibilityState==='visible'&&!await ${has(hidden)})()`,10000);await record('native-visible-recovery-exposes');await remove([hidden]);

    // Real modal and workbench closures invalidate without a feed scroll.
    for(const kind of ['modal','workbench']){
      await anchor();const name=await publish(kind+'.png');
      await invoke('keys.panel.toggle');await reveal(name);
      if(kind==='workbench'){await invoke('workbench.openEntry',{id:'another:bulk-00035.png'});await invoke('keys.panel.close');}
      await page.poll(kind==='modal'?`!!document.querySelector('.modal-backdrop')`:`!document.querySelector('#diff').hidden`);
      assert(await page.evaluate(has(name)));const scroll=await page.evaluate(`document.querySelector('#candidatesCol').scrollTop`);
      await shot(kind+'-covered');await record(kind+'-covered-retains');
      await invoke(kind==='modal'?'keys.panel.close':'workbench.hide');await page.poll(seen(name));
      assert.equal(await page.evaluate(`document.querySelector('#candidatesCol').scrollTop`),scroll);await record(kind+'-close-exposes-without-scroll');await remove([name]);
    }

    // A partial native source popup covers just this tiny loaded image. Its
    // visibility change must expose it without scrolling or a global veto.
    await page.send('Emulation.setDeviceMetricsOverride',{width:800,height:900,deviceScaleFactor:1,mobile:false});await anchor();
    const popup=await publish('popup.png',{width:20,height:20,mtime:4102445002});await invoke('keys.panel.toggle');await reveal(popup);await invoke('source.menu.open');
    await page.evaluate(`(()=>{const image=document.querySelector('.card[data-name="${popup}"] img'),menu=document.querySelector('#hostDrop'),col=document.querySelector('#candidatesCol');const a=image.getBoundingClientRect(),b=menu.getBoundingClientRect();col.scrollTop+=(a.top+a.height/2)-(b.top+b.height/2);})()`);await frame();
    const popupGeometry=await page.evaluate(`(()=>{const a=document.querySelector('.card[data-name="${popup}"] img').getBoundingClientRect(),b=document.querySelector('#hostDrop').getBoundingClientRect();return {covered:a.left>=b.left&&a.right<=b.right&&a.top>=b.top&&a.bottom<=b.bottom,scroll:document.querySelector('#candidatesCol').scrollTop};})()`);
    assert(popupGeometry.covered,'actual native popup fully covers the media rectangle');await invoke('keys.panel.close');await frame();assert(await page.evaluate(has(popup)));
    await shot('popup-covered');await record('partial-popup-only-covered-media-retains',popupGeometry);await invoke('source.menu.close');await page.poll(seen(popup));
    assert.equal(await page.evaluate(`document.querySelector('#candidatesCol').scrollTop`),popupGeometry.scroll);await record('popup-close-exposes-without-scroll');await remove([popup]);
    await page.send('Emulation.setDeviceMetricsOverride',{width:1400,height:900,deviceScaleFactor:1,mobile:false});
    }

    // A sticky foot is a genuine painted occluder, not the whole card box.
    if(!['failed','single'].includes(process.env.E2E_MATRIX_FROM)){
    await anchor();const sticky=await publish('sticky.png',{width:20,height:20});await invoke('keys.panel.toggle');await reveal(sticky);
    await page.evaluate(`(()=>{const card=document.querySelector('.card[data-name="${sticky}"]'),a=card.querySelector('img').getBoundingClientRect(),b=card.querySelector('.card-foot').getBoundingClientRect(),col=document.querySelector('#candidatesCol');col.scrollTop+=(a.top+a.height/2)-(col.getBoundingClientRect().bottom-b.height/2);})()`);await frame();
    const foot=await page.evaluate(`(()=>{const card=document.querySelector('.card[data-name="${sticky}"]'),a=card.querySelector('img').getBoundingClientRect(),b=card.querySelector('.card-foot').getBoundingClientRect();return {covered:a.left>=b.left&&a.right<=b.right&&a.top>=b.top&&a.bottom<=b.bottom};})()`);assert(foot.covered,'sticky foot fully covers native image');
    await invoke('keys.panel.close');await frame();assert(await page.evaluate(has(sticky)));await record('sticky-foot-covered-retains',foot);await reveal(sticky);await page.poll(seen(sticky));await remove([sticky]);
    }

    // Failed decode cannot acknowledge; authoritative removal clears attention.
    if(process.env.E2E_MATRIX_FROM!=='single'){
    await anchor();const failed=await publish('failed.png',{fixture:'undecodable',width:undefined,height:undefined});await reveal(failed,{loaded:false});
    await page.poll(`!!document.querySelector('.card[data-name="${failed}"] .media-failure')`,20000);assert(await page.evaluate(has(failed)));await record('failed-decode-retains');await remove([failed]);await quiet();

    // Paused audio uses the actual painted face, never playback completion.
    await anchor();const audio=await publish('audio.wav',{fixture:'media/workflow.wav',width:undefined,height:undefined});await invoke('keys.panel.toggle');await reveal(audio);
    assert(await page.evaluate(has(audio)));assert(await page.evaluate(`document.querySelector('.card[data-name="${audio}"] audio').paused`));await invoke('keys.panel.close');await page.poll(seen(audio));await record('painted-paused-audio-exposes');await remove([audio]);
    }

    // A one-row filtered view has no visible rail but still shares attention.
    await anchor();const single=await publish('one-row.png');await invoke('keys.panel.toggle');await reveal(single);await page.evaluate(`(async()=>${KZ}.actions.ui.setFilter(${JSON.stringify(single)}))()`);
    await page.poll(`(async()=>${KZ}.state.view().length===1)()`);await page.poll(`!!document.querySelector('.card[data-name="${single}"]')`);await frame();
    assert(await page.evaluate(has(single)));assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#feedRail')).visibility`),'hidden');
    await invoke('keys.panel.close');await page.poll(seen(single));await record('one-row-shared-owner-exposes');await page.evaluate(`(async()=>${KZ}.actions.ui.setFilter(''))()`);await remove([single]);

    // Decode actual favicon pixels and restore all original attributes.
    await anchor();const hiddenByDelete=await publish('hidden-by-delete.png');await page.poll(has(hiddenByDelete));
    await invoke('image.delete.request',{id:'another:'+hiddenByDelete});
    // ConfirmDelete owns successful modal closure around the semantic writer.
    await page.clickAt('#confirmPanel .confirm-ok');await page.poll(`!document.querySelector('#confirmOverlay')`);await quiet();
    assert.deepEqual(await page.evaluate(`(()=>{const l=document.querySelector('link[rel="icon"]');return {href:l.getAttribute('href'),type:l.getAttribute('type'),sizes:l.getAttribute('sizes')};})()`),original);
    await record('last-unseen-hide-command-clears-source-and-favicon');await remove([hiddenByDelete]);
    await anchor();const icon=await publish('favicon.png');await page.poll(attention);
    const pixel=await page.evaluate(`(async()=>{const image=new Image();image.src=document.querySelector('link[rel="icon"]').href;await image.decode();const c=document.createElement('canvas');c.width=c.height=64;const x=c.getContext('2d');x.drawImage(image,0,0,64,64);return {dot:[...x.getImageData(50,14,1,1).data],separator:[...x.getImageData(50,1,1,1).data]};})()`);
    assert.deepEqual(pixel.dot,[255,102,102,255]);assert.deepEqual(pixel.separator,[255,255,255,255]);await shot('unseen-selected-source');await record('favicon-native-pixels',pixel);
    await reveal(icon);await quiet();assert.deepEqual(await page.evaluate(`(()=>{const l=document.querySelector('link[rel="icon"]');return {href:l.getAttribute('href'),type:l.getAttribute('type'),sizes:l.getAttribute('sizes')};})()`),original);
    await shot('all-seen');await record('last-exposure-restores-all-favicon-attributes');await remove([icon]);
    await page.goto(ENGINE+'/#another');await page.evaluate('window.__unseenReloadProbe=true');await page.send('Page.reload');
    await page.poll(`(async()=>document.readyState==='complete'&&window.__unseenReloadProbe===undefined&&${KZ}.state.sourceDelivery()==='ready'&&!${KZ}.state.inventory.loading)()`,20000);assert.equal(await page.evaluate(attention),false);await record('reload-quiet-baseline');
    console.log('PASS '+records.length+' real unseen matrix consumer outcomes');return records;
  }catch(error){await shot('failure').catch(()=>{});await record('FAIL',{error:error.message}).catch(()=>{});throw error;} });
}
module.exports={run};
if(require.main===module)(async()=>{const page=await CDP.launch(9355,{windowSize:'1600,1200'}),errors=await collectPageErrors(page);try{await run(page);assert.deepEqual(errors,[],'zero uncaught page errors');}finally{fs.writeFileSync(path.join(process.env.E2E_EVIDENCE,'page-errors.json'),JSON.stringify(errors,null,2));await page.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
