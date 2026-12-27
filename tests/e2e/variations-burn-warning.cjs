const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { workPath } = require('./paths.cjs');
const { waitForInputPicker, waitForSelectedPreviews } = require('./image-picker-helpers.cjs');
const { addParameter, removeRecordedImage, settledCount, variationInvoker } = require('./variation-add-helpers.cjs');
const { observeVariationReplies } = require('./recipe-helpers.cjs');

const ENGINE = process.env.E2E_ENGINE ?? 'http://127.0.0.1:19910';
const FAKE = process.env.E2E_FAKE ?? 'http://127.0.0.1:19914';
const ANOTHER = process.env.E2E_FAKE2 ?? 'http://127.0.0.1:19911';
const STORE = `(await import('/store/instance.js')).appStore`;
const model = 'flux1-dev.safetensors', otherModel = 'burn-other.safetensors', seed = 42;
const sourceImage = 'burn-source.png', otherImage = 'burn-different-model.png', donorImage = 'burn-donor.png';
const output = (host, name) => `/api/collections/${host}/entries/${name}/bytes`;
const summary = '.vz-burn-summary', marker = '.vz-image-burn';
const target = '[data-image-kind="target"]', file = '[data-image-name="burn-local.png"]';
const donor = `[data-image-kind="reference"][data-image-name="${donorImage}"]`;
const q = JSON.stringify;

function published(name, unet_name, noise_seed, color, mtime) {
  return { name, fixture: 'flux-controlnet.png', width: 256, height: 320, color, mtime, graph: {
    '3': { class_type: 'RandomNoise', inputs: { noise_seed } },
    '9': { class_type: 'BasicScheduler', inputs: { steps: 20, denoise: 0.85, scheduler: 'simple' } },
    '43': { class_type: 'LoadImage', inputs: { image: 'ref.png' } },
    '44': { class_type: 'UNETLoader', inputs: { unet_name, weight_dtype: 'default' } },
    '45': { class_type: 'SaveImage', inputs: { images: ['43', 0], filename_prefix: name.slice(0, -4) } },
  } };
}

async function activity(host, body) {
  const response = await fetch(`${host}/__test/activity`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: q(body), signal: AbortSignal.timeout(5000) });
  assert(response.ok, `fixture publication on ${host}: ${await response.text()}`);
}

async function main() {
  const shared = await fetch(`${ENGINE}/shared/features/variations/burn-graph.mjs`, { signal: AbortSignal.timeout(5000) });
  assert.equal(shared.status, 200, 'the engine must serve the browser burn-graph import');
  await shared.text();
  const info = await (await fetch(`${FAKE}/api/object_info`, { signal: AbortSignal.timeout(5000) })).json();
  info.UNETLoader.input.required.unet_name[0].push(otherModel);
  await activity(FAKE, { objectInfo: info, publish: [published(sourceImage, model, seed, [74, 100, 142, 255], 2100000100),
    published(otherImage, otherModel, 73, [71, 104, 74, 255], 2100000101)] });
  await activity(ANOTHER, { publish: [published(donorImage, model, seed, [102, 82, 123, 255], 2100000102)] });

  const cdp = await CDP.launch(9374, { windowSize: '1600,1000' });
  const diagnostics = await observeVariationReplies(cdp);
  const invoke = variationInvoker(cdp, STORE);
  const text = selector => `document.querySelector(${q(selector)})?.textContent`;
  const red = (host, n) => `Made by ${model} on ${host} with seed ${seed}; this run uses the same model and host (same seed on ${n} ${n === 1 ? 'job' : 'jobs'}).`;
  const yellow = `Made by ${model} on an unknown host with seed ${seed}; running it on another may burn if another made it (same seed on 1 job).`;
  const redTotal = '2 of 2 jobs reuse the model and host that made their input. Results may come out burnt.';
  const redSingle = '1 of 1 job reuses the model and host that made its input. Results may come out burnt.';
  const redBulk = '1 of 2 jobs reuses the model and host that made its input. Results may come out burnt.';
  const yellowCount = '1 of 1 job reuses the model of an input from an unknown host. Results may come out burnt.';
  // The minimum-width case in variations-all-parameters.cjs scrolls the shared
  // modal body horizontally; reveal the Run column before measuring it.
  const sizes = [[1440, 900], [360, 640]];
  const resize = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  const layout = async (count, level) => {
    const anchors = [];
    for (const [width, height] of sizes) {
      await resize(width, height);
      const state = await cdp.evaluate(`(()=>{
        const find=s=>document.querySelector(s), r=e=>e.getBoundingClientRect().toJSON();
        const run=find('.vz-run'), warning=find(${q(summary)}), live=find('.vz-messages');
        run.scrollIntoView({block:'nearest',inline:'end'});
        const fixed=['.vz-run','.vz-count-group','.vz-prefix','.vz-suffix'].map(s=>r(find(s)));
        if(!warning)return {fixed};
        const s=getComputedStyle(warning), bounds=r(warning), viewport=r(find('.vz-body-scroll'));
        const color=document.createElement('span');
        color.style.color=${q(level === 'red' ? 'var(--negative)' : 'var(--warning)')};
        live.append(color);
        const wanted=getComputedStyle(color).color;
        color.remove();
        return {fixed,bounds,text:warning.textContent,tip:live.title,
          overflow:s.textOverflow==='ellipsis'||warning.scrollWidth>warning.clientWidth||warning.scrollHeight>warning.clientHeight,
          visible:bounds.width>0&&bounds.height>0&&bounds.left>=viewport.left&&bounds.right<=viewport.right&&bounds.top>=viewport.top&&bounds.bottom<=viewport.bottom,
           aboveRun:r(warning.parentElement).bottom===r(live).bottom&&bounds.bottom<=fixed[0].top,
           standalone:warning.parentElement.matches('.vz-job-warnings')&&warning.parentElement.parentElement===live&&!find('.vz-message-content').contains(warning)&&r(find('.vz-message-content')).bottom<=r(warning.parentElement).top,
          announcement:warning.closest('[role="status"]')===live&&live.getAttribute('aria-live')==='polite'&&live.getAttribute('aria-atomic')==='true',
          tone:s.color,wanted};
      })()`);
      if (count) {
        assert.equal(state.text, count);
        assert(!state.overflow, `${level} summary must not be clipped at ${width}px: ${JSON.stringify(state)}`);
         assert(state.visible && state.aboveRun && state.standalone, `${level} summary must be in the independent visible warning slot above Run at ${width}px: ${JSON.stringify(state)}`);
        assert(state.announcement && state.tip.includes(count), 'summary shares the existing status announcement and tooltip');
        assert.equal(state.tone, state.wanted, `${level} summary color at ${width}px`);
      } else assert.equal(state.text, undefined, 'no summary when no jobs are at risk');
      anchors.push(state.fixed);
    }
    await resize(...sizes[0]);
    await cdp.evaluate(`document.querySelector('.vz-body-scroll').scrollLeft=0`);
    return anchors;
  };
  const write = async (selector, value) => {
    await cdp.clickAt(selector);
    await cdp.evaluate(`document.querySelector(${q(selector)}).select()`);
    await cdp.send('Input.insertText', { text: value });
    assert.equal(await cdp.evaluate(`document.querySelector(${q(selector)}).value`), value);
  };
  const remove = selector => cdp.clickAt(`${selector} .vz-image-remove button`);
  const prepare = async () => {
    await addParameter(cdp, '9.steps');
    await cdp.clickAt('[data-param-key="9.steps"] .mode-switch button:last-child');
    await write('[data-param-key="9.steps"] .vz-value-field input', '21');
    await addParameter(cdp, '43.image');
    await removeRecordedImage(cdp, '43.image');
    await cdp.clickAt('.vz-current-image');
  };
  const range = async (row, from, to) => {
    await cdp.clickAt(`${row} .mode-switch button:first-child`);
    await write(`${row} input[aria-label$=" From"]`, from);
    await write(`${row} input[aria-label$=" To"]`, to);
    await write(`${row} .vz-row-inc-input`, '1');
  };
  const check = async (tile, level, detail, count, total) => {
    const badge = `${tile} ${marker}`;
    await settledCount(cdp, total, { and: `${text(summary)} === ${q(count)} && document.querySelector(${q(badge)})?.title === ${q(detail)}` });
    const state = await cdp.evaluate(`(()=>{
      const t=document.querySelector(${q(tile)}), b=t.querySelector(${q(marker)}), r=e=>e.getBoundingClientRect().toJSON();
      const message=document.querySelector(${q(summary)}), run=document.querySelector('.vz-run');
      const style=getComputedStyle(b);
      return {red:b.classList.contains('is-red'),role:b.getAttribute('role'),label:b.getAttribute('aria-label'),markers:document.querySelectorAll(${q(marker)}).length,
        background:style.backgroundColor,padding:style.padding,radius:style.borderRadius,
        enabled:!run.disabled,tip:message.closest('.vz-messages').title,tile:r(t),badge:r(b),triangle:r(b.querySelector('svg')),
        controls:[...t.querySelectorAll('.vz-image-remove button,.vz-image-rotate button,.vz-image-each')].map(r),
        run:r(run),summary:r(message)};
    })()`);
    assert.equal(state.red, level === 'red');
    assert.equal(state.role, 'img');
    assert.equal(state.label, detail);
    assert.equal(state.markers, 1);
    assert(state.enabled, 'a burn warning must not disable Run');
    assert(state.tip.includes(count), 'the full summary is available in the status tooltip');
    const { tile: box, badge: b, triangle, controls, run, summary: status } = state;
    const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    assert(b.left > box.left && b.left - box.left < 10 && b.top > box.top && b.top - box.top < 10 && b.right < box.right && b.bottom < box.bottom, JSON.stringify({ box, b }));
    assert.equal(state.background, 'rgba(0, 0, 0, 0)', 'the triangle must not sit on a backdrop');
    assert.equal(state.padding, '0px');
    assert.equal(state.radius, '0px');
    assert.deepEqual([b.width, b.height], [16, 16], 'the tooltip hit area is unchanged');
    assert.deepEqual([triangle.width, triangle.height], [13, 13]);
    assert(Math.abs(triangle.left + triangle.right - b.left - b.right) <= 1 &&
      Math.abs(triangle.top + triangle.bottom - b.top - b.bottom) <= 1, 'the triangle is centered in the tooltip hit area');
    assert(controls.length && controls.every(control => !overlap(b, control)), 'triangle is clear of remove, rotate and each');
    assert(status.width > 0 && status.height > 0 && !overlap(status, run), 'summary occupies its own Run-area space');
    console.log(`${level} ${count}`);
  };
  const shot = async level => {
    await waitForSelectedPreviews(cdp);
    await cdp.mouse('mouseMoved', 1, 1);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const directory = process.env.E2E_EVIDENCE ?? workPath('artifacts');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `burn-warning-${level}.png`), Buffer.from(data, 'base64'));
  };
  const close = async () => {
    await cdp.clickAt('.vz-close');
    await cdp.poll(`!document.querySelector('.vz-panel') || !!document.querySelector('.vz-discard-confirm')`);
    if (await cdp.evaluate(`!!document.querySelector('.vz-discard-confirm')`)) await cdp.clickAt('.vz-discard-confirm');
    await cdp.poll(`!document.querySelector('.vz-panel')`);
  };
  try {
    const errors = await collectPageErrors(cdp);
    await cdp.goto(ENGINE);
    await resize(...sizes[0]);
    await cdp.poll(`(async()=>${STORE}.state.images.some(image=>image.filename===${q(sourceImage)}))()`, 20000);
    await invoke('variations.open', { id: `fake:${sourceImage}` });
    await prepare();
    const steps = '[data-param-key="9.steps"]';
    await range(steps, '21', '22');
    await check(target, 'red', red('fake', 2), redTotal, 2);
    const fixed = await layout(redTotal, 'red');
    await shot('red');

    const seedRow = '[data-param-key="3.noise_seed"]';
    await cdp.clickAt(`${steps} .mode-switch button:last-child`);
    await write(`${steps} .vz-value-field input`, '21');
    await addParameter(cdp, '3.noise_seed');
    await range(seedRow, '42', '43');
    await check(target, 'red', red('fake', 1), redTotal, 2);
    assert.deepEqual(await layout(redTotal, 'red'), fixed, 'Run, count and naming do not move when the seed warning changes');

    await cdp.evaluate(`(()=>{const dst=document.querySelector('select.vz-run-on-select');dst.value='another';dst.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await settledCount(cdp, 2, { and: `document.querySelector('.vz-run-on .select-face')?.textContent==='Run on another' && !document.querySelector(${q(`${marker},${summary}`)})` });
    assert.deepEqual(await layout(), fixed, 'Run, count and naming do not move when the warning clears');
    await cdp.clickAt(`${seedRow} .vz-parameter-remove`);
    await remove(target);
    await cdp.evaluate(`(async()=>{const response=await fetch(${q(output('fake', sourceImage))});if(!response.ok)throw new Error('Missing fixture');
      const data=new DataTransfer(), input=document.querySelector('.vz-imgfilespick');
      data.items.add(new File([await response.arrayBuffer()], 'burn-local.png', {type:'image/png'}));input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await check(file, 'yellow', yellow, yellowCount, 1);
    await layout(yellowCount, 'yellow');
    await shot('yellow');
    await remove(file);

    await cdp.clickAt('.vz-input-trigger');
    await waitForInputPicker(cdp);
    await cdp.clickAt('.vz-input-tabs [role="tab"][id$="-tab-another"]');
    await cdp.clickAt('.vz-input-feeds [role="tab"][id$="-feed-output"]');
    await write('.vz-input-search', donorImage);
    const option = `.vz-input-option[data-input-name="${donorImage}"]`;
    await cdp.poll(`!!document.querySelector(${q(option)})`, 20000);
    await cdp.clickAt(option);
    await cdp.keyTrusted('Escape', { vk: 27 });
    await cdp.poll(`!document.querySelector('.vz-input-search')`);
    await check(donor, 'red', red('another', 1), redSingle, 1);

    await close();
    await cdp.poll(`(async()=>${STORE}.state.images.some(image=>image.filename===${q(otherImage)}))()`, 20000);
    await invoke('variations.open', { ids: [`fake:${sourceImage}`, `fake:${otherImage}`], bulk: true });
    await prepare();
    await addParameter(cdp, '44.unet_name');
    const modelRow = '[data-enum-id="44.unet_name"]';
    const matchingModel = `${modelRow} .vz-enum-opt:has(input) `;
    const modelOption = await cdp.evaluate(`[...document.querySelectorAll(${q(matchingModel)})].findIndex(option=>option.textContent.trim()===${q(model)})`);
    assert(modelOption >= 0, 'the bulk recipe offers the matching model');
    const pick = `${modelRow} .vz-enum-opt:nth-of-type(${modelOption + 1}) input`;
    assert.equal(await cdp.evaluate(`document.querySelector(${q(pick)})?.closest('label').textContent.trim()`), model);
    if (!await cdp.evaluate(`document.querySelector(${q(pick)}).checked`)) await cdp.clickAt(pick);
    await cdp.poll(`!!document.querySelector('${target} .vz-image-each')`);
    await check(target, 'red', red('fake', 1), redBulk, 2);
    assert.deepEqual(errors, [], 'no uncaught page errors');
  } catch (error) {
    await diagnostics.report(error);
    diagnostics.close();
    await cdp.close().catch(closeError => console.error('Chromium shutdown:', closeError.message, cdp.exit));
    throw error;
  }
  await cdp.close();
  console.log('PASS burn warning: exact text and counts, seed subset, host switch, File, generated reference, bulk, full red/yellow summary and fixed Run/count/naming at 1440 and 360, no page errors');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
