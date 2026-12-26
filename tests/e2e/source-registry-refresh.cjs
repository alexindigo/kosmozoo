// Drive the real Refresh control; a decoded new card, not HTTP alone, is the gate.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors, sleep } = require('./cdp.cjs');
const { observeSources } = require('./source-traffic.cjs');
const engine = 'http://127.0.0.1:19671';
const fake = 'http://127.0.0.1:19672';
const stalled = 'http://127.0.0.1:19673';
const cold = 'http://127.0.0.1:19674';
const evidence = process.env.E2E_EVIDENCE;
const baseline = process.env.KZ_BROWSER_TREE === 'baseline';
const deadline = 10000;
const checkMs = 4000;
const round = ms => Math.round(ms * 10) / 10;
const card = name => `(()=>{const i=document.querySelector('.card:not(.card--probe)[data-name="${name}"] img');
  if(!i?.complete||!i.naturalWidth)return false;const r=i.getBoundingClientRect();
  return r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight})()`;
// The feed intentionally preserves the user's old scroll anchor when a new
// result is inserted above it. Scroll to the published result without navigating.
const newCard = `(()=>{if(${card('registry-refresh.png')})return true;
  document.querySelector('.card:not(.card--probe)[data-name="registry-refresh.png"]')?.scrollIntoView({block:'start',behavior:'instant'});
  return false})()`;
// Old rows had no data-source hook or textual status; their shared name element identifies them.
const row = name => `[...document.querySelectorAll('#hostList .hostpick')].find(r=>r.querySelector('.hname').textContent==='${name}')`;
const text = name => `(${row(name)})?.querySelector('.hstatus')?.textContent`;

async function request(url, body) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), ...(body === undefined ? {} : {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' },
  }) });
  assert(r.ok, `${url}: HTTP ${r.status}`);
  return r.json();
}
const gate = (host, mode) => request(host + '/__gate', mode);
async function until(read, message, ms = checkMs) {
  const limit = performance.now() + ms;
  do { const value = await read(); if (value) return value; await sleep(24); } while (performance.now() < limit);
  throw new Error(message);
}

async function run() {
  const page = await CDP.launch(19675, { windowSize: '1500,980' });
  const errors = await collectPageErrors(page), traffic = await observeSources(page);
  let passed = 0, failed = 0;
  const check = (ok, message, detail) => { ok ? passed++ : failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${message}`, JSON.stringify(detail)); };
  const open = async () => {
    if (await page.evaluate("document.querySelector('#hostDrop').hidden")) await page.clickAt('#hostBtn');
    await page.poll("!document.querySelector('#hostDrop').hidden");
  };
  const viewport = (width, height) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const capture = async (name) => {
    const rasterize = () => page.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const png = shot => Buffer.from(shot.data, 'base64');
    // Stable consecutive capture check; the VM review also compares decoded baseline/candidate pixels.
    let previous;
    const bytes = await until(async () => {
      const next = png(await rasterize()), stable = previous?.equals(next);
      previous = next;
      return stable && next;
    }, `unstable screenshot ${name}`, 1800);
    fs.writeFileSync(`${evidence}/${name}.png`, bytes);
    const geo = await page.evaluate(`(()=>{const box=e=>{const r=e.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom]};
      const btn=document.querySelector('#hostBtn'),drop=document.querySelector('#hostDrop');
      return {viewport:[innerWidth,innerHeight],trigger:box(btn),chevron:box(btn.querySelector('svg, .chev')),
        popup:box(drop),focus:document.activeElement.id, rows:[...drop.querySelectorAll('.hostpick')].map(r=>{
        const name=r.querySelector('.hname'),status=r.querySelector('.hstatus'),a=r.querySelector('.haddr');
        return {name:name.textContent,row:box(r),address:box(a),text:status?.textContent,status:status&&box(status),
          icon:box(r.querySelector('.hdot')),control:box(r.querySelector('button'))}})}})()`);
    fs.writeFileSync(`${evidence}/${name}.json`, JSON.stringify(geo, null, 2));
  };
  try {
    await viewport(1440, 900);
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__registryDocument = crypto.randomUUID()' });
    await page.goto(engine + '/#Healthy#flux-basic.png');
    await page.poll(card('flux-basic.png'), 15000);
    const document = await page.evaluate('window.__registryDocument');
    // Native stream is part of the production app, not emulated by this test.
    await until(() => traffic.frames.length && traffic.streams().length === 1, 'missing native source stream');
    await open();
    await page.poll(`(${row('Stalled')})?.querySelector('.hdot')?.matches(':not(.off):not(.unknown):not(.stale)')`);
    // Settle the legacy startup GET as well, so the held request belongs to Refresh.
    await until(() => traffic.requests.filter(r => r.url === engine + '/api/collections' && r.method === 'GET')
      .every(r => traffic.responses.some(s => s.id === r.id && s.status === 200)), 'initial collections GET not settled');
    await page.clickAt('#hostBtn');
    const armed = await gate(stalled, 'hold');
    assert.equal(await page.evaluate(card('registry-refresh.png')), false);
    await request(fake + '/__test/activity', { publish: [{ name: 'registry-refresh.png', fixture: 'flux-basic.png', mtime: 2000000001 }] });
    const t = performance.now();
    await page.clickAt('#refreshBtn');
    await until(async () => { const g = await gate(stalled); return g.started > armed.started && g.pending; }, 'Refresh did not reach stalled stats');
    const heldAt = performance.now();
    const didRender = await until(() => page.evaluate(newCard), 'new card not rendered promptly').catch(() => false);
    const peek = await gate(stalled);
    const within = performance.now() - t;
    let eventual = within;
    if (!didRender) {
      try { await page.poll(newCard, 15000); eventual = performance.now() - t; }
      catch (error) {
        await require('./failure-report.cjs').reportFailure(error, [async () => {
        console.error('feed diagnostics', JSON.stringify({
          cards: await page.evaluate(`[...document.querySelectorAll('.card[data-name]')].map(c=>({name:c.dataset.name,top:c.getBoundingClientRect().top,loaded:c.querySelector('img')?.naturalWidth}))`),
          requests: traffic.requests.slice(-18).map(r => [r.method, r.url.replace(engine, ''), traffic.responses.find(s => s.id === r.id)?.status]),
          assetsContains: JSON.stringify(await request(fake + '/api/assets_plus/output/list')).includes('registry-refresh.png'),
        }));
        }]);
        throw error;
      }
    }
    check(didRender && within < checkMs && peek.mode === 'hold' && peek.pending > 0,
      'healthy feed refresh renders during independently held stats', {
        refreshToHeldMs: round(heldAt - t), refreshToDecodedCardMs: round(eventual),
        decodedAtPromptCheck: didRender, checkElapsedMs: round(within), heldRequestsAtCheck: peek.pending,
      });

    await open();
    if (baseline) await page.poll(`(${row('Stalled')})?.querySelector('.hdot.off')`, 15000);
    else await page.poll(`${text('Stalled')}?.includes('Stale')`, deadline + 2000);
    const outage = await page.evaluate(`${text('Stalled')} ?? 'legacy offline dot'`);
    if (!baseline && evidence) await capture('stale-after-deadline');
    const recovery = performance.now();
    // Leave the same document open; click Refresh again after making the fake healthy.
    await gate(stalled, 'ready');
    await page.clickAt('#refreshBtn');
    await open();
    await page.poll(`(${row('Stalled')})?.querySelector('.hdot')?.matches(':not(.off):not(.unknown):not(.stale)')`);
    assert.equal(await page.evaluate('window.__registryDocument'), document);
    assert.equal(traffic.streams().length, 1);
    assert.equal(await page.evaluate(`(${row('Healthy')})?.classList.contains('current')`), true);
    check(true, 'rendered source recovers without navigation, stream reconnect or switching the selected feed', {
      releaseToRecoveredRowMs: round(performance.now() - recovery), before: outage,
    });

    if (evidence) {
      // Reference and candidate have the same fixture, source names and selected feed.
      // Legacy has only off dots; the candidate independently holds Cold while Stalled fails.
      await gate(stalled, 'fail');
      await gate(cold, baseline ? 'fail' : 'hold');
      await page.clickAt('#refreshBtn');
      await open();
      await page.poll(baseline ? `(${row('Stalled')})?.querySelector('.hdot.off')` : `${text('Stalled')}?.includes('Stale')`);
      await request(engine + '/api/collections', { name: 'Cold', address: '127.0.0.1:19674' });
      await page.poll(baseline ? `(${row('Cold')})?.querySelector('.hdot.off')` : `${text('Cold')}==='Unknown'`);
      for (const [w, h] of [[1440, 900], [600, 800]]) {
        await viewport(w, h);
        // Use the established selected fixture as the shared visual reference
        // after the independent new-output timing measurement above.
        await page.evaluate("document.querySelector('.card:not(.card--probe)[data-name=\"flux-basic.png\"]')?.scrollIntoView({block:'start',behavior:'instant'})");
        await page.poll(card('flux-basic.png'), 2500);
        await page.evaluate('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))');
        if (!baseline) {
          assert.equal(await page.evaluate(text('Cold')), 'Unknown');
          assert.match(await page.evaluate(text('Stalled')), /Stale/);
        }
        await capture(`picker-${w}x${h}`);
      }
      if (!baseline) {
        await page.poll(`${text('Cold')}==='Unknown / Stale'`, deadline + 2000);
        await capture('cold-deadline-600x800');
        await gate(cold, 'fail');
        await page.clickAt('#refreshBtn');
        await open();
        await page.poll(`${text('Cold')}==='Offline'`, deadline + 2000);
        await capture('offline-600x800');
      }
      check(true, 'status screenshot scenario', { baseline, sizes: ['1440x900', '600x800'] });
    }
    assert.deepEqual(errors, []);
    console.log(`${passed} passed; ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  } finally { await page.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 2; });
