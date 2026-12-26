const assert = require('node:assert/strict');

// Drive the real acquisition surface; no synthetic mode/select compatibility.
exports.waitForInputPicker = cdp => cdp.poll("!!document.querySelector('.vz-input-popover.is-placed:popover-open:not([inert])')");
exports.openImageAdd = async (cdp, row = '.vz-image-set') => {
  await cdp.poll(`document.querySelector(${JSON.stringify(row + ' .vz-image-add')})?.getBoundingClientRect().height>0`);
};
exports.openImageFolder = async (cdp, row = '.vz-image-set') => {
  await exports.openImageAdd(cdp, row);
  if (!await cdp.evaluate(`document.querySelector(${JSON.stringify(row + ' .vz-folder-trigger')}).getAttribute('aria-expanded')==='true'`))
    await cdp.clickAt(row + ' .vz-folder-trigger');
};
exports.pickInput = async (cdp, name, row = '.vz-image-set') => {
  await exports.openImageAdd(cdp, row);
  await cdp.clickAt(row + ' .vz-input-trigger');
  await exports.waitForInputPicker(cdp);
  await cdp.poll("document.activeElement.matches('.vz-input-list') && getComputedStyle(document.querySelector('.vz-input-popover')).opacity === '1'");
  await cdp.clickAt('.vz-input-search');
  await cdp.evaluate("document.querySelector('.vz-input-search').select()");
  await cdp.send('Input.insertText', { text: name });
  const option = '.vz-input-option[data-input-name=' + JSON.stringify(name) + ']';
  await cdp.poll(`!!document.querySelector(${JSON.stringify(option)})`);
  await cdp.clickAt(option);
  await cdp.keyTrusted('Escape', { vk: 27 });
  await cdp.poll("!document.querySelector('.vz-input-search')");
};

// Native selected previews are viewport-owned. A field/acquisition interaction
// may have scrolled their sheet away; reveal the consumer before checking pixels.
exports.waitForVisibleImages = (cdp, selector) => cdp.poll(`(()=>{
  const images=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(img=>{
    const r=img.getBoundingClientRect();let left=Math.max(0,r.left),top=Math.max(0,r.top),right=Math.min(innerWidth,r.right),bottom=Math.min(innerHeight,r.bottom);
    for(let parent=img.parentElement;parent;parent=parent.parentElement){const style=getComputedStyle(parent),box=parent.getBoundingClientRect();
      if(/auto|scroll|hidden|clip/.test(style.overflowX)){left=Math.max(left,box.left);right=Math.min(right,box.right)}
      if(/auto|scroll|hidden|clip/.test(style.overflowY)){top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom)}
    }
    return right>left&&bottom>top;
  });
  return images.length>0&&images.every(img=>img.complete&&img.naturalWidth>0);
})()`);
exports.waitForSelectedPreviews = async cdp => {
  await cdp.evaluate("document.querySelector('.vz-image-grid').scrollIntoView({block:'center'})");
  await exports.waitForVisibleImages(cdp, '.vz-image-tile img');
};

function inputWindowReady(state, requireFocus) {
  if (requireFocus && !state.focus) throw new Error('Picker focus changed: ' + JSON.stringify(state));
  return state.ready && (!requireFocus || state.visible) ? state : null;
}
exports.inputWindowReady = inputWindowReady;

// Focus can settle before native scrolling reaches the virtualizer. Observe
// public row geometry against the existing idle policy, not an instantaneous
// option count or a private virtualizer/debug port.
exports.waitForIdleInputWindow = async (cdp, expectedName) => {
  const snapshot = `(async()=>{
    const {lookaheadBand,lookaheadRange}=await import('/features/variations/lookahead.js');
    const list=document.querySelector('.vz-input-list'),window=document.querySelector('.vz-input-window');
    const rows=[...document.querySelectorAll('.vz-input-row')],active=document.activeElement;
    const box=list.getBoundingClientRect(),target=active.getBoundingClientRect();
    const focus=active.dataset.inputName===${JSON.stringify(expectedName)};
    const visible=target.left>=box.left-1&&target.right<=box.right+1&&target.top>=box.top-1&&target.bottom<=box.bottom+1;
    const offsets=rows.map(row=>new DOMMatrixReadOnly(getComputedStyle(row).transform).m42).sort((a,b)=>a-b);
    const step=Math.min(...offsets.slice(1).map((offset,index)=>offset-offsets[index]));
    const columns=Math.max(...rows.map(row=>row.querySelectorAll('.vz-input-option').length));
    if(!Number.isFinite(step)||step<=0)return {ready:false,focus,visible};
    const gap=step-rows[0].getBoundingClientRect().height;
    const count=Math.round((window.getBoundingClientRect().height+gap)/step);
    const range={startIndex:Math.floor(list.scrollTop/step),endIndex:Math.min(count-1,Math.ceil((list.scrollTop+list.clientHeight)/step)-1),count};
    const expected=lookaheadRange(range,lookaheadBand(null,performance.now(),step,columns),columns);
    const actual=offsets.map(offset=>Math.round(offset/step));
    return {ready:JSON.stringify(actual)===JSON.stringify(expected),focus,visible,actual,expected,range,columns,step,scrollTop:list.scrollTop,mounted:document.querySelectorAll('.vz-input-option').length};
  })()`;
  try {
    const settled=await cdp.poll(`(async()=>(${inputWindowReady.toString()})(await ${snapshot},${expectedName !== undefined}))()`,3000);
    console.log('SETTLED_INPUT_WINDOW',JSON.stringify(settled));
    return settled;
  } catch(error) {
    await require('./failure-report.cjs').reportFailure(error, [async () => {
      console.error('image picker snapshot', await cdp.evaluate(snapshot));
    }]);
    throw error;
  }
};

function matchesJudgment(request, { collection, name, origin, outputRevision }) {
  const url = new URL(request.url);
  if (decodeURIComponent(url.pathname) !== `/api/collections/${collection}/entries/${name}/judgment` ||
      request.method !== 'PATCH') return false;
  assert.deepEqual(JSON.parse(url.searchParams.get('origin')), origin, 'judgment source identity');
  assert.equal(url.searchParams.get('outputRevision'), String(outputRevision), 'judgment output revision');
  return true;
}

async function holdJudgment(cdp, collection, name) {
  const identity = await cdp.evaluate(`(async()=>{
    const store=(await import('/store/instance.js')).appStore;
    const image=store.state.images.find(image=>image.host===${JSON.stringify(collection)}&&image.filename===${JSON.stringify(name)});
    const response=await fetch('/api/collections/'+encodeURIComponent(${JSON.stringify(collection)})+'/entries?inventory=1&arrivals=items-v1');
    if(!response.ok)throw new Error('Cannot capture judgment origin: '+response.status);
    return {origin:(await response.json()).origin,outputRevision:image?.outputRevision};
  })()`);
  assert(identity.origin && Number.isInteger(identity.outputRevision), 'missing judgment identity: ' + JSON.stringify(identity));
  const expected = { collection, name, ...identity };
  let paused, failure, notify;
  const arrived = new Promise(resolve => { notify = resolve; });
  const onPause = async event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'Fetch.requestPaused') return;
    const params = message.params;
    try {
      if (matchesJudgment(params.request, expected)) {
        assert(!paused, 'duplicate held judgment');
        paused = params; notify(); return;
      }
    } catch (error) { failure = error; notify(); }
    try { await cdp.send('Fetch.continueRequest', { requestId: params.requestId }); }
    catch (error) { failure = error; notify(); }
  };
  cdp.ws.addEventListener('message', onPause);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/judgment*', requestStage: 'Request' }] });
  return {
    async wait() {
      let timer;
      try {
        await Promise.race([arrived, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Judgment request not held: ' + JSON.stringify(expected))), 10000); })]);
        if (failure) throw failure;
        return paused;
      } finally { clearTimeout(timer); }
    },
    async close() {
      await cdp.send('Fetch.disable');
      cdp.ws.removeEventListener('message', onPause);
      if (failure) throw failure;
    },
  };
}

exports.matchesJudgment = matchesJudgment;
exports.holdJudgment = holdJudgment;
