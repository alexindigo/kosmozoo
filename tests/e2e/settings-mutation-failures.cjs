// R04 consumer regression. Isolated, freshly built engine with source `fake`
// backed by tests/fake-comfy.mjs; no live sources. Node 22 + raw CDP helpers.
// Faults replace browser responses only; successful retries use the real engine.
const assert = require('node:assert/strict');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const ENGINE = process.env.E2E_ENGINE || 'http://127.0.0.1:18260';
const KZ = `(await import('/store/instance.js')).appStore`;

async function scenario() {
  const page = await CDP.launch(9398, { windowSize: '1440,1000' });
  const errors = await collectPageErrors(page);
  async function invoke(command, args = {}) {
    return page.evaluate(`(async()=>${KZ}.handles.invoke(${JSON.stringify(command)},${JSON.stringify(args)}))()`);
  }
  async function fault(method, path, message, kind = 'fail') {
    await page.evaluate(`window.__r04.fault=${JSON.stringify({ method, path, message, kind })}`);
  }
  async function failure(message) {
    await page.poll(`Array.from(document.querySelectorAll('.statuschip.error')).some(el=>el.textContent.includes(${JSON.stringify(message)}))`);
    const chips = await page.evaluate(`Array.from(document.querySelectorAll('.statuschip.error')).filter(el=>el.textContent.includes(${JSON.stringify(message)})).map(el=>{
      const r=el.getBoundingClientRect();return {text:el.textContent,visible:r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight};})`);
    assert.equal(chips.length, 1, 'exactly one consumer error for the physical mutation');
    assert(chips[0].visible, 'failure is visible in existing sticky status chrome');
    assert(chips[0].text.includes('repeat the change to retry'));
  }
  async function dismissFailures() {
    await page.evaluate(`(async()=>{const s=${KZ};for(const c of s.state.chips.filter(c=>c.msg.includes('r04-')))s.actions.status.dismiss(c.slot)})()`);
  }
  async function ready() {
    await page.poll(`(async()=>{const s=${KZ};return s.state.host()==='fake'&&!s.state.inventory.loading&&s.state.images.length>0})()`, 20000);
  }
  async function menu() {
    await invoke('menu.close'); await page.clickAt('#menuBtn'); await page.poll(`!!document.querySelector('#sourcePrefix')`);
  }
  async function enginePatch(ns, fields) {
    const response = await fetch(ENGINE + '/api/settings/' + ns, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
    assert(response.ok, 'fixture preference setup acknowledged');
  }
  try {
    await enginePatch('core.files', { sourcePrefix: true });
    await enginePatch('core.judgment', { downvoteHides: true });
    await enginePatch('core.delete', { useAssetsPlus: true });
    await enginePatch('core.ui', { nextImage: 'auto' });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{
      const original=window.fetch.bind(window);window.__r04={fault:null,calls:[],release:null};
      window.fetch=(url,options={})=>{
        const path=new URL(String(url),location.href).pathname,method=options.method||'GET',f=window.__r04.fault;
        if(method!=='GET')window.__r04.calls.push({method,path,body:options.body});
        if(!f||f.path!==path||f.method!==method)return original(url,options);
        window.__r04.fault=null;
        if(f.kind==='hold')return new Promise((resolve,reject)=>{window.__r04.release=()=>original(url,options).then(resolve,reject)});
        return Promise.resolve(new Response(JSON.stringify({error:f.message,reason:'controlled persistence rejection'}),{status:503,headers:{'Content-Type':'application/json'}}));
      };
    })()` });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(ENGINE + '/#fake'); await ready();

    // Native source form paths retain both input values on explicit failure.
    const address = await page.evaluate(`(async()=>${KZ}.state.hosts.fake.address)()`);
    await page.clickAt('#hostBtn'); await page.clickAt('#hostName');
    await page.send('Input.insertText', { text: 'r04-added' });
    await page.clickAt('#hostAddr'); await page.send('Input.insertText', { text: address });
    await fault('POST', '/api/collections', 'r04-add'); await page.clickAt('#hostAdd'); await failure('r04-add');
    assert.deepEqual(await page.evaluate(`[document.querySelector('#hostName').value,document.querySelector('#hostAddr').value]`), ['r04-added', address]);
    assert.equal(await page.evaluate(`(async()=>!!${KZ}.state.hosts['r04-added'])()`), false);
    await dismissFailures();
    // Enter reaches the same add owner and reports once, with form still present.
    await fault('POST', '/api/collections', 'r04-add-key'); await page.clickAt('#hostAddr');
    await page.keyTrusted('Enter', { vk: 13 }); await failure('r04-add-key'); await dismissFailures();
    await page.clickAt('#hostAdd');
    await page.poll(`document.querySelector('#hostName').value===''&&!!document.querySelector('.hostpick[data-source="r04-added"]')`);
    await fault('DELETE', '/api/collections/r04-added', 'r04-remove');
    await page.clickAt('.hostpick[data-source="r04-added"] .rm'); await failure('r04-remove');
    assert(await page.evaluate(`!!document.querySelector('.hostpick[data-source="r04-added"]')`));
    await dismissFailures(); await page.clickAt('.hostpick[data-source="r04-added"] .rm');
    await page.poll(`!document.querySelector('.hostpick[data-source="r04-added"]')`);
    await invoke('source.menu.close');

    await menu(); await fault('PATCH', '/api/settings/core.files', 'r04-prefix');
    await page.clickAt('label:has(#sourcePrefix)'); await failure('r04-prefix');
    assert.equal(await page.evaluate(`document.querySelector('#sourcePrefix').checked`), false, 'optimistic choice retained');
    await page.reload(); await ready(); await menu();
    assert.equal(await page.evaluate(`document.querySelector('#sourcePrefix').checked`), true, 'failed choice was not persisted');
    await fault('PATCH', '/api/settings/core.files', 'r04-prefix-retry');
    await page.clickAt('label:has(#sourcePrefix)'); await failure('r04-prefix-retry');
    await page.evaluate(`(async()=>${KZ}.actions.status.error('unrelated retained status'))()`);
    assert((await invoke('preference.sourcePrefix', { value: false })).ok);
    await page.poll(`!Array.from(document.querySelectorAll('.statuschip')).some(el=>el.textContent.includes('r04-prefix-retry'))`);
    assert(await page.evaluate(`Array.from(document.querySelectorAll('.statuschip')).some(el=>el.textContent.includes('unrelated retained status'))`));
    await page.reload(); await ready(); await menu();
    assert.equal(await page.evaluate(`document.querySelector('#sourcePrefix').checked`), false, 'acknowledged retry survives reload');

    await fault('PATCH', '/api/settings/core.ui', 'r04-next');
    await page.clickAt('#nextImage'); await page.keyTrusted('Home', { vk: 36 }); await page.keyTrusted('Enter', { vk: 13 });
    await failure('r04-next'); assert.equal(await page.evaluate(`document.querySelector('#nextImage').value`), 'older');
    await dismissFailures();
    const down = 'label[title^="thumbs-down"]';
    await fault('PATCH', '/api/settings/core.judgment', 'r04-down'); await page.clickAt(down); await failure('r04-down');
    assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(down + ' input')}).checked`), false);
    await dismissFailures();
    const del = 'label[title^="delete from Comfy hosts"]';
    await fault('PATCH', '/api/settings/core.delete', 'r04-delete'); await page.clickAt(del); await failure('r04-delete');
    assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(del + ' input')}).checked`), true, 'native control retains confirmed policy after rejection');
    await dismissFailures();
    await fault('PATCH', '/api/settings/core.delete', 'r04-delete-held', 'hold'); await page.clickAt(del);
    await page.poll(`typeof window.__r04.release==='function'`);
    assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(del + ' input')}).checked`), true, 'native control retains confirmed policy while pending');
    await page.evaluate(`window.__r04.release()`);
    await page.poll(`document.querySelector(${JSON.stringify(del + ' input')}).checked===false`);
    await invoke('menu.close');

    // A held reset GET cannot reset the newer user-selected binding or issue nulls.
    await page.evaluate(`(async()=>${KZ}.actions.keys.register({id:'r04.binding',key:'F10',command:'menu.toggle',desc:'R04 persistence binding'}))()`);
    await invoke('keys.panel.toggle');
    await page.poll(`!!document.querySelector('#keysReset')`);
    await fault('PATCH', '/api/settings/core.keys', 'r04-key');
    await page.clickAt('#keysList .keyrow:last-child .kbd'); await page.keyTrusted('F9', { vk: 120 });
    await failure('r04-key');
    assert.equal(await page.evaluate(`document.querySelector('#keysList .keyrow:last-child .kbd').textContent`), 'F9');
    await dismissFailures();
    await fault('GET', '/api/settings/core.keys', 'r04-key-read'); await page.clickAt('#keysReset'); await failure('r04-key-read');
    assert.equal(await page.evaluate(`document.querySelector('#keysList .keyrow:last-child .kbd').textContent`), 'F9');
    await dismissFailures();
    await page.evaluate(`(async()=>{window.__r04.release=null;window.__r04.calls=[];const s=${KZ},reset=s.actions.keys.resetAll;
      s.actions.keys.resetAll=()=>{window.__r04.resetResult=reset();return window.__r04.resetResult;};})()`);
    await fault('GET', '/api/settings/core.keys', 'r04-key-read-held', 'hold'); await page.clickAt('#keysReset');
    await page.poll(`typeof window.__r04.release==='function'`);
    await page.clickAt('#keysList .keyrow:last-child .kbd'); await page.keyTrusted('F8', { vk: 119 });
    await page.poll(`Array.from(document.querySelectorAll('.statuschip')).some(el=>el.textContent.includes('r04.binding -> F8'))`);
    await page.evaluate(`window.__r04.release()`);
    assert((await page.evaluate(`window.__r04.resetResult`)).stale, 'held native reset settles explicitly stale');
    assert.equal(await page.evaluate(`document.querySelector('#keysList .keyrow:last-child .kbd').textContent`), 'F8');
    assert.deepEqual(await page.evaluate(`window.__r04.calls.filter(c=>c.path==='/api/settings/core.keys').map(c=>JSON.parse(c.body))`), [{ 'r04.binding': 'F8' }]);
    assert.deepEqual(errors, []);
    console.log('ok R04: source form/membership, single mouse/key errors, optimistic preferences, confirmed delete checkbox, retry/reload, pending-reset generation fence');
  } finally {
    await page.close();
  }
}
scenario().catch(error => { console.error(error); process.exitCode = 1; });
