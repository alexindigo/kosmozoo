// Real pointer toggles at depth, without clickAt's implicit scrollIntoView.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, removeRecordedImage } = require('./variation-add-helpers.cjs');
const { openImageAdd, waitForInputPicker } = require('./image-picker-helpers.cjs');
const E = process.env.E2E_EVIDENCE, ENGINE = process.env.E2E_ENGINE, FAKE = process.env.E2E_FAKE;
const PEXELS = process.env.E2E_PEXELS;
const settle = page => page.evaluate(`new Promise(resolve=>{let n=12;function step(){if(--n)requestAnimationFrame(step);else resolve(true)}requestAnimationFrame(step)})`);
const count = '.vz-input-summary > span:first-child';
const snapshot = (page, point) => page.evaluate(`(()=>{
  const p=document.querySelector('.vz-input-popover'),q=s=>p.querySelector(s),l=q('.vz-input-list');
  const box=el=>{if(!el)return null;const {x,y,width,height}=el.getBoundingClientRect();return [x,y,width,height]};
  const hit=point=>document.elementFromPoint(...point)?.closest('.vz-input-option');
  const t=hit(${JSON.stringify(point)});
  return {popup:box(p),list:box(l),toolbar:box(q('.vz-input-toolbar')),footer:box(q('.vz-input-summary')),
    count:box(q('${count}')),status:box(q('.vz-input-status')),tile:box(t),offset:l.scrollTop,
    name:t?.dataset.inputName,selected:t?.getAttribute('aria-selected'),text:q('${count}').textContent};
})()`);
const capture = async (page, name) => {
  if (!E) return;
  const image = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`${E}/${name}.png`, Buffer.from(image.data, 'base64'));
};
async function toggleAtDepth(page, mode, offset) {
  await page.evaluate(`document.querySelector('.vz-input-list').scrollTop=${offset}`);
  await settle(page);
  const point = await page.poll(`(()=>{
    const l=document.querySelector('.vz-input-list'),v=l.getBoundingClientRect();
    if(l.scrollTop<${offset})return false;
    const t=[...l.querySelectorAll('.vz-input-option[aria-selected=false]')].find(t=>{const r=t.getBoundingClientRect();return r.top>v.top+15&&r.bottom<v.bottom-15});
    if(!t)return false;
    const r=t.getBoundingClientRect(),point=[(r.left+r.right)/2,(r.top+r.bottom)/2];
    return document.elementFromPoint(...point)?.closest('.vz-input-option')===t&&point;
  })()`);
  const before = await snapshot(page, point);
  assert(before.offset >= offset);
  assert.equal(before.text, '9 selected in listing; 9 in image set.');
  assert.equal(before.selected, 'false');
  await capture(page, `${mode}-9-selected`);
  for (const expected of [10, 9]) {
    const selector = `.vz-input-option[data-input-name=${JSON.stringify(before.name)}]`;
    await page.mouse('mouseMoved', ...point);
    await page.mouse('mousePressed', ...point, { clickCount: 1, buttons: 1 });
    await page.mouse('mouseReleased', ...point, { clickCount: 1, buttons: 0 });
    const text = `${expected} selected in listing; ${expected} in image set.`;
    await page.poll(`document.querySelector('${count}').textContent===${JSON.stringify(text)} && document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-selected')==='${expected === 10}'`);
    await settle(page);
    const after = await snapshot(page, point);
    if (expected === 10) await capture(page, `${mode}-10-selected`);
    console.log(JSON.stringify({mode, expected, before, after}));
    assert.deepEqual({ ...after, selected: before.selected, text: before.text }, before, `${mode}: ${expected} selected must preserve all layout and the resource under the pointer`);
    assert.equal(await page.evaluate(`document.querySelector('${count}').title`), text, 'full exact count remains available even if clipped');
  }
}

(async () => {
  assert(ENGINE && FAKE);
  const page = await CDP.launch(9481, { windowSize: '1400,1000' }), errors = await collectPageErrors(page);
  try {
    const graph = {'11': {class_type:'LoadImage',inputs:{image:'grid-000.png'}},'14': {class_type:'SaveImage',inputs:{images:['11',0],filename_prefix:'grid'}}};
    assert((await fetch(FAKE+'/__test/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reset:true,
      publishInputs:Array.from({length:280},(_,i)=>({name:`grid-${String(i).padStart(3,'0')}.png`,fixture:'flux-basic.png',width:96,height:64,color:[60+i%7*18,150,210,255]})),
      publish:[{name:'grid-target.png',fixture:'flux-lora.png',graph,mtime:2100009002}]})})).ok);
    const store = `(await import('/store/instance.js')).appStore`;
    const invoke = (id, args) => page.evaluate(`(async()=>${store}.handles.invoke(${JSON.stringify(id)},${JSON.stringify(args)}))()`);
    await page.goto(ENGINE+'/#fake');
    await page.poll(`(async()=>${store}.state.images.length>0)()`,20000);
    await page.evaluate(`fetch('/api/collections/fake/entries/grid-target.png/bytes')`);
    await invoke('variations.open', {id:'fake:grid-target.png'});
    await addParameter(page,'11.image'); await openImageAdd(page); await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page);
    await page.poll(`document.querySelector('[data-input-name="grid-000.png"]')?.getAttribute('aria-selected')==='true'`);
    for(let i=1;i<=8;i++) await page.clickAt(`[data-input-name="grid-00${i}.png"]`);
    await page.poll(`document.querySelector('${count}').textContent.startsWith('9 selected')`);
    await toggleAtDepth(page, 'comfy', 4200);
    const oldOffset = await page.evaluate(`document.querySelector('.vz-input-list').scrollTop`);
    for (let i = 0; i < 5; i++) await page.keyTrusted('ArrowDown', {vk:40});
    await page.poll(`(()=>{const l=document.querySelector('.vz-input-list'),tile=document.activeElement,r=tile.getBoundingClientRect(),v=l.getBoundingClientRect();return tile.matches('.vz-input-option')&&l.scrollTop>${oldOffset}&&r.top>=v.top&&r.bottom<=v.bottom+1})()`);
    if (PEXELS) {
      await page.keyTrusted('Escape', {vk:27});
      await page.poll(`!document.querySelector('.vz-input-popover')`);
      // Reset the Comfy edits before exercising the other consumer with the same target.
      await page.evaluate(`(async()=>{${store}.handles.invoke('variations.close');return true})()`);
      await page.poll(`!!document.querySelector('.vz-discard-confirm')`);
      await page.clickAt('.vz-discard-confirm');
      await page.poll(`!document.querySelector('.vz-panel')`);
      const reply = await fetch(ENGINE+'/api/features/variations/pexels/services',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Fixture photos',url:PEXELS,key:'secret'})});
      assert(reply.ok, `Pexels service fixture: ${reply.status} ${await reply.text()}`);
      await page.goto(ENGINE+'/?picker-text-layout#fake');
      await page.poll(`(async()=>${store}.state.images.length>0)()`,20000);
      await invoke('variations.open', {id:'fake:grid-target.png'});
      await addParameter(page,'11.image'); await removeRecordedImage(page,'11.image'); await openImageAdd(page);
      await page.clickAt('.vz-image-external .vz-input-trigger'); await waitForInputPicker(page);
      const options = await page.poll(`(()=>{const a=[...document.querySelectorAll('.vz-input-option')].slice(0,9);return a.length===9&&a.map(e=>e.dataset.inputName)})()`,20000);
      for (const name of options) await page.clickAt(`.vz-input-option[data-input-name=${JSON.stringify(name)}]`);
      await page.poll(`document.querySelector('${count}').textContent.startsWith('9 selected')`);
      await toggleAtDepth(page, 'pexels', 350);
    }
    assert.deepEqual(errors, []);
    console.log('PASS trusted picker toggles preserve geometry and identity; keyboard reveals the active tile');
  } finally { await page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
