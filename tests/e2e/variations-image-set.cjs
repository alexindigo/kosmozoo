const assert = require('node:assert/strict');
const fs = require('node:fs');
const { workPath, engineFixturePath } = require('./paths.cjs');
const { pickInput, waitForSelectedPreviews, openImageAdd, openImageFolder, waitForInputPicker, waitForIdleInputWindow } = require('./image-picker-helpers.cjs');
const { freshRecipe } = require('./recipe-helpers.cjs');
const { addParameter, removeRecordedImage, settledCount } = require('./variation-add-helpers.cjs');
const { canonicalEntryUrl } = require('./entry-read-helpers.cjs');

module.exports = async ({ cdp, FAKE, KZ, check }) => {
  const invoke = require('./variation-add-helpers.cjs').variationInvoker(cdp,KZ);
  const image = fs.readFileSync(workPath('tests/fixtures/flux-lora.png'));
  const capture = async name => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(workPath('artifacts'), { recursive: true });
    fs.writeFileSync(workPath('artifacts', name + '.png'), Buffer.from(shot.data, 'base64'));
  };
  // The fake catalogue retains upload order; keep directional expectations deterministic.
  for (let index = 0; index < 553; index++) {
    const form = new FormData(); form.append('image', new Blob([image]), `picker-${String(index).padStart(4, '0')}.png`);
    assert((await fetch(FAKE + '/api/upload/image', { method: 'POST', body: form })).ok);
  }
  await fetch(FAKE + '/__test/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ captureEnqueue: true }) });
  try {
    await invoke('variations.open', { id: 'fake:flux-controlnet.png' });
    await cdp.poll("!!document.querySelector('[data-catalogue-id=\"43.image\"]')");
    await freshRecipe(cdp);
    assert.equal(await cdp.evaluate("!!document.querySelector('.vz-image-content')"), false);
    await addParameter(cdp,'43.image');
    await removeRecordedImage(cdp,'43.image');
    await openImageFolder(cdp);
    assert.equal(await cdp.evaluate("document.querySelector('.vz-image-empty').textContent"), 'Add images to vary this input.');
    assert(await cdp.evaluate("!!document.querySelector('.vz-input-trigger')&&!!document.querySelector('.vz-imgfilespick')&&!document.querySelector('[webkitdirectory]')"));
    assert.equal(await cdp.evaluate("!!document.querySelector('.vz-folder-chooser')"), false);
    assert.equal(await cdp.evaluate("!!document.querySelector('.vz-folder-add')"), false);
    assert.equal(await cdp.evaluate("document.querySelector('.vz-folder-path').disabled"), false);
    await capture('image-set-empty');
    assert.equal(await cdp.evaluate('!!document.querySelector("[data-param-key=\\"9.denoise\\"]")'),false);
    await openImageAdd(cdp);
    await cdp.clickAt('.vz-input-trigger');
    await waitForInputPicker(cdp);
    await cdp.poll("document.querySelectorAll('.vz-input-option').length>0");
    const firstWindow = await waitForIdleInputWindow(cdp);
    const requested = await cdp.evaluate("performance.getEntriesByType('resource').filter(r=>r.name.includes('picker-')&&r.name.includes('/bytes')).map(r=>r.name)");
    assert(new Set(requested.map(canonicalEntryUrl)).size <= firstWindow.mounted, 'initial byte demand stays within the visible plus declared lookahead window');
    await cdp.evaluate("document.querySelector('.vz-input-list').scrollTop=1e6");
    await cdp.poll("!!document.querySelector('[data-input-name=\"picker-0552.png\"]')");
    await waitForIdleInputWindow(cdp);
    await cdp.clickAt('.vz-input-search');
    await cdp.send('Input.insertText', { text: 'PICKER-05' });
    assert.equal(await cdp.evaluate("document.querySelector('.vz-input-search').value"), 'PICKER-05');
    await cdp.poll("!!document.querySelector('[data-input-name=\"picker-0500.png\"]')");
    const activeName = () => cdp.evaluate("document.getElementById(document.querySelector('.vz-input-search').getAttribute('aria-activedescendant')).dataset.inputName");
    for (const [key, vk, expected] of [['ArrowRight', 39, 'picker-0501.png'], ['ArrowDown', 40, 'picker-0504.png'], ['ArrowLeft', 37, 'picker-0503.png'], ['ArrowUp', 38, 'picker-0500.png']]) {
      await cdp.keyTrusted(key, { vk });
      assert.equal(await activeName(), expected);
      assert(await cdp.evaluate("document.activeElement.matches('.vz-input-option')&&document.activeElement.getAttribute('aria-label').split(', ')[0]===document.activeElement.title"));
    }
    for (let row = 0; row < 12; row++) await cdp.keyTrusted('ArrowDown', { vk: 40 });
    await cdp.poll("document.activeElement.dataset.inputName==='picker-0536.png'");
    assert.equal(await activeName(), 'picker-0536.png');
    await waitForIdleInputWindow(cdp, 'picker-0536.png');
    assert.equal(await cdp.evaluate("document.activeElement.dataset.inputName"), 'picker-0536.png');
    for (let row = 0; row < 12; row++) await cdp.keyTrusted('ArrowUp', { vk: 38 });
    await cdp.poll("document.activeElement.dataset.inputName==='picker-0500.png'");
    assert.equal(await activeName(), 'picker-0500.png');
    await cdp.keyTrusted('Enter', { vk: 13 });
    await cdp.poll("!!document.querySelector('.vz-input-option[aria-selected=true] .vz-input-selected svg path')");
    await cdp.poll("[...document.querySelectorAll('.vz-input-option img')].every(img=>img.complete&&img.naturalWidth>0)");
    await capture('image-set-search');
    await cdp.keyTrusted('Enter', { vk: 13 });
    await cdp.clickAt('.vz-input-search');
    await cdp.evaluate("(()=>{const input=document.querySelector('.vz-input-search');input.setSelectionRange(input.value.length,input.value.length)})()");
    await cdp.send('Input.insertText', { text: '5' });
    await cdp.poll("document.querySelectorAll('.vz-input-option').length===3");
    await cdp.evaluate("(()=>{window.__pickerSearch=document.querySelector('.vz-input-search');window.__pickerSearch.setSelectionRange(1,4);window.__pickerSearch.dispatchEvent(new Event('select'))})()");
    for (const cancel of ['button', 'escape']) {
      await cdp.evaluate(`(async()=>{window.__pickerLeave=${KZ}.handles.invoke('variations.close');return true})()`);
      await cdp.poll("!!document.querySelector('.vz-discard')");
      assert.equal(await cdp.evaluate("!!document.querySelector('.vz-input-popover:popover-open')"), false);
      assert(await cdp.evaluate("document.querySelector('.vz-input-search')===window.__pickerSearch&&window.__pickerSearch.value==='PICKER-055'"));
      if (cancel === 'button') await cdp.clickAt('.vz-keep'); else await cdp.keyTrusted('Escape', { vk: 27 });
      await cdp.poll("!document.querySelector('.vz-discard')&&!!document.querySelector('.vz-input-popover:popover-open')");
      // Opening a native popover precedes the placement frame. D2 deliberately
      // defers caret restoration while it is inert; observe its committed ready point.
      await waitForInputPicker(cdp);
      assert(await cdp.evaluate("document.querySelector('.vz-input-search')===window.__pickerSearch&&document.activeElement===window.__pickerSearch&&window.__pickerSearch.selectionStart===1&&window.__pickerSearch.selectionEnd===4"));
    }
    await cdp.evaluate("window.__pickerSearch.setSelectionRange(window.__pickerSearch.value.length,window.__pickerSearch.value.length)");
    const alignment = await cdp.evaluate(`(()=>{const button=document.querySelector('.vz-input-trigger').getBoundingClientRect(),popup=document.querySelector('.vz-input-popover').getBoundingClientRect(),tiles=[...document.querySelectorAll('.vz-input-option')].map(tile=>tile.getBoundingClientRect()),tile=tiles[0],minimum=parseFloat(getComputedStyle(document.querySelector('.vz-input-option')).getPropertyValue('--vz-input-tile-size')),img=document.querySelector('.vz-input-option img').getBoundingClientRect();return {anchor:Math.abs(button.left-popup.left),center:Math.abs((img.top+img.bottom-tile.top-tile.bottom)/2),grid:tiles.length===3&&tiles.every(rect=>Math.abs(rect.top-tile.top)<1)&&tiles[1].left>=tile.right&&tiles[2].left>=tiles[1].right,size:Number.isFinite(minimum)&&tiles.every(rect=>rect.width>=minimum-.5&&Math.abs(rect.width-rect.height)<.5&&Math.abs(rect.width-tile.width)<.5),visible:popup.left>=0&&popup.right<=innerWidth&&popup.top>=0&&popup.bottom<=innerHeight,bounds:{trigger:[button.left,button.top,button.right,button.bottom],popup:[popup.left,popup.top,popup.right,popup.bottom],viewport:[innerWidth,innerHeight]}}})()`);
    assert(alignment.anchor < 1 && alignment.center < 1 && alignment.grid && alignment.size && alignment.visible, JSON.stringify(alignment));
    await cdp.keyTrusted('Enter', { vk: 13 });
    await cdp.poll("document.querySelectorAll('.vz-image-tile').length===1");
    assert(await cdp.evaluate("!!document.querySelector('.vz-input-search')"));
    await cdp.keyTrusted('ArrowRight', { vk: 39 }); await cdp.keyTrusted('Enter', { vk: 13 });
    await cdp.poll("document.querySelectorAll('.vz-image-tile').length===2");
    assert.equal(await cdp.evaluate("document.getElementById(document.querySelector('.vz-input-search').getAttribute('aria-activedescendant')).dataset.inputName"), 'picker-0551.png');
    await cdp.keyTrusted('Enter', { vk: 13 });
    await cdp.poll("document.querySelectorAll('.vz-image-tile').length===1");
    await cdp.keyTrusted('Escape', { vk: 27 });
    await cdp.poll("!document.querySelector('.vz-input-search')&&!!document.querySelector('.vz-panel')");
    await pickInput(cdp, 'canny.png');
    await openImageAdd(cdp);
    await cdp.clickAt('.vz-input-trigger');
    await cdp.poll("!!document.querySelector('[data-input-name=\"canny.png\"] .vz-image-same')");
    assert(await cdp.evaluate("document.querySelector('[data-input-name=\"canny.png\"]').getAttribute('aria-selected')==='true'&&!!document.querySelector('[data-input-name=\"canny.png\"] .vz-input-selected svg path')"));
    await cdp.keyTrusted('Escape', { vk: 27 });
    // Picker references contain flux-lora bytes. This File must really differ:
    // filenames alone cannot make same-byte candidates distinct generation work.
    await cdp.evaluate(`(async()=>{const current=await(await fetch('/api/collections/fake/entries/canny.png/bytes?kind=input')).arrayBuffer();const other=await(await fetch('/api/collections/fake/entries/flux-controlnet.png/bytes')).arrayBuffer();window.__pickerAlternate=new File([other],'picked-upload.png',{type:'image/png'});const input=document.querySelector('.vz-imgfilespick'),data=new DataTransfer();data.items.add(new File([current],'same-current.png',{type:'image/png'}));data.items.add(window.__pickerAlternate);input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await cdp.poll("document.querySelectorAll('.vz-image-tile').length===4&&!document.querySelector('.vz-image-check')");
    assert.equal(await cdp.evaluate("document.querySelectorAll('.vz-image-tile .vz-image-same').length"), 2);
    assert.equal(await settledCount(cdp), '2');
    await cdp.clickAt('.vz-image-tile[data-image-name="picked-upload.png"] .chrome-icon');
    await settledCount(cdp, '1', { and: "document.querySelectorAll('.vz-image-tile').length===3" });
    await cdp.evaluate("(()=>{const input=document.querySelector('.vz-imgfilespick'),data=new DataTransfer();data.items.add(window.__pickerAlternate);input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await cdp.poll("document.querySelectorAll('.vz-image-tile').length===4&&!document.querySelector('.vz-image-check')");
    await capture('image-set-inputs-and-files');
    const before = (await (await fetch(FAKE + '/__test/enqueues')).json()).length;
    const result = await invoke('variations.run'); await require('./run-result.cjs').assertRunSubmitted(cdp, result); assert.equal(result.submitted, 2); assert.equal(result.adopted, true);
    const jobs = (await (await fetch(FAKE + '/__test/enqueues')).json()).slice(before);
    assert.deepEqual([...new Set(jobs.map(job => job.prompt['43'].inputs.image))], ['picker-0550.png', 'picked-upload.png']);
    await cdp.poll("!document.querySelector('.vz-panel')", 6000);
    check('image set: 553 inputs stay row-virtual/lazy; grid geometry, filename tooltips, four-way keyboard multi-selection, anchored search, repeated Files, removal, exact count and acknowledged auto-close', true);

    // A second run exercises the actual engine filesystem, not a mocked list.
    const folder = engineFixturePath('image-set');
    fs.mkdirSync(folder + '/nested', { recursive: true });
    fs.writeFileSync(folder + '/nested/turn-folder.png', fs.readFileSync(workPath('tests/fixtures/flux-ipadapter.png')));
    fs.writeFileSync(folder + '/ignore.mp4', 'not an image');
    fs.writeFileSync(folder + '/same-current.png', Buffer.from(await cdp.evaluate("(async()=>Array.from(new Uint8Array(await(await fetch('/api/collections/fake/entries/canny.png/bytes?kind=input')).arrayBuffer())))()")));
    await invoke('variations.open', { id: 'fake:flux-controlnet.png' });
    await cdp.poll("!!document.querySelector('[data-catalogue-id=\"43.image\"]')");
    await freshRecipe(cdp);await addParameter(cdp,'43.image');
    await removeRecordedImage(cdp,'43.image');
    await pickInput(cdp, 'picker-0550.png');
    await cdp.evaluate(`(async()=>{const bytes=await(await fetch('/api/collections/fake/entries/flux-controlnet.png/bytes')).arrayBuffer();const input=document.querySelector('.vz-imgfilespick'),data=new DataTransfer();data.items.add(new File([bytes],'turn-browser.png',{type:'image/png'}));input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    const addFolder = async value => {
      await openImageFolder(cdp);
      await cdp.evaluate(`(()=>{const input=document.querySelector('.vz-folder-path');input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
      await cdp.clickAt('.vz-folder-add');
      await cdp.poll("document.querySelector('.vz-folder-add')?.textContent==='Add folder'");
    };
    await addFolder(folder);
    await cdp.poll("document.querySelectorAll('.vz-image-tile').length===4&&!document.querySelector('.vz-image-check')");
    assert.equal(await cdp.evaluate("document.querySelectorAll('.vz-image-same').length"), 1);
    assert.equal(await settledCount(cdp), '3');
    await addFolder(folder); // same paths do not duplicate the set
    assert.equal(await cdp.evaluate("document.querySelectorAll('.vz-image-tile').length"), 4);
    await addFolder('relative');
    await cdp.poll("document.querySelector('.vz-folder [role=status]')?.textContent.includes('absolute')");
    assert.equal(await cdp.evaluate("document.querySelectorAll('.vz-image-tile').length"), 4);
    // Row 184: an unreadable folder names itself and the all-or-nothing outcome.
    await addFolder(folder + '/missing');
    await cdp.poll(`document.querySelector('.vz-folder [role=status]')?.textContent===${JSON.stringify(`Could not import "${folder}/missing": cannot read "${folder}/missing" (not found). Nothing from this import was added. Check the engine-host path and permissions, or choose another folder.`)}`);
    assert.equal(await cdp.evaluate("document.querySelectorAll('.vz-image-tile').length"), 4);
    await addFolder(folder);
    await cdp.clickAt('.vz-image-tile[data-image-name="turn-folder.png"] .chrome-icon');
    await settledCount(cdp, '2');
    await addFolder(folder);
    await settledCount(cdp, '3', { and: "!document.querySelector('.vz-image-check')" });
    await waitForSelectedPreviews(cdp);
    await openImageFolder(cdp);
    const folderGeometry = await cdp.evaluate(`(()=>{const input=document.querySelector('.vz-folder-path').getBoundingClientRect(),add=document.querySelector('.vz-folder-add').getBoundingClientRect(),footer=document.querySelector('.vz-image-add').getBoundingClientRect(),grid=document.querySelector('.vz-image-grid').getBoundingClientRect();return {center:Math.abs((input.top+input.bottom-add.top-add.bottom)/2),chooserAbsent:!document.querySelector('.vz-folder-chooser'),order:input.right<=add.left&&footer.bottom<=grid.top,contained:input.left>=footer.left&&add.right<=footer.right}})()`);
    assert(folderGeometry.center < 1 && folderGeometry.chooserAbsent && folderGeometry.order && folderGeometry.contained, JSON.stringify(folderGeometry));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await cdp.evaluate("document.querySelector('.vz-sliders').scrollTop=0");
      await capture('image-set-inputs-files-folder');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 500, height: 820, deviceScaleFactor: 1, mobile: false });
      // The approved two-column layout keeps a bounded left scroller at this
      // width too. Reveal the field as a user would before probing its hit box.
      await cdp.evaluate("document.querySelector('.vz-image-add').scrollIntoView({block:'center',inline:'nearest'})");
      const narrow = await cdp.evaluate(`(()=>{const element=document.querySelector('.vz-folder-path'),input=element.getBoundingClientRect(),add=document.querySelector('.vz-folder-add').getBoundingClientRect(),footer=document.querySelector('.vz-image-add').getBoundingClientRect(),list=document.querySelector('.vz-sliders').getBoundingClientRect(),right=document.querySelector('.vz-right').getBoundingClientRect();return{center:Math.abs((input.top+input.bottom-add.top-add.bottom)/2),contained:input.left>=footer.left&&add.right<=footer.right&&footer.right<=innerWidth,visible:input.top>=0&&add.bottom<=innerHeight,hit:document.elementFromPoint(input.left+input.width/2,input.top+input.height/2)===element,ordered:right.left>=list.right&&Math.abs(right.top-list.top)<1&&Math.abs(right.bottom-list.bottom)<1}})()`);
      assert(narrow.center < 1 && narrow.contained && narrow.visible && narrow.hit && narrow.ordered, JSON.stringify(narrow));
    } finally { await cdp.send('Emulation.clearDeviceMetricsOverride'); }
    const beforeFolder = (await (await fetch(FAKE + '/__test/enqueues')).json()).length;
    const folderRun = await invoke('variations.run'); assert.equal(folderRun.submitted, 3); assert.equal(folderRun.adopted, true);
    const folderJobs = (await (await fetch(FAKE + '/__test/enqueues')).json()).slice(beforeFolder);
    assert.deepEqual([...new Set(folderJobs.map(job => job.prompt['43'].inputs.image))], ['picker-0550.png', 'turn-browser.png', 'turn-folder.png']);
    await cdp.poll("!document.querySelector('.vz-panel')", 6000);
    check('image set: recursive engine folder mixes with inputs and Files across turns; path dedupe, same-current bytes, errors, removal, real thumbnails, geometry, exact submissions and acknowledged auto-close', true);
  } finally {
    if (await cdp.evaluate("!!document.querySelector('.vz-panel')")) {
      await cdp.evaluate(`(async()=>{${KZ}.handles.invoke('variations.close');return true})()`);
      if (await cdp.evaluate("!!document.querySelector('.vz-discard')")) await cdp.clickAt('.vz-discard-confirm');
    }
    await fetch(FAKE + '/__test/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ captureEnqueue: false }) });
  }
};
