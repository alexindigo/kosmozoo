const assert = require('node:assert/strict');

function acceptedRunMessages(count) {
  return [`Run accepted: ${count} of ${count} jobs sent`,
    `${count} confirmed, 0 partial, 0 unknown, 0 unsent; ${count} sent.`];
}

const runMessages = `[...document.querySelectorAll('.vz-messages .vz-queued')].map(el=>el.textContent)`;

async function assertAcceptedRun(page, count) {
  assert.deepEqual(await page.evaluate(runMessages), acceptedRunMessages(count));
}

async function waitForAcceptedRun(page, count) {
  await page.poll(`JSON.stringify(${runMessages})===${JSON.stringify(JSON.stringify(acceptedRunMessages(count)))}`, 90000);
  await assertAcceptedRun(page, count);
}

Object.assign(exports, { acceptedRunMessages, assertAcceptedRun, waitForAcceptedRun });

// A fresh draft is an ordinary close/discard and reopen of the captured targets.
exports.freshRecipe = async cdp => {
  const opening = await cdp.evaluate(`(async()=>{const s=(await import('/store/instance.js')).appStore;
    return {ids:s.state.variations.images.map(image=>image.id),images:document.querySelectorAll('.vz-image-set').length}})()`);
  await cdp.evaluate(`(async()=>{const s=(await import('/store/instance.js')).appStore;s.handles.invoke('variations.close');return true})()`);
  if (await cdp.evaluate("!!document.querySelector('.vz-discard')")) await cdp.clickAt('.vz-discard-confirm');
  await cdp.poll("!document.querySelector('.vz-panel')");
  await cdp.evaluate(`(async()=>{const s=(await import('/store/instance.js')).appStore;
    return s.handles.invoke('variations.open',${JSON.stringify(opening.ids.length > 1 ? { ids: opening.ids, bulk: true } : { id: opening.ids[0] })})})()`);
  await cdp.poll(`document.querySelectorAll('.vz-catalogue-row').length>0`);
};

function assertSummaryTabFrame(frame) {
  assert(frame.focused, 'Native Tab reached the wrong control: ' + JSON.stringify(frame));
  assert(frame.box.width > 0 && frame.box.height > 0, JSON.stringify(frame));
  assert(frame.box.left >= frame.visible.left - 1 && frame.box.right <= frame.visible.right + 1 &&
    frame.box.top >= frame.visible.top - 1 && frame.box.bottom <= frame.visible.bottom + 1,
  'Native Tab did not reveal the complete control: ' + JSON.stringify(frame));
}

// Discover the real enabled controls in DOM order, then reach each only with
// native Tab. Disabled seed modes are absent from that sequence, not skipped
// after focus fails. Every intermediate control must be fully revealed.
async function tabFromSuffixToRun(cdp, { disabledReason } = {}) {
  const controls = await cdp.evaluate(`(()=>{
    const side=document.querySelector('.vz-right');
    const all=[...side.querySelectorAll('input,button,select,textarea,[tabindex]')];
    const suffix=all.findIndex(el=>el.matches('.vz-suffix')),run=all.findIndex(el=>el.matches('.vz-run'));
    if(suffix<0||run<=suffix)throw new Error('Missing Suffix-to-Run controls');
    if(!side.querySelectorAll('.vz-seed-mode button').length||side.querySelectorAll('.vz-input-scaling input').length!==2)
      throw new Error('Missing Seed or scaling controls');
    return all.slice(suffix+1,run+1).filter(el=>!el.matches(':disabled')&&el.tabIndex>=0&&el.getClientRects().length)
      .map(el=>({index:all.indexOf(el),label:el.getAttribute('aria-label')||el.textContent||el.type,run:el.matches('.vz-run')}));
  })()`);
  if (disabledReason) {
    const state = await cdp.evaluate(`(()=>{
      const run=document.querySelector('.vz-run'),reason=document.querySelector('.vz-messages');
      return {disabled:run.disabled,reason:reason?.textContent,visible:!!reason?.getClientRects().length};
    })()`);
    assert(state.disabled && state.visible, 'Disabled Run must explain itself visibly');
    assert.match(state.reason, disabledReason);
    assert(!controls.some(control => control.run), 'Disabled Run must not enter the Tab sequence');
  } else assert(controls.at(-1)?.run, 'Run must be enabled for the keyboard reveal proof');
  await cdp.evaluate('document.querySelector(".vz-suffix").focus()');
  const frames = [];
  for (const control of controls) {
    await cdp.keyTrusted('Tab', { vk: 9 });
    const frame = await cdp.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const expected=document.querySelector('.vz-right').querySelectorAll('input,button,select,textarea,[tabindex]')[${control.index}];
      const box=expected.getBoundingClientRect();
      const visible={left:0,top:0,right:innerWidth,bottom:innerHeight};
      for(let parent=expected.parentElement;parent;parent=parent.parentElement){
        const style=getComputedStyle(parent),r=parent.getBoundingClientRect();
        if(/auto|scroll|hidden|clip/.test(style.overflowX)){visible.left=Math.max(visible.left,r.left);visible.right=Math.min(visible.right,r.right)}
        if(/auto|scroll|hidden|clip/.test(style.overflowY)){visible.top=Math.max(visible.top,r.top);visible.bottom=Math.min(visible.bottom,r.bottom)}
      }
      resolve({label:${JSON.stringify(control.label)},focused:document.activeElement===expected,box:box.toJSON(),visible});
    })))`);
    assertSummaryTabFrame(frame);
    frames.push(frame);
  }
  console.log('SUMMARY_TAB_ORDER', JSON.stringify(frames));
  return frames;
}

exports.assertSummaryTabFrame = assertSummaryTabFrame;
exports.tabFromSuffixToRun = tabFromSuffixToRun;

// Record the replies the editor actually consumed, without issuing warm-up
// requests or changing their settlement order.
async function observeVariationReplies(cdp) {
  const replies = [], requests = new Map(), pending = new Set();
  const listener = event => {
    const { method, params } = JSON.parse(event.data);
    if (method === 'Network.responseReceived' &&
        /^\/api\/features\/variations\/(?:plan$|probe\/)/.test(new URL(params.response.url).pathname)) {
      const reply = { url: params.response.url, status: params.response.status };
      replies.push(reply); requests.set(params.requestId, reply);
    } else if (method === 'Network.loadingFinished' && requests.has(params.requestId)) {
      const reply = requests.get(params.requestId);
      const work = cdp.send('Network.getResponseBody', { requestId: params.requestId })
        .then(result => { reply.body = result.base64Encoded ? Buffer.from(result.body, 'base64').toString() : result.body; })
        .catch(error => { reply.bodyError = error.message; });
      pending.add(work);
      work.finally(() => pending.delete(work));
    } else if (method === 'Network.loadingFailed' && requests.has(params.requestId)) {
      requests.get(params.requestId).failure = params.errorText;
    }
  };
  cdp.ws.addEventListener('message', listener);
  await cdp.send('Network.enable');
  return {
    async snapshot() { await Promise.all([...pending]); return replies; },
    async report(error, log = console.error) {
      await require('./failure-report.cjs').reportFailure(error, [async () => {
      const observed = await this.snapshot();
      const visible = await cdp.evaluate("({reason:document.querySelector('.vz-messages')?.textContent,dialog:document.querySelector('.vz-panel')?.textContent})");
      const diagnostic = 'VARIATIONS_DIAGNOSTIC ' + JSON.stringify({ replies: observed, visible });
      error.message += '\n' + diagnostic;
      log(diagnostic);
      }], log);
    },
    close() { cdp.ws.removeEventListener('message', listener); },
  };
}

exports.observeVariationReplies = observeVariationReplies;

async function publishUnknownSourceInfo(fake, fetcher = fetch) {
  const { typedDeclarations } = await import('../helpers/run-receipts.mjs');
  const { stringifyExactJson } = await import('../../src/parameters.mjs');
  const response = await fetcher(fake + '/api/object_info');
  if (!response.ok) throw new Error(`object info: ${response.status}`);
  const objectInfo = { ...await response.json(), ...typedDeclarations() };
  delete objectInfo.TypedSource;
  const published = await fetcher(fake + '/__test/activity', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: stringifyExactJson({ objectInfo }),
  });
  if (!published.ok) throw new Error(`unknown object info: ${published.status}`);
}
exports.publishUnknownSourceInfo = publishUnknownSourceInfo;

async function decodedImagePixel(image, createCanvas = () => document.createElement('canvas')) {
  await image.decode();
  const canvas = createCanvas();
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, 1, 1);
  return [...context.getImageData(0, 0, 1, 1).data];
}
exports.decodedImagePixel = decodedImagePixel;

function retainedRunOnSnapshot(snapshot, running, source = 'fake') {
  const assert = require('node:assert/strict');
  const controls = snapshot.fields.filter(field => field[0] === 'Run on');
  assert.deepEqual(controls, running ? [] : [['Run on', source, null]], 'exact Run on select presence and value');
  assert.deepEqual(snapshot.fixed, running ? [`Run on ${source}`] : [], 'Run owns the fixed destination face');
  return {
    // Both representations keep the destination in the retained-state comparison.
    fields: [['Run on', source, null], ...snapshot.fields.filter(field => field[0] !== 'Run on')],
    files: snapshot.files,
  };
}
exports.retainedRunOnSnapshot = retainedRunOnSnapshot;

function clippedPreviewRect(rect, viewport, clippers) {
  let left = Math.max(0, rect.left), top = Math.max(0, rect.top);
  let right = Math.min(viewport.width, rect.right), bottom = Math.min(viewport.height, rect.bottom);
  for (const { box, x, y } of clippers) {
    if (x) { left = Math.max(left, box.left); right = Math.min(right, box.right); }
    if (y) { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
  }
  return { left, top, right, bottom, width: Math.max(0, right-left), height: Math.max(0, bottom-top) };
}
exports.clippedPreviewRect = clippedPreviewRect;

function previewPointer(rect) {
  if (rect.width <= 0 || rect.height <= 0) throw new Error('Preview trigger has no visible area');
  return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
}
exports.previewPointer = previewPointer;

function captureImagesReady(images) {
  const visible = images.filter(image => image.visible.width > 0 && image.visible.height > 0);
  return visible.length > 0 && visible.every(image => image.complete && image.naturalWidth > 0 && !image.pending);
}
exports.captureImagesReady = captureImagesReady;
