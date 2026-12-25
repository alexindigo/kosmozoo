const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount } = require('./variation-add-helpers.cjs');

const { E2E_ENGINE: engine, E2E_FAKE: fake, E2E_EVIDENCE: evidence } = process.env;
const sizes = [[1440, 900], [600, 800]];
const filename = 'reference-workflow-with-a-long-filename-for-the-recorded-values-and-run-rejection-regression_00001_.png';
const conflictFile = 'reference-workflow-with-an-invalid-device_00001_.png';
const recordedFile = 'reference-workflow-with-a-recorded-gain_00001_.png';
const graph = {
  9: { class_type: 'Text', inputs: { value: 'Mountain observatory at dusk', gain: 1, clip: ['42', 0] } },
  42: { class_type: 'CLIPLoader', inputs: { device: 'cpu' } },
  43: { class_type: 'LoadImage', inputs: { image: 'canny.png' } },
  66: { class_type: 'SaveImage', inputs: { filename_prefix: 'reference', images: ['43', 0] } },
};
const autoResolve = '.vz-auto-resolve';
const deviceConflict = '[data-catalogue-id="42.device"].vz-conflict';
const devicePick = '[data-enum-id="42.device"] .vz-enum-picked .vz-enum-opt-name';
const heading = 'Run rejected: 1 of 1 jobs sent';
const reason = 'Controlled sibling rejection';

async function publish() {
  const { loadImage } = await import('../helpers/comfy-object-info.mjs');
  const response = await fetch(`${fake}/__test/activity`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ captureEnqueue: true, enqueueGate: { after: 1, reject: 1 }, objectInfo: {
      Text: { input: { required: { value: ['STRING', { multiline: true }], gain: ['FLOAT', { max: 1 }], clip: ['CLIP'] } } },
      CLIPLoader: { input: { optional: { device: [['default', 'cpu'], { advanced: true }] } }, output: ['CLIP'] },
      LoadImage: loadImage(['canny.png']),
      SaveImage: { output_node: true, input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } } },
    }, publish: [
      { name: conflictFile, fixture: 'flux-basic.png', graph: { ...graph, 42: { ...graph[42], inputs: { device: 'cuda' } } }, mtime: 2000000000 },
      { name: recordedFile, fixture: 'flux-basic.png', graph: { ...graph, 9: { ...graph[9], inputs: { ...graph[9].inputs, gain: 2 } } }, mtime: 2000000001 },
      { name: filename, fixture: 'flux-basic.png', graph, mtime: 2000000002 },
    ] }),
  });
  assert(response.ok, `publish source: ${response.status}`);
}

async function type(page, selector, text) {
  await page.clickAt(selector);
  await page.evaluate('document.activeElement.select()');
  await page.send('Input.insertText', { text });
  await page.poll(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`);
}

async function openAndEdit(page, name) {
  await page.goto(`${engine}/#fake#${name}`);
  await page.poll('!!document.querySelector(".card .variations")');
  const store = "(await import('/store/instance.js')).appStore";
  await page.evaluate(`(async () => ${store}.handles.invoke('variations.open', { ids: [${JSON.stringify(`fake:${name}`)}] }))()`);
  await addParameter(page, '9.value');
  await type(page, '[data-text-id="9.value"] .vz-text-values', 'Mountain observatory under the northern lights');
}

async function readyToRun(page, and = 'true') {
  await settledCount(page, 1, { and: `document.querySelector('.vz-run:enabled') && (${and})` });
}

async function reloadEditor(page) {
  await page.send('Page.reload', { ignoreCache: true });
  await page.poll('!document.querySelector(".vz-panel")');
}

async function resolveDevice(page) {
  await settledCount(page, undefined, { and: `!!document.querySelector(${JSON.stringify(deviceConflict)})` });
  assert(await page.evaluate(`!!document.querySelector('.vz-run:disabled')`), 'same-host cuda blocks Run');
  await page.poll(`document.querySelector(${JSON.stringify(autoResolve)})?.checkVisibility()`);
  await page.clickAt(autoResolve);
  await readyToRun(page, `document.querySelector(${JSON.stringify(devicePick)})?.textContent.trim() === 'default' &&
    !document.querySelector(${JSON.stringify(deviceConflict)}) && !document.querySelector(${JSON.stringify(autoResolve)})`);
  console.log('Same-host cuda blocked Run; Auto resolve selected default and enabled Run');
}

function statusGeometry(needles) {
  const content = document.querySelector('.vz-message-content');
  const limit = content.getBoundingClientRect(), status = content.closest('[role="status"]');
  const visible = (row, word) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      const at = node.data.indexOf(word);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + word.length);
      const rects = [...range.getClientRects()];
      return rects.length > 0 && rects.every(r => r.width > 0 && r.height > 0 &&
        r.left >= Math.max(0, limit.left) - 1 && r.right <= Math.min(innerWidth, limit.right) + 1 &&
        r.top >= Math.max(0, limit.top) - 1 && r.bottom <= Math.min(innerHeight, limit.bottom) + 1);
    }
    return false;
  };
  const rows = [...content.querySelectorAll('p')];
  return { rows: rows.map(row => row.textContent), title: status.title, live: status.textContent,
    runEnabled: !document.querySelector('.vz-run')?.disabled && !!document.querySelector('.vz-run'),
    visible: Object.fromEntries(needles.map(word => [word, rows.some(row => visible(row, word))])) };
}

async function sample(page, [width, height], state, needles) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  // At narrow widths, the existing body scrollport keeps the Run column
  // offscreen until the user pans right. Sample it at that scroll position.
  await page.evaluate(`document.querySelector('.vz-status-group').scrollIntoView({ block: 'nearest', inline: 'end' })`);
  await page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  const result = await page.evaluate(`(${statusGeometry})(${JSON.stringify(needles)})`);
  if (evidence) {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${evidence}/${state}-${width}x${height}.png`, Buffer.from(data, 'base64'));
  }
  return result;
}

(async () => {
  await publish();
  const page = await CDP.launch(19454, { windowSize: '1440,900' });
  const failures = [], samples = {};
  const check = (condition, message) => { if (!condition) failures.push(message); };
  let failed = false;
  let stage = 'enabling page-error collection';
  try {
    const errors = await collectPageErrors(page);
    stage = 'resolving the same-host closed-list conflict';
    await openAndEdit(page, conflictFile);
    await resolveDevice(page);

    stage = 'opening the recorded workflow';
    await reloadEditor(page);
    await openAndEdit(page, recordedFile);
    await readyToRun(page);
    for (const size of sizes) {
      const at = size.join('x');
      stage = `sampling the recorded notice at ${at}`;
      const view = samples[`recorded-${at}`] = await sample(page, size, 'recorded', ['kept from the original workflow', 'gain']);
      check(view.runEnabled, `${at}: recorded value must not disable Run`);
      check(view.rows.filter(row => row.includes('kept from the original workflow')).length === 1, `${at}: expected one recorded notice`);
      check(Object.values(view.visible).every(Boolean), `${at}: recorded notice and gain must be visible`);
    }

    // Use a clean editor and a valid destination value for the rejection.
    // The fake's HTTP 400 is a genuine refusal: one request sent, none accepted.
    stage = 'opening and running the rejection workflow';
    await reloadEditor(page);
    await openAndEdit(page, filename);
    await readyToRun(page);
    await page.clickAt('.vz-run');
    await page.poll(`document.querySelector('.vz-messages')?.title.includes(${JSON.stringify(reason)}) && !document.querySelector('.vz-submitting')`, 30000);
    for (const size of sizes) {
      const at = size.join('x');
      stage = `sampling the rejection at ${at}`;
      const view = samples[`rejected-${at}`] = await sample(page, size, 'rejected', [heading, reason]);
      check(view.rows[0] === heading && view.visible[heading], `${at}: sent/total rejection must be the first visible row`);
      check(view.rows[1]?.includes(reason) && view.visible[reason], `${at}: backend reason must be visible ahead of long file context`);
      check(view.title.includes(reason) && view.title.includes(filename) && view.live.includes(reason) && view.live.includes(filename),
        `${at}: keep the full reason in the title and live region`);
    }
    stage = 'checking the enqueue, status assertions and page errors';
    const enqueues = await fetch(`${fake}/__test/enqueues`, { signal: AbortSignal.timeout(10000) });
    assert(enqueues.ok);
    assert.equal((await enqueues.json()).length, 1, 'the fake received and refused the only request');
    console.log(`${failures.length} failed visibility/status checks across ${Object.keys(samples).length} viewport states`);
    assert.deepEqual(failures, []);
    assert.deepEqual(errors, []);
  } catch (error) {
    failed = true;
    console.error(`Recorded-run spec failed while ${stage}`);
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() => {
        if (evidence) fs.writeFileSync(`${evidence}/run-status.json`, JSON.stringify({ samples, failures }, null, 2));
      }),
      page.close(),
    ]);
    for (const result of cleanup) {
      if (result.status === 'fulfilled') continue;
      if (!failed) throw result.reason;
      console.error('Recorded-run spec cleanup also failed:', result.reason.message);
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
