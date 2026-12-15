const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP } = require('./cdp.cjs');
const { workPath } = require('./paths.cjs');
const { addParameter, removeRecordedImage, settledCount, variationInvoker } = require('./variation-add-helpers.cjs');

const group = '.vz-input-scaling';
const noticePattern = /^\d+ inputs? not scaled:/;
const hasNotice = `[...document.querySelectorAll('.vz-message-content > p')].some(row => ${noticePattern}.test(row.textContent))`;
const noticeFixture = 'input-scaling-timed.png';
const labels = ['Downscale to 1024', 'Upscale to 1024'];
const sizes = [[1440, 900], [600, 800]];
const scalingBox = i => `${group} label:nth-child(${i + 1}) input`;
const preferences = expected => `JSON.stringify([...document.querySelectorAll('${group} input')].map(e => e.checked)) === '${JSON.stringify(expected)}'`;
const ready = `!!document.querySelector('.vz-run:not(:disabled)')`;
const hasJobs = { test: 'Number(count) > 0' };
const anchorSelectors = ['.vz-right', '.vz-sidebar-body', '.vz-count-group', '.vz-time-value', '.vz-count-sub',
  '.vz-naming-group', '.vz-prefix', '.vz-suffix', '.vz-output-example', '.vz-seed-mode', '.vz-naming-feedback',
  '.vz-status-group', '.vz-messages', '.vz-job-warnings', '.vz-submission-slot', '.vz-submitting',
  group, '.vz-run-action', '.vz-run', '.vz-cancel-run'];
const upper = anchorSelectors.slice(2, anchorSelectors.indexOf('.vz-status-group'));

async function stableScreenshot(page) {
  const pixels = data => page.evaluate(`(async () => {
    const blob = new Blob([Uint8Array.from(atob(${JSON.stringify(data)}), c => c.charCodeAt(0))]);
    const image = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const bytes = ctx.getImageData(0, 0, image.width, image.height).data;
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].join(',');
  })()`);
  let previous;
  for (let i = 0; i < 8; i++) {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const current = await pixels(data);
    if (current === previous) return Buffer.from(data, 'base64');
    previous = current;
  }
  throw new Error('consecutive decoded screenshot frames did not stabilize');
}

function inputScalingPaths(env = process.env) {
  return {
    output: env.E2E_INPUT_SCALING_OUTPUT ?? workPath('evidence', 'input-scaling-capture'),
    baseDir: env.E2E_INPUT_SCALING_BASELINE ?? workPath('evidence', 'red-base', 'evidence', 'input-scaling-capture'),
  };
}

module.exports = async ({ ENGINE, KZ, check }) => {
  // Own browser profile: the ordinary Variations scenario keeps its original origin state.
  const page = await CDP.launch(19455, { windowSize: '1440,900' });
  const invoke = variationInvoker(page, KZ);
  const { output, baseDir } = inputScalingPaths();
  const capture = fs.existsSync(output);
  const fake = new URL(process.env.E2E_FAKE);
  const activity = new URL('/__test/activity', fake);
  let catalogueInstalled = false;
  const publishNoticeFixture = async () => {
    // This scenario models a host accepting both fixture workflows. Keep the
    // default input declarations and register their omitted node classes.
    const current = await fetch(new URL('/api/object_info', fake));
    assert(current.ok, `read fake catalogue: ${current.status}`);
    const objectInfo = { BasicGuider: {}, CLIPTextEncode: {}, ControlNetApplyAdvanced: {},
      ControlNetLoader: {}, SamplerCustomAdvanced: {}, VAEDecode: {}, ...await current.json() };
    // Give the stock workflow real history timing, so its ordinary timing warning
    // does not occupy the three-line status clamp ahead of the scaling warning.
    const id = 'input-scaling-timed', start = 1700000000000, duration = 10000;
    const response = await fetch(activity, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objectInfoByHost: { [fake.hostname]: objectInfo }, finish: [{ id, output: noticeFixture, fixture: 'flux-controlnet.png', messages: [
        ['execution_start', { prompt_id: id, timestamp: start }],
        ['execution_success', { prompt_id: id, timestamp: start + duration }],
      ] }] }),
    });
    assert(response.ok, `publish timed controlnet fixture: ${response.status}`);
    catalogueInstalled = true;
    await page.poll(`(async () => {
      const response = await fetch('/api/collections/fake/entries/${noticeFixture}/meta');
      return response.ok && (await response.json()).generationTimeMs === ${duration};
    })()`, 20000);
  };
  const open = async filename => {
    await page.poll(`(async()=>${KZ}.state.images.some(image => image.filename === ${JSON.stringify(filename)}))()`, 20000);
    await invoke('variations.open', { id: `fake:${filename}` });
    await addParameter(page, '9.denoise');
    if (filename === noticeFixture) {
      // Its recorded canny.png is already 1024px in the fake. Supply a real
      // 512px file through the browser picker. In this fake planning state the
      // consumer reports unknown dimensions; the planner is not intercepted.
      await addParameter(page, '43.image');
      await removeRecordedImage(page, '43.image');
      await page.evaluate(`(async () => {
        const bytes = await (await fetch('/api/collections/fake/entries/flux-basic.png/bytes')).blob();
        const image = await createImageBitmap(bytes);
        const canvas = new OffscreenCanvas(512, 512);
        canvas.getContext('2d').drawImage(image, 0, 0, 512, 512);
        const dt = new DataTransfer(), input = document.querySelector('.vz-imgfilespick');
        dt.items.add(new File([await canvas.convertToBlob()], '512px-input.png', { type: 'image/png' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await page.poll(`document.querySelector('[data-image-id="43.image"] [data-image-name="512px-input.png"] img')?.naturalWidth === 512`);
    }
    await settledCount(page, hasJobs, { and: ready });
  };
  const reset = async () => {
    // Real browser reload, not a new mount inside the old JS context.
    const before = (await page.send('Page.getFrameTree')).frameTree.frame.loaderId;
    await page.send('Page.reload');
    await page.poll(`performance.getEntriesByType('navigation')[0]?.type === 'reload' && document.readyState === 'complete' && !document.querySelector('.vz-panel')`, 20000);
    assert.notEqual((await page.send('Page.getFrameTree')).frameTree.frame.loaderId, before);
  };
  const choose = async dest => {
    await page.evaluate(`(() => {
      const select = document.querySelector('[aria-label="Run on"]');
      select.value = ${JSON.stringify(dest)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.poll(`document.querySelector('.vz-run-on .select-face')?.textContent === 'Run on ${dest}'`);
  };
  const set = async (index, expected) => {
    await page.clickAt(scalingBox(index));
    await page.poll(preferences(expected));
  };
  const measure = async (state, { expectControls = true, expectNotice = false, submitting = false, frames = true } = {}) => {
    const result = {};
    for (const [width, height] of sizes) {
      const size = `${width}x${height}`;
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await page.mouse('mouseMoved', 1, 1);
      const geometry = await page.evaluate(`(async () => {
        const find = s => document.querySelector(s);
        const rect = e => e?.getBoundingClientRect().toJSON() ?? null;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        // Match the narrow viewport's scroll position in both states. Run spans
        // the column; Cancel is narrower and centered, so it is not an anchor.
        find('.vz-status-group').scrollIntoView({ block: 'nearest', inline: 'end' });
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const anchors = Object.fromEntries(${JSON.stringify(anchorSelectors)}.map(s => [s, rect(find(s))]));
        const text = ['.vz-count', '.vz-time-value', '.vz-count-sub', '.vz-output-example', '.vz-job-warnings']
          .map(s => find(s)?.textContent ?? null);
        const rows = [...document.querySelectorAll('${group} label')].map(label => {
          const box = label.querySelector('input'), glyph = label.lastElementChild;
          const input = rect(box);
          return { label: rect(label), input, glyph: rect(glyph), text: label.textContent,
            fits: glyph.scrollWidth <= glyph.clientWidth, hit: document.elementFromPoint(input.left + input.width / 2, input.top + input.height / 2) === box };
        });
        const messages = find('.vz-message-content');
        const advisory = [...messages.children].find(row => ${noticePattern}.test(row.textContent));
        const style = getComputedStyle(messages);
        return { anchors, text, rows, disabled: [...document.querySelectorAll('${group} input')].some(e => e.disabled),
          columnGap: parseFloat(getComputedStyle(find('.vz-right')).rowGap),
          notice: advisory && { text: advisory.textContent, class: advisory.className, tag: advisory.tagName },
          presentation: [style.overflowY, style.webkitBoxOrient, style.webkitLineClamp, messages.tabIndex],
          statusTitle: messages.parentElement.title, viewport: [innerWidth, innerHeight] };
      })()`);
      const { anchors, rows, viewport } = geometry;
      const column = anchors['.vz-right'], status = anchors['.vz-status-group'], toggles = anchors[group];
      const action = anchors['.vz-run-action'] ?? anchors['.vz-run'] ?? anchors['.vz-cancel-run'];
      const slot = anchors['.vz-submission-slot'], spinner = anchors['.vz-submitting'];
      const inside = (outer, rect) => rect && rect.width > 0 && rect.height > 0 && rect.left >= outer.left &&
        rect.right <= outer.right && rect.top >= outer.top && rect.bottom <= outer.bottom;
      assert.deepEqual(viewport, [width, height]);
      assert(inside(column, action) && status.bottom <= action.top, `${size}: status above action inside the column`);
      if (expectControls) {
        assert.deepEqual(rows.map(row => row.text), labels, `${size}: scaling choices`);
        assert([status, slot, toggles].every(rect => inside(column, rect)) &&
          anchors['.vz-sidebar-body'].bottom <= status.top && status.bottom <= slot.top && slot.bottom <= toggles.top &&
          action.top - toggles.bottom === geometry.columnGap && action.bottom === column.bottom,
          `${size}: no overlaps; status, spinner slot, scaling row, anchored action`);
        assert.equal(!!spinner, submitting, `${size}: spinner exists only during submission`);
        if (submitting) assert(inside(slot, spinner), `${size}: spinner stays in its slot while toggles remain visible`);
        assert(!geometry.disabled, `${size}: toggles are enabled ${submitting ? 'during submission' : 'when idle'}`);
        let bottom = toggles.top;
        for (const { label, input, glyph, hit, fits } of rows) {
          assert(inside(toggles, label) && label.top >= bottom, `${size}: both labels fit in the toggle row without overlap`);
          assert(hit && fits && inside(label, input) && inside(label, glyph) && input.right < glyph.left,
            `${size}: checkbox and full label fit side by side and are actionable`);
          bottom = label.bottom;
        }
        assert.deepEqual(geometry.presentation, ['hidden', 'vertical', '3', -1],
          `${size}: ordinary clamped status (not a scroll region)`);
        assert.equal(!!geometry.notice, expectNotice, `${size}: notice is an ordinary message in the status list`);
        if (expectNotice) {
          assert.equal(geometry.notice.tag, 'P');
          assert.equal(geometry.notice.class, 'vz-field-help');
          assert.equal(geometry.notice.text, '4 inputs not scaled: dimensions unknown');
          assert(geometry.statusTitle.split('\n').includes(geometry.notice.text), `${size}: full advisory in status tooltip`);
        }
      }
      result[size] = { anchors, text: geometry.text, columnGap: geometry.columnGap };
      if (capture && frames) {
        fs.writeFileSync(`${output}/${state}-${size}.png`, await stableScreenshot(page));
      }
    }
    if (capture) fs.writeFileSync(`${output}/${state}.json`, JSON.stringify(result));
    return result;
  };
  const compareBase = (name, observed) => {
    if (!fs.existsSync(baseDir)) return;
    const base = JSON.parse(fs.readFileSync(`${baseDir}/${name}.json`, 'utf8'));
    for (const [size, { anchors, text }] of Object.entries(observed)) {
      const before = base[size].anchors;
      const shift = anchors[group].height + base[size].columnGap;
      for (const key of ['.vz-right', ...upper, '.vz-run', '.vz-cancel-run']) {
        assert.deepEqual(anchors[key], before[key], `${name} ${size}: ${key} stays anchored against baseline`);
      }
      for (const key of ['.vz-status-group', '.vz-messages', '.vz-job-warnings', '.vz-submitting']) {
        if (!before[key]) continue;
        const expected = { ...before[key] };
        for (const edge of ['y', 'top', 'bottom']) expected[edge] -= shift;
        assert.deepEqual(anchors[key], expected, `${name} ${size}: ${key} moves up by the toggle row plus one gap`);
      }
      assert.deepEqual(text, base[size].text, `${name} ${size}: count, estimate, example and job warnings are unchanged`);
    }
  };
  const duringSubmission = async callback => {
    await page.send('Fetch.enable', { patterns: [{ urlPattern: `${ENGINE}/api/features/variations/history/*/targets/*/run`, requestStage: 'Request' }] });
    try {
      await page.clickAt('.vz-run');
      await page.poll(`/Submitting 0 \\/ \\d+/.test(document.querySelector('.vz-submitting')?.textContent ?? '')`, 20000);
      await callback();
    } finally {
      await page.send('Fetch.disable');
    }
    await page.poll(`!document.querySelector('.vz-submitting')`, 20000);
  };
  try {
    await page.goto(`${ENGINE}/#fake`);
    await publishNoticeFixture();
    await open('flux-basic.png');
    if (capture && !await page.evaluate(`!!document.querySelector('${group}')`)) {
      // Retain comparable baseline frames, but still make the same regression fail below.
      await measure('off', { expectControls: false });
      await reset();
      await open(noticeFixture);
      await measure('notice-fixture-off', { expectControls: false });
      await reset();
      await open('flux-basic.png');
      await duringSubmission(() => measure('submitting', { expectControls: false, submitting: true, frames: false }));
    }
    assert(await page.evaluate(preferences([false, false])), 'both input scaling toggles are present and off by default');
    const off = await measure('off');
    compareBase('off', off);
    await set(0, [true, false]);
    await set(1, [true, true]);
    await settledCount(page, hasJobs, { and: ready });
    assert.deepEqual(await measure('on'), off, 'toggling scaling leaves the rest of the Run column unchanged');
    check('input scaling above Run, no overlap, unchanged column at 1440x900 and 600x800', true);

    await reset();
    await open('flux-basic.png');
    await page.poll(preferences([true, true]));
    await choose('another');
    await page.poll(preferences([false, false]));
    await set(1, [false, true]);
    await choose('fake');
    await page.poll(preferences([true, true]));
    await choose('another');
    await page.poll(preferences([false, true]));
    await reset();
    await open('flux-basic.png');
    await page.poll(preferences([true, true]));
    await choose('another');
    await page.poll(preferences([false, true]));
    check('input scaling preferences survive reloads and remain isolated by Run on destination', true);

    await reset();
    await open(noticeFixture);
    await settledCount(page, hasJobs, { and: `${ready} && ${hasNotice}` });
    const advised = await measure('notice', { expectNotice: true });
    compareBase('notice-fixture-off', advised);
    await set(0, [false, true]);
    await set(1, [false, false]);
    await settledCount(page, hasJobs, { and: `${ready} && !(${hasNotice})` });
    assert.deepEqual(advised, await measure('notice-fixture-off', { frames: false }), 'the real planning advisory does not move other controls or change the count/time');
    check('real input scaling advisory uses the ordinary clamped status and full tooltip at both sizes', true);

    await reset();
    await open('flux-basic.png');
    await duringSubmission(async () => {
      const submitting = await measure('submitting', { submitting: true, frames: false });
      compareBase('submitting', submitting);
      for (const [size, { anchors }] of Object.entries(submitting)) {
        for (const key of [group, '.vz-submission-slot', '.vz-run-action']) {
          assert.deepEqual(anchors[key], off[size].anchors[key], `${size}: ${key} does not shift on submission`);
        }
      }
      await set(0, [true, false]);
    });
    await reset();
    await open('flux-basic.png');
    await page.poll(preferences([true, false]));
    check('toggles stay fixed and actionable while the spinner is visible; edits persist', true);
  } finally {
    await page.close();
    if (catalogueInstalled) {
      const response = await fetch(activity, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ objectInfoByHost: {} }),
      });
      assert(response.ok, `restore fake catalogue: ${response.status}`);
    }
  }
};

module.exports.inputScalingPaths = inputScalingPaths;

if (require.main === module) {
  let passes = 0;
  module.exports({
    ENGINE: process.env.E2E_ENGINE ?? 'http://127.0.0.1:18260',
    KZ: '(await import("/store/instance.js")).appStore',
    check(name, ok) {
      assert(ok, name);
      passes++;
      console.log(`[PASS] ${name}`);
    },
  }).then(() => console.log(`${passes} passed, 0 failed`), error => {
    console.error(`[FAIL] ${error.stack ?? error}`);
    console.error(`${passes} passed, 1 failed`);
    process.exitCode = 1;
  });
}
