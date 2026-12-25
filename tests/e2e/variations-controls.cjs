const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount, variationInvoker } = require('./variation-add-helpers.cjs');

const ENGINE = process.env.E2E_ENGINE ?? 'http://127.0.0.1:19910';
const FAKE = process.env.E2E_FAKE ?? 'http://127.0.0.1:19914';
const DEST = process.env.E2E_FAKE2 ?? 'http://127.0.0.1:19911';
const STORE = `(await import('/store/instance.js')).appStore`;
const filename = 'misty-ridge.png';
const unmatchedFile = 'misty-ridge-turbo.png';
const model = 'flux1-dev.safetensors';
const unmatchedModel = 'flux1-dev-turbo.safetensors';
const replacement = 'flux1-dev-fp8.safetensors';
const samplers = ['euler', 'dpmpp_2m_sde', 'dpmpp_3m'];
const graph = {
  '4': { class_type: 'UNETLoader', inputs: { unet_name: model } },
  '5': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'dpmpp_2m' } },
  '7': { class_type: 'KSampler', inputs: { model: ['4', 0], sampler: ['5', 0], steps: 20, seed: 42 } },
  '8': { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'misty-ridge' } },
  '9': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['10', 0] } },
  '10': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
};
const row = '[data-param-key="7.steps"]';
const modelRow = '[data-enum-id="4.unet_name"]';
const samplerRow = '[data-enum-id="5.sampler_name"]';
const pick = row => `${row} .vz-conflict-pick`;
const selected = row => `${row} .vz-enum-picked .vz-enum-opt-name`;
const reset = `${row} .vz-parameter-reset`;
const remove = `${row} .vz-parameter-remove`;
const auto = '.vz-auto-resolve';
const conflict = '.vz-message-content .vz-readiness-error';
const seed = '[role="group"][aria-label="Seed"]';
const mode = label => `${seed} button[title="${label}"]`;
const q = JSON.stringify;
const el = selector => `document.querySelector(${q(selector)})`;
const exists = selector => `!!${el(selector)}`;
const text = selector => `${el(selector)}?.textContent`;
const frames = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))';

async function json(url, body) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000), ...(body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: q(body),
  }) });
  assert(res.ok, `${url}: ${res.status}`);
  if (!body) return res.json();
  await res.text();
}

async function fixture() {
  const source = await json(`${FAKE}/api/object_info`);
  const dest = structuredClone(source);
  source.UNETLoader.input.required.unet_name[0] = [model, unmatchedModel];
  dest.UNETLoader.input.required.unet_name[0] = [replacement];
  dest.KSamplerSelect.input.required.sampler_name[0] = samplers;
  await json(`${DEST}/__test/activity`, { objectInfo: dest });
  await json(`${FAKE}/__test/activity`, { objectInfo: source, publish: [
    { name: filename, fixture: 'flux-basic.png', graph, mtime: 2100000200 },
    { name: unmatchedFile, fixture: 'flux-basic.png', mtime: 2100000199, graph: {
      ...graph,
      '4': { class_type: 'UNETLoader', inputs: { unet_name: unmatchedModel } },
      '5': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    } },
  ] });
}

// Only the documented shared body scrolls horizontally, not the page. Pan to
// a track before checking visibility or capturing it at the smaller viewport.
async function reveal(cdp, right) {
  await cdp.evaluate(`(()=>{const body=document.querySelector('.vz-body-scroll');
    body.scrollLeft=${right ? 'body.scrollWidth' : '0'};
    document.querySelector('.vz-sidebar-body').scrollTop=0;
  })()`);
  await cdp.evaluate(frames);
}

async function shot(cdp, state, size) {
  if (process.env.E2E_CAPTURE !== '1') return;
  await cdp.mouse('mouseMoved', 1, 1);
  await cdp.evaluate('document.fonts.ready.then(() => true)');
  await cdp.evaluate(frames);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(process.env.E2E_EVIDENCE, `${state}-${size}.png`), Buffer.from(data, 'base64'));
}

const centerY = r => (r.top + r.bottom) / 2;
const inside = (r, clip) => r.width > 0 && r.height > 0 && r.left >= clip.left - 1 &&
  r.right <= clip.right + 1 && r.top >= clip.top - 1 && r.bottom <= clip.bottom + 1;
const overlap = (a, b) => a.left + 0.5 < b.right && a.right - 0.5 > b.left &&
  a.top + 0.5 < b.bottom && a.bottom - 0.5 > b.top;

async function layout(cdp, selectors) {
  return cdp.evaluate(`(()=>{const clip=document.querySelector('.vz-body-scroll').getBoundingClientRect();
    const rect=e=>e.getBoundingClientRect().toJSON();
    return { clip:{left:Math.max(0,clip.left),right:Math.min(innerWidth,clip.right),top:Math.max(0,clip.top),bottom:Math.min(innerHeight,clip.bottom)},
      viewport:[innerWidth,innerHeight], boxes:${q(selectors)}.map(s=>{const e=document.querySelector(s); if(!e) return null;
        const r=rect(e);const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        return {...r, hit:e.contains(hit), disabled:e.disabled, position:getComputedStyle(e).position};
      })};
  })()`);
}

async function geometry(cdp, size, selectors, inspect) {
  const { clip, viewport, boxes } = await layout(cdp, selectors);
  assert.equal(viewport.join('x'), size);
  for (const [i, box] of boxes.entries()) assert(box && inside(box, clip), `fully inside the body viewport: ${selectors[i]} ${q({ box, clip })}`);
  for (const [i, box] of boxes.entries()) for (const [j, peer] of boxes.slice(i + 1).entries()) {
    assert(!overlap(box, peer), `${selectors[i]} overlaps ${selectors[i + j + 1]}`);
  }
  for (const box of boxes) assert(!['fixed', 'absolute'].includes(box.position), 'controls are placed by their parent tracks');
  inspect(...boxes);
  console.log(`geometry ${size} ${selectors[0]}: ${boxes.map(({ left, top, width, height }) => [left, top, width, height].map(Math.round).join(',')).join(' / ')}`);
}

test('Variations controls in Chromium', async t => {
  await fixture();
  const cdp = await CDP.launch(Number(process.env.E2E_CDP_PORT ?? 9379), { windowSize: '1600,1000' });
  t.after(() => cdp.close());
  const errors = await collectPageErrors(cdp);
  t.after(() => assert.deepEqual(errors, [], 'no page exceptions'));
  const invoke = variationInvoker(cdp, STORE);
  await cdp.goto(ENGINE);
  await cdp.poll(`(async()=>${STORE}.state.images.some(image=>image.filename===${q(filename)}))()`, 20000);

  async function close() {
    if (!await cdp.evaluate(exists('.vz-panel'))) return;
    await cdp.clickAt('.vz-close');
    await cdp.poll(`!${el('.vz-panel')} || ${exists('.vz-discard-confirm')}`);
    if (await cdp.evaluate(exists('.vz-discard-confirm'))) await cdp.clickAt('.vz-discard-confirm');
    await cdp.poll(`!${el('.vz-panel')}`);
  }

  async function editor(fn, file = filename) {
    await invoke('variations.open', { id: `fake:${file}` });
    await cdp.poll(exists('.vz-panel'));
    try { await fn(); } finally { await close(); }
  }

  async function chooseAnother() {
    // The native popup is browser chrome; only the destination setup uses a
    // change event. Auto resolve itself is a real pointer click.
    await cdp.poll(exists('.vz-run-on-select option[value="another"]'));
    await cdp.evaluate(`(()=>{const s=${el('.vz-run-on-select')}; s.value='another'; s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  }
  const conflicts = n => `${text(conflict)}?.includes('${n} destination conflicts block Run on another')`;

  const expectMode = (label, disabled = false) => cdp.poll(`(()=>{
    const s=${el(seed)}, b=s&&[...s.querySelectorAll('button')];return b?.length===3 &&
      b.every(e=>e.disabled===${disabled} && e.getAttribute('aria-pressed')===String(e.title===${q(label)}));
  })()`);

  for (const [width, height] of [[1440, 900], [600, 800]]) {
    const size = `${width}x${height}`;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

    await t.test(`${size}: Reset sits beside Remove and restores the recorded row`, () => editor(async () => {
      await addParameter(cdp, '7.steps');
      await cdp.poll(exists(row));
      const canCheck = await cdp.evaluate(exists(reset));
      const current = `${row} .vz-parameter-current`;
      const baseline = await cdp.evaluate(text(current));
      const checkRow = disabled => geometry(cdp, size, [reset, remove, `${row} .vz-parameter-name`, current], (r, x) => {
        assert(r.right <= x.left && x.left - r.right <= r.width, 'Reset is immediately before Remove');
        assert(Math.abs(centerY(r) - centerY(x)) <= 1 && r.width === x.width && r.height === x.height, 'same-sized buttons share a centerline');
        assert((disabled || r.hit) && x.hit && r.disabled === disabled);
      });
      const capture = async (state, disabled) => {
        await settledCount(cdp);
        await reveal(cdp, false);
        if (canCheck) await checkRow(disabled);
        await shot(cdp, state, size);
      };
      await capture('reset-dimmed', true);
      await cdp.clickAt(`${row} .mode-switch button:last-child`);
      const input = `${row} .vz-value-field input`;
      await cdp.clickAt(input);
      await cdp.evaluate(`${el(input)}.select()`);
      await cdp.send('Input.insertText', { text: '21' });
      await cdp.poll(`${el(input)}.value === '21' && ${text(current)} !== ${q(baseline)}`);
      await capture('reset-enabled', false);
      assert(canCheck, 'Reset button is missing');
      assert.match(await cdp.evaluate(`${el(reset)}.title`), /^Reset .*steps/i);
      await cdp.clickAt(reset);
      await cdp.poll(`${el(reset)}?.disabled && ${el(row)}?.classList.contains('on') && ${text(current)} === ${q(baseline)} && !${el(input)}`);
      await cdp.clickAt(remove);
      await cdp.poll(`!${el(`${row}.on`)}`);
    }));

    await t.test(`${size}: Auto resolve is above the conflicts and applies a model counterpart and top sampler suggestion`, () => editor(async () => {
      await addParameter(cdp, '4.unet_name');
      await addParameter(cdp, '5.sampler_name');
      await chooseAnother();
      await settledCount(cdp, undefined, { and: `${conflicts(2)} && ${text(pick(modelRow))} === ${q(replacement)} && ${exists(pick(samplerRow))}` });
      const suggestions = await cdp.evaluate(`[...document.querySelectorAll(${q(pick(samplerRow))})].map(button => button.textContent)`);
      assert.deepEqual(suggestions, ['dpmpp_3m', 'dpmpp_2m_sde'], 'the sampler has two ranked choices');
      await reveal(cdp, true);
      await shot(cdp, 'auto-resolve', size);
      assert(await cdp.evaluate(exists(auto)), 'Auto resolve button is missing');
      assert.equal(await cdp.evaluate(text(auto)), 'Auto resolve');
      await geometry(cdp, size, [auto, conflict, '.vz-run'], (a, m, r) => {
        assert(a.hit && a.bottom <= m.top && m.bottom <= r.top, 'visible button, conflict text, and Run are ordered vertically');
        assert(m.top - a.bottom <= a.height && Math.abs(a.left - m.left) <= 1, 'button is directly above and aligned with the message');
      });
      await cdp.clickAt(auto);
      await settledCount(cdp, 1, { and: `!${el(auto)} && !${el(conflict)} && !${el('.vz-conflict-pick')} && !${el('.vz-run')}.disabled &&
        ${text(selected(modelRow))} === ${q(replacement)} && ${text(selected(samplerRow))} === ${q(suggestions[0])}` });
    }));

    await t.test(`${size}: Auto resolve is absent when the only conflict has no model counterpart`, () => editor(async () => {
      await addParameter(cdp, '4.unet_name');
      await chooseAnother();
      await settledCount(cdp, undefined, { and: `${conflicts(1)} && ${text(pick(modelRow))} === ${q(replacement)}` });
      assert.equal(await cdp.evaluate(exists(auto)), false, 'a manual-only model suggestion must not enable Auto resolve');
      assert.equal(await cdp.evaluate(text(`${modelRow} .vz-conflict-reason`)), 'No equivalent model on another, choose one');
      assert(await cdp.evaluate(`${el('.vz-run')}.disabled`), 'the unmatched model still blocks Run');
    }, unmatchedFile));

    await t.test(`${size}: Seed sits under Example, switches modes, and yields to an override`, () => editor(async () => {
      // Change a nonseed field so Example is visible in Keep and on the base.
      await addParameter(cdp, '7.steps');
      await cdp.clickAt(`${row} .mode-switch button:last-child`);
      const value = `${row} .vz-value-field input`;
      await cdp.clickAt(value);
      await cdp.evaluate(`${el(value)}.select()`);
      await cdp.send('Input.insertText', { text: '21' });
      await settledCount(cdp, undefined, { and: `!!${text('.vz-output-example')}` });
      await reveal(cdp, true);
      await shot(cdp, 'seed-keep', size);
      const hasSeed = await cdp.evaluate(exists(seed));
      const labels = ['Keep', 'Per run', 'Per job'];
      const checkSeed = disabled => geometry(cdp, size, [mode('Keep'), mode('Per run'), mode('Per job'), '.vz-seed-mode > span:first-child', '.vz-output-preview', '.vz-suffix', ...(disabled ? ['.vz-seed-hint'] : [])], (keep, run, job, label, example, suffix, hint) => {
        assert(suffix.bottom <= example.top && example.bottom <= keep.top && example.bottom <= label.top);
        assert(example.left <= label.left + 1 && example.right >= job.right - 1);
        assert(label.right <= keep.left && keep.right <= run.left && run.right <= job.left);
        assert([label, run, job].every(box => Math.abs(centerY(box) - centerY(keep)) <= 1));
        assert(disabled ? hint.top >= job.bottom : [keep, run, job].every(b => b.hit && !b.disabled));
      });
      if (hasSeed) {
        await expectMode('Keep');
        assert.deepEqual(await cdp.evaluate(`[...${el(seed)}.querySelectorAll('button')].map(b=>b.textContent)`), labels);
        await checkSeed(false);
        for (const [label, state] of [['Per run', 'seed-per-run'], ['Per job', 'seed-per-job']]) {
          await cdp.clickAt(mode(label));
          await expectMode(label);
          await settledCount(cdp);
          await reveal(cdp, true);
          await checkSeed(false);
          await shot(cdp, state, size);
        }
      }
      await addParameter(cdp, '7.seed');
      await settledCount(cdp, undefined, { and: exists('[data-param-key="7.seed"].on') });
      await reveal(cdp, true);
      if (hasSeed) {
        await expectMode('Per job', true);
        await checkSeed(true);
        const hint = await cdp.evaluate(`document.getElementById(${el(seed)}.getAttribute('aria-describedby'))?.textContent`);
        assert.match(hint, /seed override takes precedence/i);
      }
      await shot(cdp, 'seed-disabled', size);
      assert(hasSeed, 'Seed mode switch is missing');
      await cdp.clickAt('[data-param-key="7.seed"] .vz-parameter-remove');
      await expectMode('Per job');
      await cdp.clickAt(mode('Keep'));
      await expectMode('Keep');
    }));
  }
});
