// Explicit test setup: add only the parameters used by the scenario.
async function addParameter(cdp, id) {
  const catalogue = `[data-catalogue-id="${id}"]`;
  await cdp.poll(`!!document.querySelector(${JSON.stringify(catalogue)})`);
  if (!await cdp.evaluate(`document.querySelector(${JSON.stringify(catalogue)}).classList.contains('vz-catalogue-hidden')`)) {
    await cdp.evaluate(`document.querySelector('.vz-field-filter').value`);
    await cdp.clickAt(`${catalogue} .vz-catalogue-add`);
  }
  await cdp.poll(`document.querySelector(${JSON.stringify(catalogue)}).classList.contains('vz-catalogue-hidden')`);
}
async function toggleParameter(cdp, id) {
  const selector = `[data-param-key="${id}"] .vz-parameter-remove, [data-image-id="${id}"] .vz-parameter-remove, [data-enum-id="${id}"] .vz-parameter-remove, [data-text-id="${id}"] .vz-parameter-remove, [data-candidate-id="${id}"] .vz-parameter-remove`;
  if (await cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`)) await cdp.clickAt(selector);
  else await addParameter(cdp, id);
}
// Explicit opt-in for acquisition/empty-set scenarios. Exercise the ordinary
// removable reference through the same native button a user presses.
async function removeRecordedImage(cdp, id) {
  const row = `[data-image-id="${id}"]`, tile = `${row} [data-image-kind="reference"]`;
  await cdp.poll(`!!document.querySelector(${JSON.stringify(tile)})`);
  await cdp.clickAt(`${tile} .vz-image-remove button`);
  await cdp.poll(`!document.querySelector(${JSON.stringify(tile)})`);
}
// Join VariationsModal's FIFO background publication lane after the edit has
// reached the editor (async File/drop callers must first observe their tile).
// notify reconciles the plan and publishes busy in that same task. The timer
// fallback matches the app. Navigation/closing errors must propagate, not retry
// an observation in another document.
function joinEditorPublication(cdp) {
  return cdp.evaluate(`(async()=>{
    if(globalThis.scheduler?.postTask)await scheduler.postTask(()=>{}, {priority:"background"});
    else await new Promise(resolve=>setTimeout(resolve,0));
  })()`);
}
// The Variations count is planned by the engine after a debounce. Its aria-busy
// is the product's settledness signal: read or compare it only once settled.
// `expected` is exact text, or { test } over `count`/`el`; `and` adds page state.
async function settledCount(cdp, expected, { and = 'true', timeout = 20000 } = {}) {
  await joinEditorPublication(cdp);
  const test = expected === undefined ? 'true' : typeof expected === 'object' ? expected.test : `count===${JSON.stringify(String(expected))}`;
  const probe = `(()=>{const el=document.querySelector('.vz-count');if(!el||el.getAttribute('aria-busy')!=='false')return null;const count=el.textContent;return (${test})&&(${and})?{count}:null})()`;
  try { return (await cdp.poll(probe, timeout)).count; }
  catch (error) {
    let observed;
    try { observed = await cdp.evaluate(`(()=>{const el=document.querySelector('.vz-count');return el&&{count:el.textContent,busy:el.getAttribute('aria-busy')}})()`); }
    catch (observationError) { observed = { error: observationError.message }; }
    error.message += ' settledCount ' + JSON.stringify({ expected, and, observed });
    throw error;
  }
}
// Scenario command port: an intended Run waits for the same public admission
// settlement as the native button. Invalid raw values still reach Run unchanged.
const variationInvoker = (cdp, store) => async (id, args = {}) => {
  if (id === 'variations.run') await settledCount(cdp);
  return cdp.evaluate(`(async()=>${store}.handles.invoke(${JSON.stringify(id)},${JSON.stringify(args)}))()`);
};
async function acceptedRun(cdp, count) {
  const heading = `Run accepted: ${count} of ${count} jobs sent`;
  const effects = `${count} confirmed, 0 partial, 0 unknown, 0 unsent; ${count} sent.`;
  await cdp.poll(`document.querySelector('.vz-queued')?.textContent===${JSON.stringify(heading)}`);
  await cdp.poll(`[...document.querySelectorAll('.vz-queued')].filter(row=>row.textContent===${JSON.stringify(effects)}).length===1`);
}
// Observe the File passed to the browser's upload boundary, not its deliberately
// cleared native input. The original append still receives exactly the same args.
async function installFileIdentityProbe(cdp) {
  await cdp.evaluate(`(()=>{
    const original=FormData.prototype.append, files=[];
    window.__fileIdentityProbe={original,files};
    FormData.prototype.append=function(...args){
      if(args[0]==='image'&&args[1] instanceof File)files.push(args[1]);
      return original.apply(this,args);
    };
  })()`);
  return {
    consumed: expected => cdp.evaluate(`(()=>{
      const expected=${expected}, actual=window.__fileIdentityProbe.files.filter(file=>expected.some(original=>original.name===file.name));
      return expected.length>0&&actual.length===expected.length&&expected.every(file=>actual.includes(file));
    })()`),
    restore: () => cdp.evaluate(`(()=>{
      FormData.prototype.append=window.__fileIdentityProbe.original;
      delete window.__fileIdentityProbe;
    })()`),
  };
}
async function releaseImageDrag(cdp, point) {
  // Edge scrolling can change the preview until pointerup. Capture the order
  // at that boundary, then join its recipe publication before focusing again.
  await cdp.evaluate("window.__imageDropOrder=null;document.addEventListener('pointerup',()=>{window.__imageDropOrder=[...document.querySelectorAll('.vz-image-tile')].map(el=>el.dataset.imageName)},{capture:true,once:true})");
  await cdp.mouse('mouseReleased', point.x, point.y, { buttons: 0 });
  await cdp.poll("window.__imageDropOrder&&JSON.stringify([...document.querySelectorAll('.vz-image-tile')].map(el=>el.dataset.imageName))===JSON.stringify(window.__imageDropOrder)");
  await cdp.evaluate("delete window.__imageDropOrder");
}
module.exports = { addParameter, toggleParameter, removeRecordedImage, joinEditorPublication, settledCount, variationInvoker, acceptedRun, installFileIdentityProbe, releaseImageDrag };
