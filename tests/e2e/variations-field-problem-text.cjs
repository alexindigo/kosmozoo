const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { workPath } = require('./paths.cjs');
const { addParameter, settledCount, variationInvoker } = require('./variation-add-helpers.cjs');

const ENGINE = process.env.E2E_ENGINE ?? 'http://127.0.0.1:19910';
const FAKE = process.env.E2E_FAKE ?? 'http://127.0.0.1:19914';
const ANOTHER = process.env.E2E_FAKE2 ?? 'http://127.0.0.1:19911';
const STORE = `(await import('/store/instance.js')).appStore`;
const evidence = process.env.E2E_EVIDENCE ?? workPath('artifacts');
const names = ['field-problem-source-anchor.png', 'field-problem-second-image.png', 'field-problem-third-image.png'];
const ids = names.map(name => `fake:${name}`);
const sourceModel = 'qwen_image_2.1_int8_convrot.safetensors';
const sourceClip = 'synthetic_text_encoder_int8_convrot.safetensors';
const targetClip = 'synthetic_text_encoder_bf16.safetensors';
const row = '[data-enum-id="2.clip_name"]';
const reason = `${row} .vz-conflict-reason`;
const q = JSON.stringify;
const el = selector => `document.querySelector(${q(selector)})`;
const action = 'Choose an available value, install the required resource, or select another destination.';
const statement = `value ${q(sourceClip)} is not available on another; 2 available values are declared there. ${action}`;

async function fixture(host, clips, publish = []) {
  const response = await fetch(`${host}/api/object_info`, { signal: AbortSignal.timeout(5000) });
  assert(response.ok);
  const objectInfo = await response.json();
  objectInfo.UNETLoader.input.required.unet_name[0] = [sourceModel];
  objectInfo.CLIPLoader.input.required.clip_name[0] = clips;
  const update = await fetch(`${host}/__test/activity`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: q({ objectInfo, publish }), signal: AbortSignal.timeout(5000) });
  assert(update.ok, `fake fixture publication: ${await update.text()}`);
}

async function screenshot(cdp, name) {
  await cdp.evaluate(`(async()=>{
    await document.fonts.ready;
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  })()`);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidence, `${name}.png`), Buffer.from(data, 'base64'));
}

async function inspectConflict(cdp, expectedPrefix) {
  return cdp.evaluate(`(()=>{
    const reason=${el(reason)}, body=${el('.vz-body-scroll')}, text=reason.textContent.trim();
    const rect=reason.getBoundingClientRect(), scroll=body.getBoundingClientRect();
    const range=document.createRange();
    range.setStart(reason.firstChild,0); range.setEnd(reason.firstChild,${expectedPrefix.length});
    const start=range.getBoundingClientRect(), style=getComputedStyle(reason);
    const x=start.left+1, y=(start.top+start.bottom)/2;
    return { text, title:reason.title, heading:${el(`${row} .vz-parameter-name`)}.textContent.trim(),
      prefixVisible: style.visibility==='visible' && start.width>0 && start.left>=Math.max(0,rect.left,scroll.left)-1 &&
        start.right<=Math.min(innerWidth,rect.right,scroll.right)+1 && start.top>=Math.max(0,scroll.top)-1 &&
        start.bottom<=Math.min(innerHeight,scroll.bottom)+1 && document.elementFromPoint(x,y)===reason,
      width:innerWidth, height:innerHeight };
  })()`);
}

test('Variations conflict text uses the field scope while its hint retains the full problem', async t => {
  const graph = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: sourceModel } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: sourceClip } },
    '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'Synthetic fixture' } },
    '4': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['3', 0], seed: 42, steps: 25 } },
    '5': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'fixture' } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['7', 0] } },
    '7': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
  };
  await Promise.all([
    fixture(FAKE, [sourceClip], names.map(name => ({ name, fixture: 'bulk', width: 256, height: 320,
      color: [71, 104, 134, 255], graph }))),
    fixture(ANOTHER, ['synthetic_text_encoder_turbo_int8_convrot.safetensors', targetClip]),
  ]);
  const cdp = await CDP.launch(9374, { windowSize: '1440,900' });
  try {
    const errors = await collectPageErrors(cdp);
    await cdp.goto(`${ENGINE}/#fake#${encodeURIComponent(names[0])}`);
    await cdp.poll(`(async()=>{const state=${STORE}.state;return state.host()==='fake' && ${q(ids)}.every(id=>state.imageIdxById().has(id));})()`, 20000);
    fs.mkdirSync(evidence, { recursive: true });
    const invoke = variationInvoker(cdp, STORE);
    for (const bulk of [false, true]) for (const [width, height] of [[1440, 900], [600, 800]]) {
      const name = `${bulk ? 'several-images' : 'one-image'}-${width}x${height}`;
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await invoke('variations.open', bulk ? { ids, bulk: true } : { id: ids[0] });
      await addParameter(cdp, '2.clip_name');
      const select = '.vz-run-on-select';
      await cdp.poll(`!!${el(`${select} option[value="another"]`)}`);
      await cdp.evaluate(`(()=>{const select=${el(select)};select.value='another';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await settledCount(cdp, undefined, { and: `!!${el(reason)} && ${el(`${row} .vz-conflict-pick span`)}?.textContent===${q(targetClip)} && ${el('.vz-run')}.disabled` });
      await cdp.mouse('mouseMoved', 1, 1);
      await cdp.evaluate(`${el(reason)}.scrollIntoView({block:'nearest',inline:'center'})`);
      await screenshot(cdp, name);
      if (process.env.KZ_CAPTURE_REPEAT === '1') await screenshot(cdp, `${name}-repeat`);
      const prefix = bulk ? `1 of ${names.length} images: value ` : 'value ';
      await t.test(name, async () => {
        const observed = await inspectConflict(cdp, prefix);
        assert.deepEqual([observed.width, observed.height], [width, height]);
        assert(observed.text.startsWith(prefix), `visible conflict must begin with ${q(prefix)}, got ${q(observed.text)}`);
        assert(observed.prefixVisible, 'statement begins inside the unoccluded row and viewport');
        for (const filename of names) assert(!observed.text.includes(filename), `visible conflict repeats ${filename}`);
        const hint = observed.title.split('\n').slice(1).join('\n');
        assert.match(observed.heading, /clip_name/i);
        assert(hint.startsWith(`${names[0]}, `) && /clip_name/i.test(hint.slice(0, -statement.length)) &&
          hint.endsWith(`: ${statement}`), `hint must retain the full anchored field problem and action, got ${q(hint)}`);
        for (const other of names.slice(1)) assert(!hint.includes(other), `anchor-only problem hint includes ${other}`);
      });
      await cdp.clickAt('.vz-close');
      await cdp.poll(`!!${el('.vz-discard-confirm')}`);
      await cdp.clickAt('.vz-discard-confirm');
      await cdp.poll(`!${el('.vz-panel')}`);
    }
    assert.deepEqual(errors, [], 'no uncaught page errors');
  } finally {
    await cdp.close();
  }
});
