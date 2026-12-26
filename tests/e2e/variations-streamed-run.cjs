const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount } = require('./variation-add-helpers.cjs');
const { observeVariationReplies } = require('./recipe-helpers.cjs');
const { installRunTransport } = require('./run-transport.cjs');

const { E2E_ENGINE: engine, E2E_FAKE: fake, E2E_EVIDENCE: evidence } = process.env;
const count = 230, after = 12, reject = 1;
const names = Array.from({ length: count }, (_, i) => `stream-${String(i).padStart(3, '0')}.png`);
const graph = {
  43: { class_type: 'LoadImage', inputs: { image: 'canny.png' } },
  9: { class_type: 'BasicScheduler', inputs: { denoise: .5, steps: 20, image: ['43', 0] } },
  66: { class_type: 'SaveImage', inputs: { images: ['43', 0], filename_prefix: 'streamed' } },
};
const activity = async body => {
  const response = await fetch(`${fake}/__test/activity`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(10000), body: JSON.stringify(body),
  });
  assert(response.ok, `fake activity: ${response.status}`);
};
const get = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  assert(response.ok, `${url}: ${response.status}`);
  return response.json();
};

(async () => {
  await activity({ captureEnqueue: true, enqueueGate: { after: count, reject }, publish: names.map((name, i) => ({
    name, fixture: 'flux-basic.png', graph, width: 80, height: 60, color: [48 + i % 64, 64 + i % 43, 100 + i % 87, 255],
  })) });
  const page = await CDP.launch(19454, { windowSize: '1440,900' });
  const diagnostics = await observeVariationReplies(page);
  const KZ = "(await import('/store/instance.js')).appStore";
  const evaluate = expression => page.evaluate(`(async()=>(${expression}))()`);
  const invoke = (command, args = {}) => evaluate(`${KZ}.handles.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  const jobs = () => get(`${fake}/__test/enqueues`);
  const history = `${engine}/api/features/variations/history`;
  const starts = new Map(), inspections = new Map();
  const recordStart = event => {
    const { method, params } = JSON.parse(event.data);
    if (method === 'Network.requestWillBeSent' && /\/entries\/stream-\d+\.png(?:\/|\?|$)/.test(new URL(params.request.url).pathname)) {
      inspections.set(params.requestId, { url: params.request.url, method: params.request.method, type: params.type, startedAt: params.wallTime * 1000 });
    } else if (method === 'Network.responseReceived' && inspections.has(params.requestId)) {
      inspections.get(params.requestId).status = params.response.status;
    } else if (method === 'Network.loadingFailed' && inspections.has(params.requestId)) {
      inspections.get(params.requestId).failure = params.errorText;
    }
    if (method === 'Network.requestWillBeSent' && params.request.method === 'POST' &&
        /\/targets\/\d+\/run$/.test(new URL(params.request.url).pathname)) {
      starts.set(params.requestId, { url: params.request.url, startedAt: params.wallTime * 1000, inFlight: true });
    } else if (['Network.loadingFinished', 'Network.loadingFailed'].includes(method) && starts.has(params.requestId)) {
      starts.get(params.requestId).inFlight = false;
    }
  };
  page.ws.addEventListener('message', recordStart);
  let layoutHold;
  const steps = '[data-param-key="9.steps"] .vz-value-field input';
  const cancel = '.vz-run-slot button:not(.vz-run)';
  const sizes = [[1440, 900], [360, 640]];
  const resize = ([width, height]) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const layout = async (size, expected) => {
    await resize(size);
    const geometry = await page.evaluate(`(() => {
      const slot = document.querySelector('.vz-run-slot'), status = slot.querySelector('.vz-submitting');
      const spinner = status.querySelector('.vz-submit-spinner'), label = status.querySelector('.single-line-text');
      const button = slot.querySelector(${JSON.stringify(cancel)});
      slot.scrollIntoView({ block: 'nearest', inline: 'end' });
      const box = el => el.getBoundingClientRect().toJSON();
      const range = document.createRange();
      range.selectNodeContents(label);
      const cancelBox = box(button), labelBox = box(label), spinnerBox = box(spinner);
      const center = r => [r.x + r.width / 2, r.y + r.height / 2];
      const buttonRange = document.createRange();
      buttonRange.selectNodeContents(button);
       return { slot: box(slot), submission: box(slot.querySelector('.vz-submission-slot')), actionSlot: box(slot.querySelector('.vz-run-action')), status: box(status), spinner: spinnerBox, spinnerWidth: spinner.offsetWidth, label: labelBox,
        glyphs: range.getBoundingClientRect().toJSON(), text: label.textContent, untruncated: label.scrollWidth <= label.clientWidth,
        cancel: cancelBox, cancelText: button.textContent, cancelGlyphs: buttonRange.getBoundingClientRect().toJSON(),
        hittable: button.contains(document.elementFromPoint(...center(cancelBox))) && !button.disabled };
    })()`);
     const { slot, submission, actionSlot, status, spinner, spinnerWidth, label, glyphs, untruncated, text, cancel: action, cancelText, cancelGlyphs, hittable } = geometry;
    const at = `${size.join('x')}: ${text}`;
    const inside = (outer, inner) => inner.width > 0 && inner.height > 0 &&
      inner.left >= outer.left - 1 && inner.right <= outer.right + 1 &&
      inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
    const center = (r, axis, length) => r[axis] + r[length] / 2;
    const viewport = { left: 0, top: 0, right: size[0], bottom: size[1] };
    assert.equal(text, expected, at);
    assert(untruncated && inside(label, glyphs), `${at}: full counter fits`);
     assert(inside(submission, label) && inside(submission, spinner) && inside(slot, submission) && inside(viewport, status), `${at}: visible status row`);
    assert(Math.abs(center(spinner, 'y', 'height') - center(label, 'y', 'height')) <= 1, `${at}: spinner and counter share a centerline`);
    // Rotation changes the bounding box, not the spinner's layout width.
    const spinnerStart = center(spinner, 'x', 'width') - spinnerWidth / 2;
     assert(Math.abs((spinnerStart + label.right) / 2 - center(submission, 'x', 'width')) <= 1, `${at}: status group is centered in its submission slot`);
    assert.equal(cancelText, 'Cancel Run', at);
     assert(hittable && inside(action, cancelGlyphs) && inside(actionSlot, action) && inside(slot, actionSlot) && inside(viewport, action), `${at}: full Cancel button visible and actionable`);
     assert(actionSlot.left>=submission.right-1||actionSlot.right<=submission.left+1||actionSlot.top>=submission.bottom-1||actionSlot.bottom<=submission.top+1, `${at}: Cancel has an independent non-overlapping action slot`);
    return geometry;
  };
  const errors = await collectPageErrors(page);
  let stage = 'open and edit';
  try {
    await resize(sizes[0]);
    await page.goto(`${engine}/#fake#${names[0]}`);
    await page.poll('!!document.querySelector(".card .variations")', 20000);
    await invoke('variations.open', { ids: names.map(name => `fake:${name}`), bulk: true });
    await addParameter(page, '9.steps');
    await page.clickAt('[data-param-key="9.steps"] .mode-switch button[title="Value"]');
    await page.clickAt(steps);
    await page.evaluate('document.activeElement.select()');
    await page.send('Input.insertText', { text: '30' });
    await page.poll(`document.querySelector(${JSON.stringify(steps)})?.value === '30'`);
    await settledCount(page, count, { timeout: 45000 });
    stage = 'initial progress';
    // Layout holds completed HTTP replies in the browser, so captures cannot
    // consume the backend's enqueue timeout. Cancellation uses a fresh backend
    // hold below and still proves draining requests that are actually in flight.
    layoutHold = await installRunTransport(page, [after, after + 1, after + 2].map(targetIndex => ({
      id: `layout-${targetIndex}`, kind: 'target', targetIndex, action: 'hold',
    })));
    // Hold target requests before enqueueing so real 0 / total can be measured
    // at both viewport sizes, then let the fake Comfy gate hold the later count.
    await page.send('Fetch.enable', { patterns: [{ urlPattern: `${history}/*/targets/*/run`, requestStage: 'Request' }] });
    await page.clickAt('.vz-run');
    const zero = `Submitting 0 / ${count}`;
    await page.poll(`document.querySelector('.vz-submitting .single-line-text')?.textContent === ${JSON.stringify(zero)}`, 45000);
    const initial = [];
    for (const size of sizes) initial.push(await layout(size, zero));
    await page.send('Fetch.disable');

    stage = 'live progress';
    const readCounter = () => page.evaluate(String.raw`(() => {
      const text = document.querySelector('.vz-submitting .single-line-text')?.textContent;
      const match = text?.match(/^Submitting (\d+) \/ ${count}$/);
      return match ? Number(match[1]) : null;
    })()`);
    // The fake records prompts as they arrive; the browser polls the sent
    // journal. Require the same count across two refresh intervals with the
    // gate held, not just a match while more requests are still arriving.
    const deadline = performance.now() + 45000, stableMs = 1000;
    let admitted, started, matching, stableSince;
    let settled = false;
    while (performance.now() < deadline) {
      admitted = await readCounter();
      started = (await jobs()).length;
      const now = performance.now();
      if (!(admitted > after && admitted < count && admitted === started)) {
        matching = undefined;
      } else if (admitted !== matching) {
        matching = admitted;
        stableSince = now;
      } else if (now - stableSince >= stableMs) {
        settled = true;
        break;
      }
      await sleep(100);
    }
    assert(admitted > after && admitted < count, `gate held ${admitted} of ${count} jobs`);
    assert.equal(started, admitted, 'live counter matches started jobs');
    assert(settled,
      `live counter did not settle with the gate held (counter=${admitted}, started=${started})`);
    const visible = `Submitting ${admitted} / ${count}`;
    const live = [];
    for (const [i, size] of sizes.entries()) {
      live.push(await layout(size, visible));
      assert.deepEqual(live[i].slot, initial[i].slot, `${size.join('x')}: count growth does not move or resize the action area`);
    }
    fs.writeFileSync(`${evidence}/streamed-run-geometry.json`, JSON.stringify({ sizes, initial, live }, null, 2));
    await layout(sizes[0], visible);
    stage = 'in-progress screenshot';
    await page.poll(`(() => {
      const list = document.querySelector('.vz-batch-list'), bounds = list.getBoundingClientRect();
      const visible = [...list.querySelectorAll('.vz-batch-thumbnail img')].filter(img => {
        const box = img.getBoundingClientRect();
        return box.right > bounds.left && box.left < bounds.right && box.bottom > bounds.top && box.top < bounds.bottom;
      });
      return visible.length > 0 && visible.every(img => img.naturalWidth > 0);
    })()`, 15000);
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${evidence}/streamed-run-in-progress.png`, Buffer.from(data, 'base64'));
    stage = 'cancel and drain';
    const beforeHold = (await jobs()).length;
    await page.evaluate(`document.addEventListener('click',event=>{
      if(event.target.closest(${JSON.stringify(cancel)}))window.__cancelClickedAt=Date.now();
    },true)`);
    const gateResponse = await fetch(`${fake}/__fixture/enqueue-gate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ after: beforeHold }),
    });
    assert(gateResponse.ok, 'fresh backend admission gate armed');
    await layoutHold.restore();
    layoutHold = null;
    const heldDeadline = performance.now() + 15000;
    let heldGate;
    do {
      heldGate = await get(`${fake}/__fixture/enqueue-gate`);
      if (heldGate?.waiting === 3) break;
      await sleep(20);
    } while (performance.now() < heldDeadline);
    assert.equal(heldGate?.waiting, 3, 'fresh backend hold owns all three in-flight requests');
    admitted = heldGate.recorded + heldGate.waiting;
    const inFlight = [...starts.values()].filter(request => request.inFlight).map(request => ({ ...request }));
    assert.equal(inFlight.length, 3, 'held requests are still in flight immediately before Cancel');
    await page.clickAt(cancel);
    const clickedAt = await page.evaluate('window.__cancelClickedAt');
    assert(Number.isFinite(clickedAt), 'native Cancel click timestamp recorded');
    await page.poll(`document.querySelector(${JSON.stringify(cancel)})?.disabled === true`);
    assert((await fetch(`${fake}/__fixture/enqueue-gate`, { method: 'DELETE' })).ok, 'held admissions released');
    await page.poll('!document.querySelector(".vz-submitting") && !!document.querySelector(".vz-queued")', 45000);
    stage = 'saved run detail';
    const posted = await jobs();
    const ordering = { clickedAt, beforeHold, heldGate, held: inFlight, requests: [...starts.values()] };
    fs.writeFileSync(`${evidence}/streamed-run-ordering.json`, JSON.stringify(ordering, null, 2));
    console.log('STREAMED_RUN_ORDERING', JSON.stringify(ordering));
    assert(ordering.requests.every(request => request.startedAt <= clickedAt), 'no request started after Cancel');
    assert.equal(posted.length, admitted, 'Cancel Run drained in-flight jobs without sending another target');
    assert(posted.every(job => job.prompt['9'].inputs.steps === 30));
    const { items } = await get(history);
    assert.equal(items.length, 1, 'one public run, not one entry per target');
    const detail = await get(`${history}/${items[0].id}`);
    const { outcome, summary, captureState } = detail;
    assert.equal(captureState, 'complete');
    assert.equal(outcome, 'partial');
    assert.equal(summary.total, count);
    assert.equal(summary.effects.sent, admitted);
    assert.equal(summary.effects.confirmed, admitted - 1);
    assert.equal(summary.effects.unknown, 0);
    assert.equal(summary.effects.unsent, count - admitted);
    assert.match(JSON.stringify(summary.leftovers), /Controlled sibling rejection/);
    assert.match(summary.error, /Run cancelled/);

    stage = 'close editor';
    // A dirty close resolves only after the confirmation is answered. Send the
    // intent without waiting for its result before clicking Discard.
    await evaluate(`(${KZ}.handles.invoke('variations.close'), true)`);
    await page.poll('!!document.querySelector(".vz-discard-confirm")');
    await page.clickAt('.vz-discard-confirm');
    await page.poll('!document.querySelector(".vz-panel")');
    stage = 'recall';
    await page.clickAt('[data-workspace="variation-history"]');
    const recall = `[data-history-id="${detail.id}"] .vh-recall`;
    await page.poll(`!!document.querySelector(${JSON.stringify(recall)})`);
    await page.clickAt(recall);
    await page.poll(`document.querySelector(${JSON.stringify(steps)})?.value === '30'`, 60000);
    assert.deepEqual(await evaluate(`${KZ}.state.variations.images.map(image => image.filename)`), names);
    assert.equal((await jobs()).length, admitted, 'recall emitted no additional jobs');
    assert.deepEqual(errors, []);
    console.log(`PASS: ${visible}; ${admitted - 1} confirmed, one rejected sibling, ${count - admitted} unsent; recalled ${count} original targets and Steps=30; no page errors`);
  } catch (error) {
    await require('./failure-report.cjs').reportFailure(error, [async () => {
    const traffic = await Promise.all([...inspections].map(async ([requestId, request]) => {
      if (request.status >= 400) {
        try { request.body = await page.send('Network.getResponseBody', { requestId }); }
        catch (bodyError) { request.bodyError = bodyError.message; }
      }
      return request;
    }));
    fs.writeFileSync(`${evidence}/streamed-run-inspection-traffic.json`, JSON.stringify({ stage, traffic }, null, 2));
    }, () => diagnostics.report(error)]);
    console.error(`Streamed run failed at ${stage}:`, error);
    throw error;
  } finally {
    diagnostics.close();
    page.ws.removeEventListener('message', recordStart);
    await layoutHold?.restore();
    await fetch(`${fake}/__fixture/enqueue-gate`, { method: 'DELETE' });
    await activity({ releaseEnqueues: true }).finally(() => page.close());
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
