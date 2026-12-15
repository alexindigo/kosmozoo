// Option branches whose ordinary suite callers do not select them.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter } = require('./variation-add-helpers.cjs');
const checkbox = require('./variations-checkbox.cjs');
const unseen = require('./unseen-items.cjs');
const judgments = require('./judgment-colors.cjs');
const KZ = '(await import("/store/instance.js")).appStore';

function adapterOptions(id) {
  if (id === 'parameter-removal') return { parameterId: '9.denoise' };
  if (id === 'unseen-native-capture' || id === 'judgment-native-capture') return { nativeViewport: true, captureFull: true };
  throw new Error(`Unknown qualification adapter: ${id}`);
}

async function prepareParameterRow(page, engine, parameterId) {
  await page.goto(engine + '/#fake');
  await page.poll(`(async()=>${KZ}.state.images.some(e=>e.id==='fake:flux-controlnet.png'))()`);
  await page.evaluate(`(async()=>${KZ}.handles.invoke('variations.open',{id:'fake:flux-controlnet.png'}))()`);
  await addParameter(page, parameterId);
}

function captureFullPage(page, evidence) {
  return async function capture(name, value) {
    const { cssContentSize } = await page.send('Page.getLayoutMetrics');
    const image = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 } });
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(evidence, name + '-full.png'), Buffer.from(image.data, 'base64'));
    if (value !== undefined) fs.writeFileSync(path.join(evidence, name + '-full.json'), JSON.stringify(value, null, 2));
  };
}

async function runAdapter(id, { page, engine, evidence, check = assertCheck }, ports = {}) {
  const options = adapterOptions(id);
  if (id === 'parameter-removal') {
    await (ports.prepareParameterRow ?? prepareParameterRow)(page, engine, options.parameterId);
    return (ports.checkbox ?? checkbox)({ cdp: page, check, ...options });
  }
  const captureFull = (ports.captureFullPage ?? captureFullPage)(page, evidence);
  if (id === 'judgment-native-capture') return (ports.judgments ?? judgments.run)({ page, engine, evidence, ...options, captureFull });
  return (ports.unseen ?? unseen.run)(page, { ...options, captureFull });
}

function assertCheck(name, ok, detail) {
  assert(ok, name + (detail ? ' ' + detail : ''));
  console.log('ok ' + name);
}

async function main(id, env = process.env, ports = {}) {
  adapterOptions(id); // Reject an unknown selector before acquiring a browser.
  const engine = env.E2E_ENGINE, evidence = env.E2E_EVIDENCE;
  assert(engine && evidence, 'E2E_ENGINE and E2E_EVIDENCE are required');
  const page = await (ports.launch ?? CDP.launch)(19456, { windowSize: '1600,1200' });
  try {
    const errors = await (ports.collectPageErrors ?? collectPageErrors)(page);
    await (ports.runAdapter ?? runAdapter)(id, { page, engine, evidence });
    assert.deepEqual(errors, [], 'zero uncaught page errors');
  } finally { await page.close(); }
}

module.exports = { adapterOptions, prepareParameterRow, captureFullPage, runAdapter, assertCheck, main };
if (require.main === module) main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
