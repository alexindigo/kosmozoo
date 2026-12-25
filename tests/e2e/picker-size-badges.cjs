// Real picker and image set tiles: size badge shape/color from decoded pixels,
// corner geometry, on-demand byte counts in the tooltip and label, local Files,
// and picker suffix admission, including native WebP and AVIF payloads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter } = require('./variation-add-helpers.cjs');
const { openImageAdd, waitForInputPicker } = require('./image-picker-helpers.cjs');
const { canonicalEntryUrl: canonical, recordEntryRead, assertExactEntryReads, assertExplicitFileInspections, waitForEntryReads } = require('./entry-read-helpers.cjs');
const { clippedPreviewRect, captureImagesReady } = require('./recipe-helpers.cjs');
const ENGINE = process.env.E2E_ENGINE, FAKE = process.env.E2E_FAKE, E = process.env.E2E_EVIDENCE;
const KZ = `(await import('/store/instance.js')).appStore`;
const target = 'sizes-target.png';
// [name, width, height, shape, oversized]
const inputs = [
  ['small.png', 768, 768, 'small', false], ['edge-small.jpg', 1023, 1023, 'small', false],
  ['square.png', 1024, 1536, 'square', false], ['square-exact.gif', 1024, 1024, 'square', false],
  ['large.png', 1536, 1280, 'large', false], ['large-edge.png', 1025, 2048, 'large', false],
  ['mixed.png', 832, 1216, 'mixed', false], ['mixed-edge.jpeg', 1023, 1025, 'mixed', false],
  ['over-large.png', 2560, 1440, 'large', true], ['over-mixed.png', 900, 2100, 'mixed', true],
  ['over-square.png', 1024, 2049, 'square', true],
  ['c1000.png', 1000, 1000, 'small', false],
  ['offered.webp', 640, 480, 'small', false], ['offered.avif', 640, 480, 'small', false],
];
const probeRow = 'large.png'; // neither preselected nor used by the Space peek
const skipped = ['skipped.bmp'];
const encodedFixtures = { 'offered.webp': 'media/picker.webp', 'offered.avif': 'media/picker.avif' };
const formatOutputs = [['generated.webp', 640, 480, 'small', false], ['generated.avif', 640, 480, 'small', false]];
const generated = ['sizes-generated.png', 1280, 1408, 'large', false];
const shapeSizes = { small: [7, 10], square: [11, 11], large: [15, 11], mixed: [11, 11] };
const option = name => `.vz-input-option[data-input-name=${JSON.stringify(name)}]`;
const tileSel = name => `.vz-image-tile[data-image-name=${JSON.stringify(name)}]`;
const title = selector => `document.querySelector(${JSON.stringify(selector + ' .vz-size-badge')})?.getAttribute('title')`;
const fmtBytes = n => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const control = body => fetch(FAKE + '/__test/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
(async () => {
  assert(ENGINE && FAKE && E);
  const page = await CDP.launch(9419, { windowSize: '1600,1000' });
  const errors = await collectPageErrors(page), network = new Map(), probePhases = [];
  const ownReads = [];
  let entryPhase = 'setup';
  let failPreview = null, faultError;
  page.ws.addEventListener('message', event => {
    const { method, params: p } = JSON.parse(event.data);
    recordEntryRead(network, method, p, entryPhase);
    if (method === 'Fetch.requestPaused') {
      const fail = p.resourceType === 'Image' && p.request.method === 'GET' && canonical(p.request.url) === failPreview;
      if (fail) failPreview = null;
      page.send(fail ? 'Fetch.failRequest' : 'Fetch.continueRequest', {
        requestId: p.requestId, ...(fail ? { errorReason: 'Failed' } : {}),
      }).catch(error => { faultError = error; });
    }
  });
  await page.send('Network.enable');
  await page.send('Network.setCacheDisabled', { cacheDisabled: true });
  const evaluate = text => page.evaluate(`(async()=>(${text}))()`);
  const frames = () => evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const dispatchKey = (type, key, code, vk, modifiers = 0) => page.send('Input.dispatchKeyEvent', {
    type, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers,
  });
  const expectEntryRead = async (phase, caller, selector, bytes) => {
    const url = canonical(await evaluate(`document.querySelector(${JSON.stringify(selector)}).src`));
    ownReads.push({ phase, caller, url, bytes });
    entryPhase = phase;
  };
  const list = `document.querySelector('.vz-input-list')`;
  const scrollList = async offset => {
    await evaluate(`(${list}.scrollTop=${offset})`);
    await frames();
  };
  const reveal = async name => {
    const selector = JSON.stringify(option(name));
    if (!await evaluate(`!!document.querySelector(${selector})`)) {
      await scrollList(0);
      while (!await evaluate(`!!document.querySelector(${selector})`)) {
        const top = await evaluate(`${list}.scrollTop`);
        await scrollList(`${list}.scrollTop+${list}.clientHeight`);
        assert(await evaluate(`${list}.scrollTop`) > top, `${name}: found in the virtual listing`);
      }
    }
    await evaluate(`document.querySelector(${selector}).scrollIntoView({block:'center'})`);
    await frames();
    await page.poll(`(()=>{const r=document.querySelector(${selector})?.getBoundingClientRect(),v=${list}.getBoundingClientRect();
      return r&&r.top>=v.top&&r.bottom<=v.bottom})()`);
  };
  const pointer = (x, y) => page.mouse('mouseMoved', x, y, { buttons: 0 });
  const resize = async (width, height) => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await page.poll(`innerWidth===${width}&&innerHeight===${height}`, 10000);
    await frames();
  };
  const screenshot = async (clip) => Buffer.from((await page.send('Page.captureScreenshot', {
    format: 'png', ...(clip ? { clip } : {}),
  })).data, 'base64');
  const readPixel = (png, x, y) => evaluate(`(async()=>{const image=new Image();image.src='data:image/png;base64,${png.toString('base64')}';await image.decode();
    const ctx=new OffscreenCanvas(1,1).getContext('2d');ctx.drawImage(image,${-Math.floor(x)},${-Math.floor(y)});return [...ctx.getImageData(0,0,1,1).data]})()`);
  const assertPaint = async (name, { color, center }, png) => {
    const pixel = await readPixel(png, center.x, center.y);
    assert.deepEqual(pixel, [...color.match(/\d+/g).map(Number), 255], `${name}: painted badge center`);
  };
  const verifyPaint = async (name, tile) => {
    await frames();
    await assertPaint(name, tile, await screenshot());
  };
  const disjoint = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
  const verifyIconPaint = async (selector, shown) => {
    const svg = `document.querySelector(${JSON.stringify(selector)})`;
    assert(await evaluate(`!!${svg}?.querySelector('path,circle,line,polyline,rect')`), `${selector}: SVG artwork exists`);
    // The icon's antialiased stroke need not contain fully opaque foreground
    // pixels. Compare with only the SVG hidden, leaving its backing untouched.
    let hidden;
    const visibility = await evaluate(`(()=>{const el=${svg},old=el.style.visibility;el.style.visibility='hidden';return old})()`);
    try {
      await frames();
      hidden = await screenshot();
    } finally {
      await evaluate(`${svg}.style.visibility=${JSON.stringify(visibility)}`);
      await frames();
    }
    const changed = await evaluate(`(async()=>{const r=${svg}.getBoundingClientRect();
      const x=Math.floor(r.x),y=Math.floor(r.y),w=Math.ceil(r.right)-x,h=Math.ceil(r.bottom)-y;
      const crop=async data=>{const image=new Image();image.src='data:image/png;base64,'+data;await image.decode();
        const ctx=new OffscreenCanvas(w,h).getContext('2d');ctx.drawImage(image,-x,-y);return ctx.getImageData(0,0,w,h).data};
      const [before,after]=await Promise.all([crop('${shown.toString('base64')}'),crop('${hidden.toString('base64')}')]);
      return before.some((value,index)=>Math.abs(value-after[index])>8);})()`);
    assert(changed, `${selector}: the SVG contributes painted pixels`);
  };
  const capture = async (surface, width, height) => {
    await resize(width, height);
    await page.mouse('mouseMoved', 1, 1, { buttons: 0 });
    if (surface === 'picker') {
      await evaluate(`document.querySelector('.vz-input-list').scrollTop=0`);
      await page.poll(`!!document.querySelector(${JSON.stringify(option(inputs[0][0]))})`, 15000);
    }
    // Every set member is revealed and decoded individually below. A viewport
    // capture cannot demand native pixels from a fully clipped lazy member.
    await page.poll(`document.fonts.status==='loaded'&&(${captureImagesReady})([...document.querySelectorAll('.vz-input-option img,.vz-image-tile img')].map(img=>{
      const clippers=[];for(let p=img.parentElement;p;p=p.parentElement){const s=getComputedStyle(p);
        clippers.push({box:p.getBoundingClientRect(),x:/auto|scroll|hidden|clip/.test(s.overflowX),y:/auto|scroll|hidden|clip/.test(s.overflowY)})}
      return {visible:(${clippedPreviewRect})(img.getBoundingClientRect(),{width:innerWidth,height:innerHeight},clippers),
        complete:img.complete,naturalWidth:img.naturalWidth,pending:!!img.closest('.vz-thumbnail')?.querySelector('.vz-thumbnail-pending')}}))`, 15000);
    await frames();
    const png = await screenshot();
    fs.writeFileSync(`${E}/${surface}-size-badges-${width}x${height}.png`, png);
    const first = surface === 'picker' ? '.vz-input-row .vz-input-tile:first-child .vz-input-option' : tileSel('small.png');
    const sample = await evaluate(`(()=>{const shape=document.querySelector(${JSON.stringify(first + ' .vz-size-badge i')});
      const box=shape.getBoundingClientRect(),tile=shape.closest(${JSON.stringify(first)}).closest('.vz-input-tile,.vz-image-tile');
      return {color:getComputedStyle(shape).backgroundColor,center:{x:box.x+box.width/2,y:box.y+box.height/2},firstColumn:tile.parentElement.firstElementChild===tile};})()`);
    assert(sample.firstColumn, `${first} must exercise the first column`);
    await assertPaint(`${first} at ${width}x${height}`, sample, png);
  };
  const invoke = (command, args = {}) => evaluate(`${KZ}.handles.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  const verifyBadgePeek = async (selector, width, height) => {
    const root = `document.querySelector(${JSON.stringify(selector)})`;
    const badge = `${root}?.querySelector('.vz-size-badge')`;
    await page.poll(`!!${badge}`);
    const center = target => evaluate(`(()=>{const r=(${target}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const picture = `${root}.querySelector('img')`;
    const move = async (target, expected) => {
      const { x, y } = await center(target);
      assert(await evaluate(`(${target}).contains(document.elementFromPoint(${x},${y}))`), `${selector}: ${expected} receives the hit`);
      await evaluate(`(window.lastPeekPointer=null, document.addEventListener('pointermove', event => {
        window.lastPeekPointer=event.isTrusted&&(${target}).contains(event.target);
      }, {once:true,capture:true}), true)`);
      await page.mouse('mouseMoved', x, y, { buttons: 0 });
      assert(await evaluate(`window.lastPeekPointer===true`), `${selector}: trusted pointer moved onto ${expected}`);
    };
    await move(picture, 'picture');
    await move(`${badge}.querySelector('i')`, 'badge');
    const space = type => page.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32,
      nativeVirtualKeyCode: 32, ...(type === 'keyDown' ? { text: ' ', unmodifiedText: ' ' } : {}) });
    try {
      await space('keyDown');
      assert(await evaluate(`!!document.querySelector('.vz-peek:popover-open')`), `${selector}: Space over the badge opens the peek`);
      await page.poll(`(()=>{const i=document.querySelector('.vz-peek:popover-open .vz-peek-image.is-shown');
        return i?.complete&&i.naturalWidth===${width}&&i.naturalHeight===${height}})()`);
    } finally { await space('keyUp'); }
    await page.poll(`!document.querySelector('.vz-peek:popover-open,.vz-peek .vz-peek-image')`);
    console.log(`PASS trusted picture -> badge -> Space down/up: ${selector}`);
  };
  const inspect = name => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(option(name))});if(!el)return null;
    const r=el.getBoundingClientRect(),badge=el.querySelector('.vz-size-badge'),img=el.querySelector('img');
    const out={label:el.getAttribute('aria-label'),natural:img&&img.complete?[img.naturalWidth,img.naturalHeight]:null};
    if(!badge)return out;const shape=badge.querySelector('i'),b=shape.getBoundingClientRect(),s=getComputedStyle(shape);
    const dots=[...el.querySelectorAll('.vz-input-judgment,.vz-input-selected')].map(d=>d.getBoundingClientRect().toJSON()),h=badge.getBoundingClientRect();
    return {...out,shape:badge.dataset.size,oversized:badge.classList.contains('is-oversized'),title:badge.getAttribute('title'),
      color:s.backgroundColor,radius:s.borderTopLeftRadius,width:b.width,height:b.height,left:b.left-r.left,bottom:r.bottom-b.bottom,
      hit:badge.getBoundingClientRect().toJSON(),center:{x:b.left+b.width/2,y:b.top+b.height/2},
       hittable:badge.contains(document.elementFromPoint(h.left+h.width/2,h.top+h.height/2)),dots}})()`);
  const verifyDemand = async ([name, width, height], bytes) => {
    const selector = option(name), query = `document.querySelector(${JSON.stringify(selector)})`, label = title(selector);
    const bare = `${width}×${height}px`, counted = `${bare} · ${fmtBytes(bytes)}`;
    await pointer(1, 1);
    await reveal(name);
    await page.poll(`${label}===${JSON.stringify(bare)}`);
    const initialSrc = await evaluate(`${query}.querySelector('img').src`), address = canonical(initialSrc);
    const traffic = () => [...network.values()].filter(request => canonical(request.url) === address);
    const count = () => traffic().filter(request => request.type !== 'Image');
    const observe = async (phase, heads) => {
      await frames(); // finish input, DOM reactions and ordered CDP dispatch
      assert.ifError(faultError);
      const requests = count();
      assert.deepEqual(requests.map(({ url, method, type }) => [url, method, type]),
        Array.from({ length: heads }, () => [address, 'HEAD', 'Fetch']), `${phase}: exact count requests, no GET`);
      probePhases.push({ phase, ids: requests.map(request => request.id) });
    };
    const move = async inside => {
      const event = inside ? 'pointerenter' : 'pointerleave';
      const { x, y } = await evaluate(`(()=>{const badge=${query}.querySelector('.vz-size-badge'),h=badge.getBoundingClientRect();
        window.probeCrossing=false;badge.addEventListener('${event}',event=>{window.probeCrossing=event.isTrusted},{once:true});
        return {x:h.x+h.width/2,y:h.y+h.height/2}})()`);
      await (inside ? pointer(x, y) : pointer(1, 1));
      assert(await evaluate(`window.probeCrossing&&!!${query}.querySelector('.vz-size-badge:hover')===${inside}`), `trusted ${event} on ${name}'s badge`);
    };
    const retire = async () => {
      await evaluate(`(window.retiringProbe=${query},true)`);
      await scrollList(`${list}.scrollHeight`);
      await page.poll(`!window.retiringProbe.isConnected&&!${query}`);
    };
    const assertHead = async index => {
      const { status, length, settled, error } = count()[index];
      assert.deepEqual([status, length, settled, error, await evaluate(label)],
        [200, bytes, 'finished', undefined, counted], `HEAD ${index + 1}: exact response, loadingFinished, and settled count`);
    };
    await observe('decoded before demand', 0);
    assert(traffic().some(request => request.url === initialSrc && request.type === 'Image' && request.method === 'GET' && request.settled === 'finished'), 'native thumbnail load is separate from badge demand');
    await move(true);
    await page.poll(`${label}===${JSON.stringify(counted)}`);
    await observe('first badge entry', 1);
    await assertHead(0);
    await move(false);
    await move(true);
    await observe('trusted leave and re-entry', 1);
    await move(false);
    await retire();
    await reveal(name);
    await page.poll(`${label}===${JSON.stringify(counted)}&&${query}!==window.retiringProbe`);
    await move(true);
    await observe('decoded virtual remount and entry', 1);
    await move(false);
    await retire();
    // Fail only the native preview of the next mount. The cached bytes stay
    // known until the connected, production Retry button starts a new attempt.
    failPreview = address;
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/entries/*/bytes*', resourceType: 'Image' }] });
    try {
      const button = `.vz-input-tile:has(${selector}) .vz-thumbnail-failure:not([hidden]) .vz-thumbnail-retry`;
      await reveal(name);
      await page.poll(`!!document.querySelector(${JSON.stringify(button)})&&!${label}`);
      await observe('failed native preview without a count request', 1);
      assert(failPreview === null && traffic().some(request => request.type === 'Image' && request.settled === 'failed'), 'injected fault reached the native image');
      await page.clickAt(button);
      await pointer(1, 1);
      await page.poll(`${label}===${JSON.stringify(bare)}&&new URL(${query}.querySelector('img').src).searchParams.has('_r')`);
      await observe('Retry decoded, count invalidated but not yet requested', 1);
      assert(traffic().some(request => request.type === 'Image' && new URL(request.url).searchParams.has('_r') && request.settled === 'finished'), 'Retry loaded a fresh native attempt');
      await move(true);
      await page.poll(`${label}===${JSON.stringify(counted)}`);
      await observe('first entry after Retry', 2);
      await assertHead(1);
      assert.notEqual(count()[0].id, count()[1].id);
      await move(false);
    } finally { await page.send('Fetch.disable'); }
    console.log(`PASS ${name}: count requests 0 -> 1 -> 1 -> 1 -> 1 -> 1 -> 2, no count GET`);
  };
  let tokens;
  const verify = async ([name, width, height, shape, oversized], bytes) => {
    await reveal(name);
    await page.poll(`!!${title(option(name))}`, 15000);
    const tile = await inspect(name);
    assert(tile?.shape, `${name}: badge appears once the picture decodes`);
    assert.deepEqual(tile.natural, [width, height], `${name}: fixture pixels`);
    assert.equal(tile.shape, shape, `${name}: shape`); assert.equal(tile.oversized, oversized, `${name}: red`);
    assert.equal(tile.color, oversized ? tokens.red : shape === 'square' ? tokens.green : tokens.blue, `${name}: color`);
    assert.deepEqual([tile.width, tile.height], shapeSizes[shape], `${name}: size`);
    assert.equal(tile.radius, shape === 'mixed' ? '50%' : '1.5px');
    assert.equal(tile.left, 6, `${name}: left inset`); assert.equal(tile.bottom, 6, `${name}: bottom inset`);
    for (const dot of tile.dots) assert(disjoint(dot, tile.hit), `${name}: badge clear of markers`);
    assert(tile.hittable, `${name}: badge center receives pointer hit`);
    await verifyPaint(name, tile);
    // Hovering the badge asks the engine once for the byte count it served.
    await page.mouse('mouseMoved', tile.center.x, tile.center.y, { buttons: 0 });
    const text = `${width}×${height}px · ${fmtBytes(bytes)}`;
    await page.poll(`document.querySelector(${JSON.stringify(option(name) + ' .vz-size-badge')})?.getAttribute('title')===${JSON.stringify(text)}`, 10000);
    assert((await inspect(name)).label.endsWith(', ' + text), `${name}: accessible label`);
    return { name, ...tile, text, paint: true };
  };
  try {
    const graph = { '11': { class_type: 'LoadImage', inputs: { image: inputs[0][0] } }, '14': { class_type: 'SaveImage', inputs: { images: ['11', 0], filename_prefix: 'sizes' } } };
    const fillers = Array.from({ length: 80 }, (_, i) => [`zz-size-scroll-${String(i).padStart(2, '0')}.png`, 16, 16]);
    const publishInputs = [...inputs, ...skipped.map(name => [name, 640, 480]), ...fillers].map(([name, width, height], i) => encodedFixtures[name]
      ? { name, fixture: encodedFixtures[name] } : { name, fixture: 'flux-basic.png', width, height, color: [40 + i % 12 * 17, 90, 160, 255] });
    assert((await control({ reset: true, publishInputs, publish: [{ name: generated[0], fixture: 'flux-basic.png', width: generated[1], height: generated[2] },
      ...formatOutputs.map(([name]) => ({ name, fixture: `media/picker.${name.split('.').pop()}` })),
      { name: target, fixture: 'flux-lora.png', graph, mtime: 2100020000 }] })).ok);
    const bytes = {};
    for (const [name] of inputs) bytes[name] = (await (await fetch(`${FAKE}/api/view?filename=${encodeURIComponent(name)}&type=input`)).arrayBuffer()).byteLength;
    bytes[generated[0]] = (await (await fetch(`${FAKE}/api/view?filename=${encodeURIComponent(generated[0])}&type=output`)).arrayBuffer()).byteLength;
    for (const [name] of formatOutputs) bytes[name] = (await (await fetch(`${FAKE}/api/view?filename=${encodeURIComponent(name)}&type=output`)).arrayBuffer()).byteLength;
    await resize(1440, 900);
    await page.goto(ENGINE + '/#fake#' + target);
    await page.poll(`!!document.querySelector('.card[data-name="${target}"]')`, 20000);
    tokens = await evaluate(`(()=>{const probe=document.createElement('i');document.body.append(probe);
      const read=name=>{probe.style.color='var('+name+')';return getComputedStyle(probe).color};const out={blue:read('--secondary'),green:read('--positive'),red:read('--negative')};probe.remove();return out})()`);
    await invoke('variations.open', { id: 'fake:' + target });
    await addParameter(page, '11.image'); await openImageAdd(page);
    await verifyBadgePeek(tileSel('small.png'), 768, 768);
    await page.clickAt('.vz-input-trigger'); await waitForInputPicker(page);
    await page.poll(`!!document.querySelector(${JSON.stringify(option(inputs[0][0]))})`, 15000);
    await page.poll(`document.activeElement.matches('.vz-input-list')`);
    await verifyDemand(inputs.find(([name]) => name === probeRow), bytes[probeRow]);
    await reveal('edge-small.jpg');
    await verifyBadgePeek(option('edge-small.jpg'), 1023, 1023);
    const results = [];
    for (const row of inputs) results.push(await verify(row, bytes[row[0]]));
    const search = '.vz-input-search';
    for (const name of skipped) {
      await page.clickAt(search);
      await page.send('Input.insertText', { text: name });
      await page.poll(`document.querySelector(${JSON.stringify(search)}).value===${JSON.stringify(name)}&&!document.querySelector('.vz-input-option')`);
      await dispatchKey('rawKeyDown', 'Control', 'ControlLeft', 17, 2);
      try {
        await dispatchKey('rawKeyDown', 'a', 'KeyA', 65, 2);
        await dispatchKey('keyUp', 'a', 'KeyA', 65, 2);
      } finally { await dispatchKey('keyUp', 'Control', 'ControlLeft', 17); }
      await page.keyTrusted('Backspace', { vk: 8 });
      await page.poll(`document.querySelector(${JSON.stringify(search)}).value===''&&!!document.querySelector('.vz-input-option')`);
    }
    await capture('picker', 1440, 900);
    await capture('picker', 600, 800);
    await resize(1440, 900);
    await page.clickAt('.vz-input-feeds [data-value="output"]');
    await page.poll(`!!document.querySelector(${JSON.stringify(option(generated[0]))})`, 15000);
    for (const row of formatOutputs) results.push(await verify(row, bytes[row[0]]));
    results.push(await verify(generated, bytes[generated[0]]));
    await invoke('judgment.apply', { id: 'fake:' + generated[0], intent: { type: 'set', patch: { vote: 'up', favorite: true, bookmark: true } } });
    const marked = option(generated[0]);
    await expectEntryRead('select generated', 'readBurnItem', `${marked} img`, bytes[generated[0]]);
    await page.clickAt(marked);
    const check = `${marked} .vz-input-selected svg`;
    await page.poll(`!!document.querySelector(${JSON.stringify(check)})&&document.querySelectorAll(${JSON.stringify(marked+' .vz-input-judgment')}).length===3`);
    const markedTile = await inspect(generated[0]);
    assert.equal(markedTile.dots.length, 4, 'three judgment dots and the selection check');
    assert(markedTile.hittable, 'selected output badge still receives the hit');
    for (const marker of markedTile.dots) assert(disjoint(marker, markedTile.hit), 'badge is clear of dots and check');
    await frames();
    const markedFrame = await screenshot();
    const dots = await evaluate(`[...document.querySelectorAll(${JSON.stringify(marked + ' .vz-input-judgment')})].map(el=>{const r=el.getBoundingClientRect();return {name:el.dataset.judgment,color:getComputedStyle(el).backgroundColor,center:{x:r.x+r.width/2,y:r.y+r.height/2}}})`);
    fs.writeFileSync(`${E}/selected-output-dots.png`, markedFrame);
    fs.writeFileSync(`${E}/selected-output-dots.json`, JSON.stringify({ markedTile, dots, viewport: await evaluate('({width:innerWidth,height:innerHeight})') }, null, 2));
    assert.deepEqual(dots.map(dot => dot.name), ['up', 'favorite', 'bookmark']);
    for (const dot of dots) await assertPaint(`judgment dot ${dot.name}`, dot, markedFrame);
    await verifyIconPaint(check, markedFrame);
    entryPhase = 'deselect generated';
    await page.clickAt(marked);
    // The chosen set: picked source images and a local File carry the same badge.
    const inspectTile = name => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(tileSel(name))});if(!el)return null;const badge=el.querySelector('.vz-size-badge');
      if(!badge)return {badge:false};const shape=badge.querySelector('i'),r=el.getBoundingClientRect(),b=shape.getBoundingClientRect(),h=badge.getBoundingClientRect(),img=el.querySelector('img');
      return {badge:true,shape:badge.dataset.size,oversized:badge.classList.contains('is-oversized'),color:getComputedStyle(shape).backgroundColor,title:badge.getAttribute('title'),
         role:badge.getAttribute('role'),label:badge.getAttribute('aria-label'),left:b.left-r.left,bottom:r.bottom-b.bottom,
         width:b.width,height:b.height,radius:getComputedStyle(shape).borderTopLeftRadius,center:{x:b.left+b.width/2,y:b.top+b.height/2},
          hit:h.toJSON(), controls:[...el.querySelectorAll('.vz-image-remove button,.vz-image-rotate button')].map(control=>control.getBoundingClientRect().toJSON()),
          natural:[img.naturalWidth,img.naturalHeight],hittable:badge.contains(document.elementFromPoint(h.left+h.width/2,h.top+h.height/2))}})()`);
    await page.clickAt('.vz-input-feeds [data-value="input"]');
    for (const name of ['over-large.png', 'square.png', ...Object.keys(encodedFixtures)]) {
      await reveal(name);
      // Plan installation is async; burn metadata reads may start after the picker closes.
      await expectEntryRead('chosen input selection and plan', 'readBurnItem', `${option(name)} img`, bytes[name]);
      await page.clickAt(option(name));
      await page.poll(`!!document.querySelector(${JSON.stringify(tileSel(name))})`, 15000);
    }
    await page.keyTrusted('Escape', { vk: 27 });
    await page.poll("!document.querySelector('.vz-input-search')");
    await waitForEntryReads(network, ownReads);
    const { root: doc } = await page.send('DOM.getDocument');
    const { nodeId } = await page.send('DOM.querySelector', { nodeId: doc.nodeId, selector: '.vz-image-set input[type=file]' });
    entryPhase = 'add local file';
    await page.send('DOM.setFileInputFiles', { nodeId, files: ['/work/tests/fixtures/flux-basic.png'] });
    const localBytes = fs.statSync('/work/tests/fixtures/flux-basic.png').size;
    const setRows = [[...inputs[0], bytes[inputs[0][0]]], ['over-large.png', 2560, 1440, 'large', true, bytes['over-large.png']], ['square.png', 1024, 1536, 'square', false, bytes['square.png']], ...inputs.filter(([name]) => encodedFixtures[name]).map(row => [...row, bytes[row[0]]]), ['flux-basic.png', 1024, 1024, 'square', false, localBytes]];
    const setResults = [];
    const verifySetTile = async ([name, width, height, shape, oversized, size]) => {
      await page.poll(`!!${title(tileSel(name))}`, 15000);
      await evaluate(`(document.querySelector(${JSON.stringify(tileSel(name))}).scrollIntoView({block:'nearest'}),true)`);
      await frames();
      const tile = await inspectTile(name);
      assert(tile?.badge, `${name}: image set badge`);
      assert.deepEqual(tile.natural, [width, height], `${name}: set native dimensions`);
      assert.equal(tile.shape, shape, `${name}: set shape`); assert.equal(tile.oversized, oversized, `${name}: set red`);
      assert.equal(tile.color, oversized ? tokens.red : shape === 'square' ? tokens.green : tokens.blue, `${name}: set color`);
      assert.deepEqual([tile.width, tile.height], shapeSizes[shape], `${name}: set size`);
      assert.equal(tile.radius, shape === 'mixed' ? '50%' : '1.5px', `${name}: set shape radius`);
      assert.equal(tile.left, 4, `${name}: set left inset`); assert.equal(tile.bottom, 4, `${name}: set bottom inset`);
      assert.equal(tile.role, 'img');
      assert(tile.hittable, `${name}: set badge center receives pointer hit`);
      assert.equal(tile.controls.length, 2, `${name}: remove and rotate controls`);
      for (const control of tile.controls) assert(disjoint(control, tile.hit), `${name}: badge clear of controls`);
      await verifyPaint(name, tile);
      await page.mouse('mouseMoved', tile.center.x, tile.center.y, { buttons: 0 });
      const text = `${width}×${height}px · ${fmtBytes(size)}`;
      await page.poll(`document.querySelector(${JSON.stringify(tileSel(name) + ' .vz-size-badge')})?.getAttribute('title')===${JSON.stringify(text)}`, 10000);
      assert.equal((await inspectTile(name)).label, text, `${name}: set accessible label`);
      setResults.push({ name, ...tile, text, paint: true });
    };
    for (const row of setRows) await verifySetTile(row);

    const original = 'square.png', rotated = 'square_r90.png', rotateButton = name => `${tileSel(name)} .vz-image-rotate button`;
    // Observe the actual File passed to createObjectURL, not a second encode or
    // a count inferred from the badge. Restore the native function afterwards.
    await evaluate(`(()=>{const native=URL.createObjectURL,files=new Map();window.rotationFiles=files;
      URL.createObjectURL=function(file){const url=native.call(URL,file);if(file instanceof File)files.set(url,{name:file.name,size:file.size});return url};
      window.restoreObjectURL=()=>{URL.createObjectURL=native};return true})()`);
    const beforeRotation = new Set(network.keys());
    await expectEntryRead('rotate original', 'rotatedFile', `${tileSel(original)} img`, bytes[original]);
    try {
      await page.clickAt(rotateButton(original));
      await page.poll(`!!${title(tileSel(rotated))}&&!document.querySelector(${JSON.stringify(tileSel(original))})`);
      const file = await evaluate(`window.rotationFiles.get(document.querySelector(${JSON.stringify(tileSel(rotated) + ' img')}).src)`);
      assert.equal(file?.name, rotated);
      assert(file.size > 0 && fmtBytes(file.size) !== fmtBytes(bytes[original]), 'rotated File has a distinct formatted byte count');
      await verifySetTile([rotated, 1536, 1024, 'square', false, file.size]);
      await dispatchKey('rawKeyDown', 'Alt', 'AltLeft', 18, 1);
      try {
        await page.poll(`document.querySelector(${JSON.stringify(rotateButton(rotated))})?.title==='Rotate counter-clockwise'`);
        const { x, y, hit } = await evaluate(`(()=>{const button=document.querySelector(${JSON.stringify(rotateButton(rotated))});
          const r=button.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          return {x,y,hit:button.contains(document.elementFromPoint(x,y))}})()`);
        assert(hit, 'counter-clockwise rotation button receives the hit');
        // The shared Alt observer also listens to pointerdown/pointermove.
        await page.mouse('mousePressed', x, y, { clickCount: 1, buttons: 1, modifiers: 1 });
        await page.mouse('mouseReleased', x, y, { clickCount: 1, buttons: 0, modifiers: 1 });
      } finally { await dispatchKey('keyUp', 'Alt', 'AltLeft', 18); }
      await page.poll(`${title(tileSel(original))}===${JSON.stringify(`1024×1536px · ${fmtBytes(bytes[original])}`)}&&!document.querySelector(${JSON.stringify(tileSel(rotated))})`);
    } finally { await evaluate('(window.restoreObjectURL(),true)'); }
    const rotationTraffic = [...network.values()].filter(request => !beforeRotation.has(request.id) && request.type !== 'Image');
    assert.deepEqual(rotationTraffic.map(request => request.method), ['GET', 'POST'], 'rotation reads the original and inspects its new File, without a size-count HEAD');
    const rotationTransfers = rotationTraffic.filter(request => request.method === 'GET');
    fs.writeFileSync(`${E}/rotation-entry-reads.json`, JSON.stringify({ rotationTransfers, entries: [...network.values()].filter(request => request.type !== 'Image'), expected: ownReads }, null, 2));
    assert.equal(rotationTransfers.length, 1, 'rotation reads the original once without a replacement File GET');
    assert.deepEqual([rotationTransfers[0].method, rotationTransfers[0].status, rotationTransfers[0].settled], ['GET', 200, 'finished']);
    assert(new URL(rotationTransfers[0].url).pathname.endsWith('/square.png/bytes'), 'the rotation GET is for the original');
    entryPhase = 'current image and bird\'s-eye';
    console.log(`PASS ${rotated}: replacement and restore, 1536x1024, File.size; one original transfer for rotation`);
    await page.clickAt('.vz-image-set .vz-current-image');
    await page.poll(`!!document.querySelector('.vz-image-tile[data-image-kind="target"] .vz-thumbnail-loaded')`, 15000);
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert(!await evaluate(`!!document.querySelector('.vz-image-tile[data-image-kind="target"] .vz-size-badge')`), 'the Current image tile has no single size');
    await capture('image-set', 1440, 900);
    await capture('image-set', 600, 800);
    for (const [name] of setRows) {
      await evaluate(`document.querySelector(${JSON.stringify(tileSel(name))}).scrollIntoView({block:'nearest'})`);
      await page.poll(`(()=>{const img=document.querySelector(${JSON.stringify(tileSel(name)+' img')});return img?.complete&&img.naturalWidth>0})()`);
      await frames();
      const center = await evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(tileSel(name))}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await page.mouse('mouseMoved', center.x, center.y, { buttons: 0 });
      await frames();
      const png = await screenshot();
      for (const action of ['remove', 'rotate']) await verifyIconPaint(`${tileSel(name)} .vz-image-${action} svg`, png);
    }
    await evaluate(`document.querySelector('.vz-image-tile[data-image-kind="target"]').scrollIntoView({block:'nearest'})`);
    await page.poll(`!!document.querySelector('.vz-image-tile[data-image-kind="target"] .vz-thumbnail-loaded')`);
    assert(!await evaluate(`!!document.querySelector('.vz-image-tile[data-image-kind="target"] .vz-size-badge')`), 'revealed Current image stays unbadged at the narrow viewport');
    await resize(1440, 900);
    await page.clickAt('.vz-close');
    await page.poll("!!document.querySelector('.vz-discard-confirm')");
    await page.clickAt('.vz-discard-confirm');
    await page.poll("!document.querySelector('.vz-panel')");
    await page.clickAt('button[data-candidates-view="grid"]');
    const bird = `.feed-grid-tile[data-entry-id=${JSON.stringify('fake:' + generated[0])}]`;
    await page.poll(`(()=>{const el=document.querySelector(${JSON.stringify(bird)}),img=el?.querySelector('img');
       return img?.complete&&img.naturalWidth===${generated[1]}&&img.naturalHeight===${generated[2]}})()`);
    const birdProof = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(bird)});return {
      dots:[...el.querySelectorAll('[data-judgment]')].map(dot=>dot.dataset.judgment),badge:!!el.querySelector('.vz-size-badge')}})()`);
    assert.deepEqual(birdProof, { dots: ['up', 'favorite', 'bookmark'], badge: false }, 'decoded bird\'s-eye tile keeps markers without a badge');
    results.push(...setResults);
    assert.deepEqual(errors, []);
    // Add files and rotation explicitly create native Files; those use the
    // comparison POST lane. Reference selection must still perform no inspection.
    const fileInspections = assertExplicitFileInspections(network, ['add local file', 'rotate original']
      .map(phase => ({ phase, url: ENGINE + '/api/features/variations/inspect-image/fake' })));
    const explicitFileIds = new Set(fileInspections.map(request => request.id));
    const entryFetches = assertExactEntryReads(new Map([...network].filter(([id]) => !explicitFileIds.has(id))), ownReads);
    fs.writeFileSync(E + '/size-badges-proof.json', JSON.stringify({ tokens, results, probePhases, entryFetches, fileInspections, birdProof, pageErrors: errors }, null, 2));
    console.log(`PASS ${results.length} size badges (DOM, geometry, hit-testing; ${results.filter(row => row.paint).length} painted centers): edges, oversize, exact counts, marker clearance, decoded bird's-eye negative, filename suffix admission`);
  } finally { await page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
