const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { workPath } = require('./paths.cjs');
const { addParameter, settledCount, variationInvoker } = require('./variation-add-helpers.cjs');
const { observeVariationReplies } = require('./recipe-helpers.cjs');

const ENGINE = process.env.E2E_ENGINE ?? 'http://127.0.0.1:19910';
const FAKE = process.env.E2E_FAKE ?? 'http://127.0.0.1:19914';
const ANOTHER = process.env.E2E_FAKE2 ?? 'http://127.0.0.1:19911';
const STORE = `(await import('/store/instance.js')).appStore`;
const evidence = process.env.E2E_EVIDENCE ?? workPath('artifacts');
const q = JSON.stringify;
const el = selector => `document.querySelector(${q(selector)})`;
const text = selector => `${el(selector)}?.textContent.trim()`;

const image = 'model-counterparts-source.png';
const imageId = `fake:${image}`;
const source = 'qwen_image_2.1_int8_convrot.safetensors';
const turbo = 'qwen_image_2.1_turbo_bf16.safetensors';
const sourceClip = 'synthetic_text_encoder_int8_convrot.safetensors';
const targetClip = 'synthetic_text_encoder_bf16.safetensors';
const clipVariant = 'synthetic_text_encoder_turbo_int8_convrot.safetensors';
const modelRow = '[data-enum-id="1.unet_name"]', clipRow = '[data-enum-id="2.clip_name"]';
const auto = '.vz-auto-resolve', run = '.vz-run', reason = `${modelRow} .vz-conflict-reason`;
const suggestion = `${modelRow} .vz-conflict-pick`, warning = '.vz-burn-summary';
const feedback = '.vz-message-content .vz-readiness-error';
const picked = row => `${row} .vz-enum-picked .vz-enum-opt-name`;
const unmatchedText = 'No equivalent model on another, choose one';
const warningText = `${turbo} is intended for 8 steps; this job runs 25 steps.`;

async function fixture(host, unets, clips, publish = []) {
  const response = await fetch(`${host}/api/object_info`, { signal: AbortSignal.timeout(5000) });
  assert(response.ok);
  const objectInfo = await response.json();
  objectInfo.UNETLoader.input.required.unet_name[0] = unets;
  objectInfo.CLIPLoader.input.required.clip_name[0] = clips;
  objectInfo.VAELoader = { input: { required: { vae_name: [['fixture-vae.safetensors'], {}] } },
    output: ['VAE'], output_name: ['VAE'], output_is_list: [false], category: 'loaders' };
  objectInfo.VAEDecode = { input: { required: { samples: ['LATENT', {}], vae: ['VAE', {}] } },
    output: ['IMAGE'], output_name: ['IMAGE'], output_is_list: [false], category: 'latent' };
  const update = await fetch(`${host}/__test/activity`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: q({ objectInfo, publish }), signal: AbortSignal.timeout(5000) });
  assert(update.ok, `fake fixture publication: ${await update.text()}`);
}

async function open(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await variationInvoker(cdp, STORE)('variations.open', { id: imageId });
  await addParameter(cdp, '1.unet_name');
  await addParameter(cdp, '2.clip_name');
  // Keep the native browser option popup out of the test; Auto resolve and
  // the user's manual choice below go through actual pointer hit-testing.
  await cdp.poll(`!!${el('.vz-run-on-select option[value="another"]')}`);
  await cdp.evaluate(`(()=>{const select=${el('.vz-run-on-select')};select.value='another';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await settledCount(cdp, undefined, { and: `!!${el(auto)} && !!${el(`${clipRow}.vz-conflict`)} && ${text(suggestion)} === ${q(turbo)}` });
  assert(await cdp.evaluate(`${el(run)}.disabled`), 'both conflicts block Run');
  await cdp.clickAt(auto);
  await settledCount(cdp, undefined, { and: `!${el(auto)} && !${el(`${clipRow}.vz-conflict`)}` });
}

async function reveal(cdp, selector, inline) {
  // At narrow widths, the existing body viewport scrolls between columns.
  await cdp.evaluate(`(async()=>{
    ${el(selector)}.scrollIntoView({block:'nearest',inline:${q(inline)}});
    await document.fonts.ready;
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  })()`);
}

async function screenshot(cdp, name) {
  await cdp.mouse('mouseMoved', 1, 1);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, `${name}.png`), Buffer.from(data, 'base64'));
}

async function geometry(cdp, kind, size) {
  const layout = await cdp.evaluate(`(()=>{
    const rect=element=>element.getBoundingClientRect().toJSON(), box=selector=>rect(document.querySelector(selector));
    const rangeBox=element=>{const range=document.createRange();range.selectNodeContents(element);return range.getBoundingClientRect().toJSON()};
    const viewport={left:0,top:0,right:innerWidth,bottom:innerHeight};
    const body=box('.vz-body-scroll'), run=box('.vz-run'), status=box('.vz-messages');
    const count=box('.vz-count-group'), prefix=box('.vz-prefix'), suffix=box('.vz-suffix');
    const base={viewport,body,run,status,count,prefix,suffix};
    if (${q(kind)}==='conflict') {
      const label=${el(reason)}, pick=${el(suggestion)};
      return {...base,row:box(${q(modelRow)}),header:box(${q(`${modelRow} .vz-parameter-heading`)}),
        label:rect(label),labelText:rangeBox(label),suggestion:rect(pick),suggestionText:rangeBox(pick.querySelector('span')),
        whiteSpace:getComputedStyle(label).whiteSpace,feedback:box(${q(feedback)})};
    }
    const item=${el(warning)}, live=item.closest('.vz-messages'), messages=live.querySelector('.vz-message-content');
    const reference=document.createElement('span');reference.style.color='var(--warning)';live.append(reference);
    const yellow=getComputedStyle(reference).color;reference.remove();
    return {...base,item:rect(item),itemText:rangeBox(item),slot:rect(item.parentElement),messages:rect(messages),
      sharedSlot:item.parentElement.matches('.vz-job-warnings')&&item.parentElement.parentElement===live&&
        getComputedStyle(item.parentElement).gridRowStart==='2'&& live.getAttribute('role')==='status'&&
        live.getAttribute('aria-live')==='polite'&&live.title.includes(item.textContent),
      color:getComputedStyle(item).color,yellow};
  })()`);
  const { viewport, body, run, status, count, prefix, suffix } = layout;
  const contains = (outer, inner) => inner.width > 0 && inner.height > 0 &&
    ['left','top'].every(edge => outer[edge] <= inner[edge] + 1) && ['right','bottom'].every(edge => outer[edge] >= inner[edge] - 1);
  const disjoint = (a, b) => a.bottom <= b.top + 1 || b.bottom <= a.top + 1 || a.right <= b.left + 1 || b.right <= a.left + 1;
  const check = (contract, valid) => assert(valid, `${size} ${contract}: ${q(layout)}`);
  check('status is separate and above Run', status.bottom <= run.top);
  check('count and naming inputs do not overlap status or Run', [count, prefix, suffix].every(box => disjoint(box, status) && disjoint(box, run)));
  if (kind === 'conflict') {
    const { row, header, label, labelText, suggestion, suggestionText, whiteSpace, feedback } = layout;
    check('label text fits on one line inside the row and viewport', whiteSpace === 'nowrap' && contains(row, label) && contains(label, labelText) && contains(viewport, labelText) && contains(body, labelText));
    check('heading, label and manual suggestion are vertically separate', header.bottom <= label.top && label.bottom <= suggestion.top && contains(row, suggestion) && contains(body, suggestion));
    check('manual suggestion text is padded', suggestionText.left - suggestion.left >= 8 && suggestion.right - suggestionText.right >= 8 &&
      Math.abs(suggestionText.left - suggestion.left - (suggestion.right - suggestionText.right)) <= 1);
    check('row and conflict count stay clear of Run', contains(status, feedback) && disjoint(row, status) && disjoint(row, run));
  } else {
    const { item, itemText, slot, messages, sharedSlot, color, yellow } = layout;
    check('status and Run are visible in the Run column', [status, run].every(box => contains(body, box) && contains(viewport, box)));
    check('step warning uses the yellow burn-summary slot of the existing live status', sharedSlot && color === yellow &&
      contains(status, slot) && contains(slot, item) && Math.abs(item.left - status.left) <= 1);
    check('advisory copy is visible and does not overlap the message, count, naming or Run', contains(item, itemText) &&
      contains(viewport, itemText) && contains(body, itemText) && messages.bottom <= item.top &&
      [count, prefix, suffix, run].every(box => disjoint(box, item)));
  }
  fs.writeFileSync(path.join(evidence, `${kind}-${size}.json`), q(layout, null, 2));
}

test('Variations model counterparts on two fake hosts', async t => {
  await Promise.all([
    fixture(FAKE, [source], [sourceClip], [{ name: image, fixture: 'bulk', width: 256, height: 320,
      color: [71, 104, 134, 255], graph: {
        '1': { class_type: 'UNETLoader', inputs: { unet_name: source } },
        '2': { class_type: 'CLIPLoader', inputs: { clip_name: sourceClip } },
        '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'Synthetic fixture' } },
        '4': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['3', 0], seed: 42, steps: 25 } },
        '5': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'fixture' } },
        '6': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['7', 0] } },
        '7': { class_type: 'VAELoader', inputs: { vae_name: 'fixture-vae.safetensors' } },
      } }]),
    fixture(ANOTHER, [turbo], [clipVariant, targetClip]),
  ]);
  const cdp = await CDP.launch(9374, { windowSize: '1440,900' });
  const replies = await observeVariationReplies(cdp);
  try {
    const errors = await collectPageErrors(cdp);
    // Start at the published entry, not whichever tracked image tops the feed.
    await cdp.goto(`${ENGINE}/#fake#${encodeURIComponent(image)}`);
    await cdp.poll(`(async()=>${STORE}.state.host()==='fake' && ${STORE}.state.imageIdxById().has(${q(imageId)}))()`, 20000);
    for (const [width, height] of [[1440, 900], [600, 800]]) {
      const size = `${width}x${height}`;
      await open(cdp, width, height);
      await reveal(cdp, modelRow, 'nearest');
      await screenshot(cdp, `conflict-${size}`);
      await t.test(`${size}: Auto resolve applies the counterpart and leaves the other model for a manual choice`, async () => {
        assert.equal(await cdp.evaluate(text(reason)), unmatchedText, 'Auto resolve must leave the unmatched model labelled');
        assert.equal(await cdp.evaluate(text(picked(clipRow))), targetClip, 'the equivalent encoder beats the variant');
        assert.equal(await cdp.evaluate(text(suggestion)), turbo, 'manual model suggestion remains available');
        assert.match(await cdp.evaluate(text(feedback)), /1 destination conflicts block Run on another/);
        assert(await cdp.evaluate(`${el(run)}.disabled && !${el(warning)}`), 'the unresolved model blocks the job, not an advisory');
        await geometry(cdp, 'conflict', size);
        const details = await cdp.evaluate(`Array.from(document.querySelectorAll(${q(`${modelRow} .vz-readiness-error`)}), p => ({ code: p.dataset.problemCode, text: p.textContent }))`);
        assert.equal(details.length, 1, `one validation detail for the conflicting field: ${q(details)}`);
        assert.match(details[0].text, /is not one of 1 options on another\./);
      });
      // On the base tree Auto resolve already picked Turbo. Use that same
      // final model for the independent warning check and before/after frames.
      if (await cdp.evaluate(`!!${el(suggestion)}`)) await cdp.clickAt(suggestion);
      await settledCount(cdp, 1, { and: `!${el(run)}.disabled && !${el(reason)} && ${text(picked(modelRow))}===${q(turbo)}` });
      await reveal(cdp, run, 'end');
      await screenshot(cdp, `step-warning-${size}`);
      fs.writeFileSync(path.join(evidence, `step-warning-${size}-transport.json`), JSON.stringify({
        replies: await replies.snapshot(),
        visible: await cdp.evaluate(`({messages:${text('.vz-messages')},count:${text('.vz-count')},disabled:${el(run)}.disabled})`),
      }, null, 2));
      await t.test(`${size}: the admitted Turbo job shows a step advisory in the burn slot`, async () => {
        assert.equal(await cdp.evaluate(text(warning)), warningText, 'the final 25-step Turbo job must warn');
        assert(await cdp.evaluate(`!${el(run)}.disabled && !${el('.vz-image-burn')}`), 'advisory does not block Run or add a tile badge');
        await geometry(cdp, 'step-warning', size);
      });
      // End the dirty session before opening the same image at the next size.
      await cdp.clickAt('.vz-close');
      await cdp.poll(`!!${el('.vz-discard-confirm')}`);
      await cdp.clickAt('.vz-discard-confirm');
      await cdp.poll(`!${el('.vz-panel')}`);
    }
    assert.deepEqual(errors, [], 'no uncaught page errors');
  } finally {
    replies.close();
    await cdp.close();
  }
});
