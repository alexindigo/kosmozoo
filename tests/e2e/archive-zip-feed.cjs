const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount } = require('./variation-add-helpers.cjs');
const { waitForInputPicker } = require('./image-picker-helpers.cjs');

const engine = process.env.E2E_ENGINE;
const fake = process.env.E2E_FAKE;
const evidence = process.env.E2E_EVIDENCE;
const store = "(await import('/store/instance.js')).appStore";
const peer = 'flux-basic.png';
const pngOption = '.vz-input-option[data-input-name="canny.png"]';
const view = mode => `button[data-candidates-view="${mode}"]`;
const card = name => `.card[data-name="${name}"]`;
const tile = name => `.feed-grid-tile[data-entry-id="fake:${name}"]`;
const quoted = JSON.stringify;
const js = (fn, ...args) => `(${fn})(${args.map(quoted).join(',')})`;
const current = name => `(async()=>${store}.state.currentEntry()?.entry.filename===${quoted(name)})()`;
const settledFrame = 'new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))';

function report(size, name) {
  console.log(`ok ${size} ${name}`);
}

async function request(base, route, body) {
  const response = await fetch(base + route, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert(response.ok, `${route}: HTTP ${response.status}`);
  return response.json();
}

async function capture(page, size, name) {
  await page.evaluate(settledFrame);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(evidence, `${size}-${name}.png`), Buffer.from(data, 'base64'));
}

async function captureVariations(page, size) {
  // Show the active editor and Run sidebar together in the narrow frame.
  const original = await page.evaluate(js(() => {
    const body = document.querySelector('.vz-body-scroll');
    const previous = body.scrollLeft;
    if (body.scrollWidth > body.clientWidth) {
      const row = document.querySelector('[data-text-id="10:63.theme"]');
      body.scrollLeft += row.getBoundingClientRect().left - body.getBoundingClientRect().left - 2;
    }
    return previous;
  }));
  await capture(page, size, 'variations');
  await page.evaluate(js(scrollLeft => { document.querySelector('.vz-body-scroll').scrollLeft = scrollLeft; }, original));
}

async function widenArchiveDetails(page) {
  const { x, y, left, width } = await page.evaluate(js(() => {
    const split = document.querySelector('#workspace .info.split');
    const divider = split.querySelector('.separator').getBoundingClientRect();
    const { left, width } = split.getBoundingClientRect();
    return { x: divider.left + divider.width / 2, y: divider.top + 20, left, width };
  }));
  await page.drag(x, y, left + width * 0.2, y);
  await page.poll(js(() => {
    const names = Array.from(document.querySelectorAll('#workspace .archive-contents li [title]'));
    return names.length > 0 && names.every(name => name.clientWidth >= name.scrollWidth);
  }));
}

async function setView(page, mode) {
  await page.clickAt(view(mode));
  await page.poll(`document.querySelector(${quoted(view(mode))})?.getAttribute('aria-pressed')==='true'`);
}

async function setupPage(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await page.goto(engine + `/#fake#${peer}`);
  await page.poll(`(async()=>${store}.state.feedActivity()==='settled' && document.querySelector(${quoted(card(peer))})?.classList.contains('current'))()`, 25000);
  await page.poll(js(selector => {
    const image = document.querySelector(`${selector} .media-box img`);
    return image?.complete && image.naturalWidth > 0;
  }, card(peer)), 20000);
  if (!await page.evaluate("!!document.querySelector('#workspace .ws-head')")) {
    await page.clickAt('button[data-workspace="details"]');
    await page.poll("!!document.querySelector('#workspace .ws-head')");
  }
}

async function comparisonFrames(page, size) {
  await capture(page, size, 'compare-feed');
  await setView(page, 'grid');
  await page.poll(js(selector => {
    const image = document.querySelector(`${selector} img`);
    return image?.complete && image.naturalWidth > 0;
  }, tile(peer)), 20000);
  await capture(page, size, 'compare-grid');
  await setView(page, 'feed');
  await page.poll(current(peer));
}

function feedGeometry(selector) {
  const root = document.querySelector(selector);
  const scroll = document.querySelector('#candidatesCol');
  const box = el => el.getBoundingClientRect();
  const media = box(root.querySelector('.media-box'));
  const face = root.querySelector('.media-archive-face');
  const bounds = box(face);
  const icon = box(face.querySelector('svg'));
  const label = box(face.querySelector('.archive-label-copy'));
  const footer = box(root.querySelector('.card-foot'));
  const actions = [...root.querySelectorAll('.entry-action')].map(box);
  const contains = (outer, inner) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 &&
    inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
  const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  return {
    width: media.width, height: media.height,
    faceFillsMedia: contains(media, bounds) && contains(bounds, media),
    labelFits: contains(bounds, icon) && contains(bounds, label) && icon.right < label.left &&
      Math.abs((icon.top + icon.bottom - label.top - label.bottom) / 2) <= 1,
    footerFits: !overlaps(media, footer) && actions.every(action => contains(footer, action)) &&
      !actions.some((action, i) => actions.slice(i + 1).some(other => overlaps(action, other))),
    noCardOverlap: ![...scroll.querySelectorAll('.card')].some(other => other !== root && overlaps(box(root), box(other))),
    inFeed: contains(box(scroll), bounds),
    hit: face.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)),
    noNativeMedia: !root.querySelector('.media-box img, .media-box video, .media-box audio, .media-controls-slot'),
  };
}

function gridGeometry(selector) {
  const active = document.querySelector(selector);
  const box = element => element.getBoundingClientRect();
  const bounds = box(active);
  const content = box(active.querySelector('.archive-label'));
  const icon = box(active.querySelector('svg'));
  const label = box(active.querySelector('.archive-label-name'));
  const neighbors = [...document.querySelectorAll('.feed-grid-tile')].filter(el => el !== active);
  return {
    square: Math.abs(bounds.width - bounds.height) < 1,
    centered: Math.abs((content.left + content.right - bounds.left - bounds.right) / 2) < 1 &&
      Math.abs((content.top + content.bottom - bounds.top - bounds.bottom) / 2) < 1,
    fits: label.top > icon.bottom && label.left > bounds.left && label.right < bounds.right,
    noOverlap: neighbors.length > 0 && neighbors.every(el => {
      const other = box(el);
      return bounds.right <= other.left + 1 || bounds.left >= other.right - 1 ||
        bounds.bottom <= other.top + 1 || bounds.top >= other.bottom - 1;
    }),
    hit: active.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)),
    noImage: !active.querySelector('img'),
  };
}

async function observeSideEffects(page) {
  const effects = { judgments: [], downloads: [] };
  const receive = page.ws.onmessage;
  page.ws.onmessage = event => {
    receive(event);
    const { method, params } = JSON.parse(event.data);
    if (method === 'Network.requestWillBeSent' && params.request.method === 'PATCH' && params.request.url.endsWith('/judgment')) {
      effects.judgments.push(new URL(params.request.url).pathname);
    }
    if (method === 'Browser.downloadWillBegin') effects.downloads.push(params.suggestedFilename);
  };
  await page.send('Network.enable');
  await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: evidence, eventsEnabled: true });
  return effects;
}

async function keyboardJudgments(page, name, effects) {
  const intents = [
    { type: 'toggle', field: 'vote', value: 'down' },
    { type: 'toggle', field: 'vote', value: 'up' },
    { type: 'toggle', field: 'favorite' },
    { type: 'toggle', field: 'bookmark' },
  ];
  // Core has no default vote keys in this build. Exercise its real dispatcher
  // with temporary bindings, like the keyboard-intent check in feed.e2e.cjs.
  const keys = ['F5', 'F6', 'F7', 'F8'];
  await page.evaluate(`(async()=>{
    const s=${store};
    for (const [i,intent] of ${quoted(intents)}.entries()) {
      s.actions.keys.register({id:'archive-test-judgment-'+i,key:'Alt+Shift+'+${quoted(keys)}[i],
        command:'judgment.apply',args:{target:'current',intent}});
    }
  })()`);
  for (const key of keys) await page.key(key, { alt: true, shift: true });
  await page.evaluate(settledFrame);
  const judgment = (await request(engine, `/api/collections/fake/entries/${name}`)).judgment;
  assert(!judgment?.vote && !judgment?.favorite && !judgment?.bookmark);
  assert(!effects.judgments.some(url => url.endsWith(`/${name}/judgment`)), 'archive shortcuts emitted a judgment PATCH');
  assert(await page.evaluate(current(name)), 'archive remains current after the vote shortcuts');
  // Positive control: the same dispatcher must actually reach judgment.apply on an image.
  await page.evaluate(`(async()=>${store}.handles.invoke('entry.select',{source:'fake',file:${quoted(peer)}}))()`);
  await page.poll(current(peer));
  const control = `document.querySelector(${quoted(`${card(peer)} .bookmark`)})?.getAttribute('aria-pressed')`;
  const before = await page.evaluate(control);
  assert(['true', 'false'].includes(before));
  await page.key(keys[3], { alt: true, shift: true });
  await page.poll(`${control}===${quoted(before === 'true' ? 'false' : 'true')}`);
  await page.key(keys[3], { alt: true, shift: true });
  await page.poll(`${control}===${quoted(before)}`);
  await page.clickAt(`${card(name)} .media-archive-face`);
  await page.poll(current(name));
}

async function verifyDownload(page, name, zip, effects, size) {
  const before = effects.downloads.length;
  await page.clickAt(`${card(name)} .download`);
  const deadline = Date.now() + 10000;
  while (effects.downloads.length === before && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(effects.downloads.length, before + 1, 'one native download started');
  const filename = effects.downloads.at(-1);
  assert(filename.endsWith('.zip'), filename);
  const saved = path.join(evidence, filename);
  let bytes;
  while (!bytes && Date.now() < deadline) {
    bytes = await fs.readFile(saved).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!bytes) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(bytes, Buffer.from(zip), 'native download contains the fixture ZIP bytes');
  await fs.rename(saved, path.join(evidence, `${size}-download.zip`));
}

async function pickerExcludesZip(page, name) {
  await addParameter(page, '14.image');
  await page.clickAt('[data-image-id="14.image"] .vz-input-trigger');
  await waitForInputPicker(page);
  await page.poll(`!!document.querySelector(${quoted(pngOption)})`, 20000);
  await page.clickAt('.vz-input-search');
  await page.send('Input.insertText', { text: name });
  await page.poll(js(name => {
    const popup = document.querySelector('.vz-input-popover:popover-open');
    return popup?.querySelector('.vz-input-search')?.value === name &&
      popup.querySelector('.vz-image-empty')?.textContent.includes(name) &&
      !popup.querySelector('.vz-input-option');
  }, name));
  await page.keyTrusted('Escape', { vk: 27 });
  await page.poll("!document.querySelector('.vz-input-popover:popover-open')");
  await page.clickAt('[data-image-id="14.image"] .vz-parameter-remove');
  await page.poll("!document.querySelector('[data-image-id=\"14.image\"]')");
}

async function exercise(page, size, { name, members, zip }) {
  const face = `${card(name)} .media-archive-face`;
  const summary = `${members.length} files - ${zip.length} B`;
  const archiveTile = tile(name);
  const effects = await observeSideEffects(page);
  assert(await page.evaluate(js(selector => !!document.querySelector(selector), face)),
    'ZIP is missing from the Feed as a compact archive card');
  assert(await page.evaluate(current(peer)), 'an image is current before clicking the archive');
  await page.clickAt(face);
  await page.poll(current(name));
  await page.evaluate(settledFrame);
  assert(await page.evaluate(`(async()=>!${store}.state.diff.open && document.querySelector('#diff').hidden)()`));
  assert.deepEqual(effects.downloads, []);
  report(size, 'archive card click selects without downloading or opening the workbench');

  const shape = await page.evaluate(js(feedGeometry, card(name)));
  const { width, height, ...checks } = shape;
  assert(Math.abs(width / height - 1024 / 160) < 0.025, JSON.stringify(shape));
  assert(Object.values(checks).every(Boolean), JSON.stringify(shape));
  report(size, 'compact 1024:160 Feed geometry, centered label and no overlapping controls or cards');

  const buttons = await page.evaluate(js(selector => {
    const root = document.querySelector(selector);
    return ['down', 'up', 'favorite', 'bookmark', 'download', 'variations'].map(key => root.querySelector(`button.${key}`)?.disabled);
  }, card(name)));
  assert.deepEqual(buttons, [true, true, true, true, false, false]);
  await keyboardJudgments(page, name, effects);
  report(size, 'all vote buttons disabled; vote shortcuts leave the archive judgment unchanged');

  await page.poll(js(({ name, members, summary }) => {
    const ws = document.querySelector('#workspace');
    return ws?.querySelector('.ws-name')?.textContent === name &&
      ws.querySelector('.ws-sub')?.textContent === summary &&
      document.querySelector('.media-archive-face .archive-label-summary')?.textContent === summary &&
      members.every(({ name, text }) => [...ws.querySelectorAll('.archive-contents li')].some(row =>
        row.querySelector('[title]')?.getAttribute('title') === name &&
        row.lastElementChild.textContent === `${new TextEncoder().encode(text).length} B`)) &&
      ws.querySelector('.info-body')?.innerText.includes('theme: Aurora') &&
      ws.querySelector('.info-body')?.innerText.includes('value: logo_set');
  }, { name, members, summary }), 20000);
  await widenArchiveDetails(page);
  await capture(page, size, 'feed-details');
  report(size, 'Details shows the file count, ZIP byte size, member names and sizes, and workflow values');

  await verifyDownload(page, name, zip, effects, size);
  report(size, 'Download saves the exact .zip file');

  await setView(page, 'grid');
  await page.poll(js((selector, name) => {
    const active = document.querySelector(selector);
    return active?.getAttribute('aria-current') === 'true' && active.textContent.includes(name);
  }, archiveTile, name));
  const grid = await page.evaluate(js(gridGeometry, archiveTile));
  assert(Object.values(grid).every(Boolean), JSON.stringify(grid));
  await page.poll(js(selector => document.querySelector(`${selector} img`)?.naturalWidth > 0, tile(peer)), 20000);
  await capture(page, size, 'birds-eye');
  report(size, 'Bird’s-eye has a centered square archive tile with no image or overlap');

  await setView(page, 'feed');
  await page.poll(js(selector => !!document.querySelector(selector), face));
  await page.clickAt(`${card(name)} .variations`);
  await page.poll("document.querySelector('.vz-title')?.textContent.includes('variations') && !!document.querySelector('[data-catalogue-id=\"10:63.theme\"]')", 20000);
  await addParameter(page, '10:63.theme');
  const theme = '[data-text-id="10:63.theme"] .vz-text-values';
  assert.equal(await page.evaluate(`document.querySelector(${quoted(theme)})?.value`), 'Aurora');
  await page.clickAt(theme);
  await page.evaluate(`document.querySelector(${quoted(theme)}).select()`);
  await page.send('Input.insertText', { text: 'Twilight' });
  await settledCount(page, { test: 'Number(count)===1' });
  await captureVariations(page, size);
  await pickerExcludesZip(page, name);
  report(size, 'Magic wand opens the archive workflow; image picker offers PNG and excludes ZIP');

  const before = (await request(fake, '/__test/enqueues')).length;
  await settledCount(page, { test: 'Number(count)===1' }, { and: "!document.querySelector('.vz-run').disabled" });
  await page.clickAt('.vz-run');
  try {
    await page.poll(js(() => {
      const lines = Array.from(document.querySelectorAll('.vz-queued.vz-ok'), item => item.textContent);
      return lines.includes('Run accepted: 1 of 1 jobs sent') &&
        lines.includes('1 confirmed, 0 partial, 0 unknown, 0 unsent; 1 sent.');
    }), 20000);
  } catch (error) {
    const outcome = await page.evaluate(`document.querySelector('.vz-right')?.innerText`);
    const enqueues = await request(fake, '/__test/enqueues');
    throw new Error(`Run did not confirm a job: ${JSON.stringify(outcome)}; fake enqueues: ${enqueues.length - before}`, { cause: error });
  }
  const submitted = (await request(fake, '/__test/enqueues')).slice(before);
  assert.equal(submitted.length, 1);
  const [{ prompt }] = submitted;
  assert.equal(prompt['10:63'].class_type, 'KosmozooOpticalIconSet');
  assert.equal(prompt['10:63'].inputs.theme, 'Twilight');
  assert.deepEqual(prompt['10:63'].inputs.filename_prefix, ['4', 0]);
  assert.match(prompt['4'].inputs.value, /logo_set/);
  assert(!prompt['11'] && !prompt['12'] && !prompt['13'], 'unrelated preview and ZIP display nodes were pruned');
  report(size, 'Run queues one job with the edited theme and a linked output name');
}

async function main() {
  const { archiveName: name, archiveMembers: members, testZip } =
    await import(process.env.E2E_ARCHIVE_FIXTURE ?? '../helpers/zip.mjs');
  const zip = testZip(members);
  await request(fake, '/__test/activity', { captureEnqueue: true });
  let failure;
  for (const [index, [width, height]] of [[1440, 900], [600, 800]].entries()) {
    const size = `${width}x${height}`;
    const page = await CDP.launch(9364 + index, { windowSize: '1600,1000' });
    try {
      const errors = await collectPageErrors(page);
      await setupPage(page, width, height);
      if (process.env.E2E_ARCHIVE_COMPARE === '1') await comparisonFrames(page, size);
      await exercise(page, size, { name, members, zip });
      assert.deepEqual(errors, [], 'uncaught Chromium page errors');
    } catch (error) {
      console.error(`not ok ${size} ${error.message}`);
      failure ??= error;
    } finally {
      await page.close();
    }
  }
  if (failure) throw failure;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
