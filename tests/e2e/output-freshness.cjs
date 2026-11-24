// A real Jobs completion refreshes an already open default feed; the oracle
// samples the mounted card's decoded pixels, not its URL or listing alone.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const ENGINE = process.env.E2E_ENGINE, FAKE = process.env.E2E_FAKE, E = process.env.E2E_EVIDENCE;
const NAME = 'acropolis.png', ID = 'fake:' + NAME;
const KZ = `(await import('/store/instance.js')).appStore`;
const card = `.card[data-name="${NAME}"]`;
const readPixels = `(()=>{
  const img=document.querySelector(${JSON.stringify(card + ' .imgwrap img')});
  if(!img?.complete||img.naturalWidth!==96||img.naturalHeight!==64||!img.getClientRects().length)return null;
  const r=img.getBoundingClientRect();if(r.bottom<=0||r.top>=innerHeight||getComputedStyle(img).visibility!=='visible')return null;
  const c=document.createElement('canvas');c.width=c.height=1;
  const x=c.getContext('2d');x.drawImage(img,48,32,1,1,0,0,1,1);
  return [...x.getImageData(0,0,1,1).data];
})()`;
const control = async body => {
  const response = await fetch(FAKE + '/__test/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 200); await response.json();
};
const publication = (color, mtime) => ({ width: 96, height: 64, color: [...color, 255], mtime });

(async () => {
  assert(ENGINE && FAKE && E);
  const page = await CDP.launch(9421, { windowSize: '1400,1000' });
  const errors = await collectPageErrors(page);
  const evaluate = expression => page.evaluate(`(async()=>(${expression}))()`);
  const pixels = async color => {
    await page.poll(`JSON.stringify(${readPixels})===${JSON.stringify(JSON.stringify([...color, 255]))}`, 15000);
    return evaluate(readPixels);
  };
  const entry = () => evaluate(`JSON.parse(JSON.stringify(${KZ}.state.images.find(e=>e.id===${JSON.stringify(ID)})))`);
  const activity = () => evaluate(`JSON.parse(JSON.stringify(${KZ}.state.sourceActivity.fake))`);
  const shot = async phase => fs.writeFileSync(`${E}/${phase}.png`, Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const proof = {};
  try {
    const red = [201, 24, 32], green = [21, 203, 37], blue = [23, 40, 205];
    const seedInventory = await fetch(`${ENGINE}/api/collections/fake/entries`);
    assert.equal(seedInventory.status, 200);
    const remove = (await seedInventory.json()).map(entry => entry.name);
    await control({ reset: true, remove, running: ['replace-A'], publish: [{ name: NAME, ...publication(red, 2100010013) }] });
    const seed = await fetch(`${ENGINE}/api/collections/fake/entries/${NAME}/bytes`);
    assert.equal(seed.status, 200); await seed.arrayBuffer();
    await page.goto(ENGINE + '/#fake#' + NAME);
    proof.oldPixels = await pixels(red);
    await evaluate(`${KZ}.actions.hosts.patch('fake',{autoRefresh:true})`);
    assert.equal(await evaluate(`${KZ}.state.hosts.fake.autoRefresh`), true);
    await page.poll(`(async()=>${KZ}.state.sourceActivity.fake?.runningPromptId==='replace-A')()`, 15000);
    await page.poll(`(async()=>!!${KZ}.state.images.find(e=>e.id===${JSON.stringify(ID)})?.hash)()`, 15000);
    proof.old = await entry();
    await page.clickAt(card + ' .down');
    await page.poll(`!!document.querySelector('#statusStack button[aria-label="Undo down-vote"]')`, 10000);
    await page.poll(`!document.querySelector(${JSON.stringify(card)})`);
    assert.equal((await entry()).judgment.vote, 'down');
    assert(await evaluate(`${KZ}.state.judgmentPrefs.downvoteHides && !${KZ}.state.judgmentPrefs.revealThumbedDown && !location.search`));
    await shot('hidden-before');
    proof.url = await evaluate(`(window.__freshnessPage=crypto.randomUUID(), window.__freshnessPage)`);
    const initialTerminal = (await activity()).terminalRevision;
    await control({ running: ['replace-B'], finish: [{ id: 'replace-A', output: NAME, ...publication(green, 2100010014) }] });
    await page.poll(`(async()=>{const e=${KZ}.state.images.find(e=>e.id===${JSON.stringify(ID)});return e?.hash&&e.hash!==${JSON.stringify(proof.old.hash)};})()`, 15000);
    proof.replacement = await entry();
    proof.pixelsAfterFirstListing = await evaluate(readPixels);
    proof.replacementPixels = await pixels(green);
    assert.notEqual(proof.replacement.hash, proof.old.hash);
    assert.equal(proof.replacement.judgment?.vote ?? null, null);
    assert.equal(proof.replacement.arrivalSeq, proof.old.arrivalSeq);
    assert((await activity()).terminalRevision > initialTerminal);
    await shot('replacement-visible');

    // The same mounted URL must not retain its decoded pixels on the next
    // remap. Equal dimensions deliberately leave layout/readiness unchanged.
    const lastHash = proof.replacement.hash;
    await control({ finish: [{ id: 'replace-B', output: NAME, ...publication(blue, 2100010015) }] });
    await page.poll(`(async()=>{const hash=${KZ}.state.images.find(e=>e.id===${JSON.stringify(ID)})?.hash;
      return !!hash && hash!==${JSON.stringify(lastHash)};})()`, 15000);
    proof.next = await entry();
    proof.pixelsAfterNextListing = await evaluate(readPixels);
    proof.nextPixels = await pixels(blue);
    assert.equal(await evaluate('window.__freshnessPage'), proof.url, 'same document throughout');
    assert(await evaluate(`${KZ}.state.judgmentPrefs.downvoteHides && !${KZ}.state.judgmentPrefs.revealThumbedDown && !location.search`));
    assert.deepEqual(errors, []);
    await shot('mounted-replacement');
    console.log('PASS: default-hidden output reappeared with replacement pixels after automatic refresh; a second mounted replacement decoded different pixels at the same dimensions');
  } finally {
    proof.finalActivity = await activity().catch(() => null);
    proof.finalEntry = await entry().catch(() => null);
    proof.consumer = await evaluate(`(()=>{const card=document.querySelector(${JSON.stringify(card)}), img=card?.querySelector('img');
      return {cards:[...document.querySelectorAll('.card')].map(e=>e.dataset.name), bounds:img?.getBoundingClientRect().toJSON(),
        src:img?.currentSrc, decoded:img?.naturalWidth, visibility:img&&getComputedStyle(img).visibility};})()`).catch(() => null);
    fs.writeFileSync(`${E}/output-freshness-proof.json`, JSON.stringify({ ...proof, errors }, null, 2));
    await page.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
