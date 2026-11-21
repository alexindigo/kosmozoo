// Real-browser contract: allocated picker width owns tracks and virtual rows.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter } = require('./variation-add-helpers.cjs');
const { openImageAdd, waitForInputPicker } = require('./image-picker-helpers.cjs');
const ENGINE = process.env.E2E_ENGINE, FAKE = process.env.E2E_FAKE, E = process.env.E2E_EVIDENCE;
const KZ = `(await import('/store/instance.js')).appStore`;
const geometry = `(()=>{
  const popup=document.querySelector('.vz-input-popover'),list=popup.querySelector('.vz-input-list');
  const rows=[...popup.querySelectorAll('.vz-input-row')].sort((a,b)=>a.getBoundingClientRect().top-b.getBoundingClientRect().top);
  const row=rows[0],tiles=[...row.querySelectorAll('.vz-input-tile')].map(t=>t.getBoundingClientRect());
  const r=row.getBoundingClientRect(),gap=parseFloat(getComputedStyle(row).columnGap),foot=popup.querySelector('.vz-input-summary');
  const widths=tiles.map(t=>t.width),heights=tiles.map(t=>t.height),style=getComputedStyle(popup);
  const chrome=['paddingLeft','paddingRight','borderLeftWidth','borderRightWidth'].reduce((sum,k)=>sum+parseFloat(style[k]),0);
  return {popup:popup.getBoundingClientRect().width,columns:tiles.length,widths,heights,gap,
    remainder:r.right-tiles.at(-1).right,overflow:list.scrollWidth-list.clientWidth,
    rowStep:rows[1].getBoundingClientRect().top-r.top,
    footerFloor:Math.min(foot.scrollWidth+chrome,innerWidth-8)};
})()`;
(async()=>{
  assert(ENGINE&&FAKE&&E);
  const page=await CDP.launch(9481,{windowSize:'1400,1000'}),errors=await collectPageErrors(page),results=[];
  try {
    const graph={'11':{class_type:'LoadImage',inputs:{image:'grid-00.png'}},'14':{class_type:'SaveImage',inputs:{images:['11',0],filename_prefix:'grid'}}};
    const response=await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reset:true,
      publishInputs:Array.from({length:40},(_,i)=>({name:`grid-${String(i).padStart(2,'0')}.png`,fixture:'flux-basic.png',width:96,height:64,color:[60,150,210,255]})),
      publish:[{name:'grid-target.png',fixture:'flux-lora.png',graph}]})});
    assert(response.ok);
    await page.goto(ENGINE+'/#fake');
    await page.poll(`(async()=>${KZ}.state.images.length>0)()`,20000);
    await page.evaluate(`fetch('/api/collections/fake/entries/grid-target.png/bytes')`);
    await page.evaluate(`(async()=>${KZ}.handles.invoke('variations.open',{id:'fake:grid-target.png'}))()`);
    await addParameter(page,'11.image'); await openImageAdd(page); await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page);
    await page.poll(`document.querySelectorAll('.vz-input-row').length>1`);
    const check=async(label)=>{
      await page.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      const data=await page.evaluate(geometry); results.push({label,...data});
      assert(Math.abs(data.remainder)<1,`${label}: last column fills content width: ${JSON.stringify(data)}`);
      assert(Math.max(...data.widths)-Math.min(...data.widths)<1,`${label}: equal tracks`);
      assert(data.widths.every((w,i)=>Math.abs(w-data.heights[i])<1),`${label}: square tiles`);
      assert(Math.abs(data.rowStep-data.heights[0]-data.gap)<1,`${label}: virtual row follows tile height`);
      assert(data.overflow<=1,`${label}: no horizontal grid overflow`);
      assert(data.popup+1>=data.footerFloor,`${label}: intrinsic footer floor retained`);
    };
    for(const width of [1400,380,270,210,1400]){
      await page.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await page.poll(`document.querySelector('.vz-input-popover').getBoundingClientRect().right<=innerWidth+1`);
      await check(`viewport-${width}`);
    }
    // Presentation-only allocation probes exercise widths beyond the preferred size.
    for(const width of [385,457,620]){
      await page.evaluate(`document.querySelector('.vz-input-popover').style.width='${width}px'`);
      await check(`popup-${width}`);
    }
    await page.evaluate(`document.querySelector('.vz-input-popover').style.width='457px'`);
    await page.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
    await page.poll(`[...document.querySelectorAll('.vz-input-option')].filter(t=>{const r=t.getBoundingClientRect(),v=document.querySelector('.vz-input-list').getBoundingClientRect();return r.bottom>v.top&&r.top<v.bottom}).every(t=>{const i=t.querySelector('img');return i?.complete&&i.naturalWidth>0})`,20000);
    fs.writeFileSync(E+'/picker-grid-fill.png',Buffer.from((await page.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    for(const [name,selector] of [['header','#chrome'],['title','.vz-title'],['catalogue','.vz-catalogue'],['editor','.vz-sliders'],['summary','.vz-right'],['picker','.vz-input-popover']]){
      const clip=await page.evaluate(`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return{x:Math.max(0,r.x),y:Math.max(0,r.y),width:Math.min(r.right,innerWidth)-Math.max(0,r.x),height:Math.min(r.bottom,innerHeight)-Math.max(0,r.y),scale:2}})()`);
      if(clip.width>0&&clip.height>0)fs.writeFileSync(E+'/review-'+name+'.png',Buffer.from((await page.send('Page.captureScreenshot',{format:'png',clip})).data,'base64'));
    }
    assert.deepEqual(errors,[]);
    console.log('PASS picker width-filling tracks, square tiles, virtual rows, footer floor and no overflow',JSON.stringify(results));
  } finally {fs.writeFileSync(E+'/picker-grid-geometry.json',JSON.stringify(results,null,2));await page.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
