// Two independent pages, one isolated real engine and fake Comfy source.
// Recovery below qualifies client response ordering, not engine cold-start migration.
// Required environment: E2E_ENGINE, E2E_FAKE, E2E_EVIDENCE; disk-backed TMPDIR.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount } = require('./variation-add-helpers.cjs');
const { E2E_ENGINE: ENGINE, E2E_FAKE: FAKE, E2E_EVIDENCE: EVIDENCE } = process.env;
const KZ = `(await import('/store/instance.js')).appStore`;
const HISTORY = '/api/features/variations/history';
const name = 'history-freshness.png';

async function json(base, path, body) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(15000),
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  assert(response.ok, `${path}: ${response.status}`);
  return response.json();
}
async function write(page, selector, text) {
  await page.clickAt(selector);
  await page.evaluate('document.activeElement.select()');
  await page.send('Input.insertText', { text });
  await page.poll(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`);
}
async function invoke(page, command, args = {}) {
  return page.evaluate(`(async()=>${KZ}.handles.invoke(${JSON.stringify(command)},${JSON.stringify(args)}))()`);
}
function rowSelector(id) { return `.vh-panel [data-history-id="${id}"]`; }
function toggleSelector(id) { return `${rowSelector(id)} .vh-evidence > .vh-inspect`; }
async function collapse(page, id) {
  const selector = toggleSelector(id);
  if (await page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-expanded') === 'true'`)) {
    await page.clickAt(selector);
    await page.poll(`!document.querySelector(${JSON.stringify(rowSelector(id) + ' .vh-effect')})`);
  }
}
async function inspect(page, id) {
  await page.clickAt(toggleSelector(id));
  await page.poll(`document.querySelector(${JSON.stringify(toggleSelector(id))})?.getAttribute('aria-expanded') === 'true'`);
}
async function activate(page, event = 'focus') {
  // Use the installed activation listener and await its existing public read state.
  await page.evaluate(`window.dispatchEvent(new Event(${JSON.stringify(event)})); true`);
  await page.poll(`(async()=>!${KZ}.actions.variations.services.history.state().pending)()`);
}
async function assertRendered(page, record) {
  const selector = rowSelector(record.id);
  const expected = await page.evaluate(`(async()=>{
    const {historyPresentation,problemFeedbackRows}=await import('/features/variations/problem-presentation.js');
    return historyPresentation(${JSON.stringify(record)}).details.map(effect=>({id:effect.id,caption:effect.caption,
      problems:problemFeedbackRows(effect.problems).map(row=>row.text)}));
  })()`);
  await page.poll(`document.querySelectorAll(${JSON.stringify(selector + ' .vh-effect')}).length === ${expected.length}`);
  const actual = await page.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector + ' .vh-effect')}),el=>({
    id:el.dataset.effectId,caption:el.querySelector('.single-line-text')?.textContent,text:el.textContent}))`);
  assert.deepEqual(actual.map(({ id, caption }) => ({ id, caption })), expected.map(({ id, caption }) => ({ id, caption })));
  for (const effect of expected) for (const text of effect.problems) assert(actual.find(row => row.id === effect.id).text.includes(text), text);
  return actual;
}
async function assertSummary(page, record) {
  const expected = await page.evaluate(`(async()=>{
    const {historyPresentation}=await import('/features/variations/problem-presentation.js');
    const value=historyPresentation(${JSON.stringify(record)});return [value.counts,value.state];
  })()`);
  const actual = await page.evaluate(`Array.from(document.querySelector(${JSON.stringify(rowSelector(record.id) + ' .vh-evidence')}).children)
    .filter(el=>el.tagName==='P').slice(0,2).map(el=>el.textContent)`);
  assert.deepEqual(actual, expected);
}
async function remount(page, id) {
  await page.clickAt('[data-workspace="details"]');
  await page.poll('!document.querySelector(".vh-panel")');
  await page.clickAt('[data-workspace="variation-history"]');
  await page.poll(`!!document.querySelector(${JSON.stringify(toggleSelector(id))})`);
  await activate(page);
}
async function installControlledReplies(page, id, detail, list) {
  // Only B's GET detail/list responses are replaced. No product state or engine
  // data is mutated. Snapshots retain the real record's recipe and response shape.
  await page.evaluate(`(()=>{
    const original=window.fetch;
    const fixture=window.historyFreshnessFixture={detail:${JSON.stringify(detail)},list:${JSON.stringify(list)},
      detailReads:0,listReads:0,holdNext:false,held:false,release:null,lastDetail:null,regressions:[]};
    window.fetch=async function controlledHistoryFetch(input,init){
      const url=new URL(input instanceof Request?input.url:input,location.href);
      const method=init?.method??(input instanceof Request?input.method:'GET');
      if(url.origin!==location.origin||method!=='GET')return original.call(window,input,init);
      let value;
      if(url.pathname===${JSON.stringify(HISTORY + '/' + id)}){
        fixture.detailReads++; value=structuredClone(fixture.detail);
        if(fixture.holdNext){fixture.holdNext=false;fixture.held=true;await new Promise(resolve=>{fixture.release=resolve})}
        fixture.lastDetail=value;
      }else if(url.pathname===${JSON.stringify(HISTORY)}){fixture.listReads++;value=structuredClone(fixture.list)}
      else return original.call(window,input,init);
      return new Response(JSON.stringify(value),{status:200,headers:{'Content-Type':'application/json'}});
    };
    fixture.restore=()=>{fixture.release?.();fixture.observer?.disconnect();window.fetch=original};
    return true;
  })()`);
}
function recoverySnapshot(started) {
  const recovered = structuredClone(started);
  recovered.outcome = 'uncertain';
  for (const effect of recovered.effects) if (effect.state === 'started') effect.state = 'uncertain';
  return recovered;
}
function summaryPage(page, record) {
  return { ...page, items: page.items.map(item => item.id !== record.id ? item : {
    ...item, outcome: record.outcome, captureState: record.captureState,
    summary: { ...item.summary, ...record.summary },
  }) };
}
async function main() {
  assert(ENGINE && FAKE && EVIDENCE, 'E2E_ENGINE, E2E_FAKE and E2E_EVIDENCE required');
  fs.mkdirSync(EVIDENCE, { recursive: true });
  let a, b;
  try {
    const initial = await json(ENGINE, HISTORY);
    assert.equal(initial.items.length, 0, 'requires isolated fresh engine history');
    await json(FAKE, '/__test/activity', { reset: true, captureEnqueue: true, enqueueGate: { after: 0, reject: 2 },
      publish: [{ name, fixture: 'flux-basic.png', width: 80, height: 60, graph: {
        43: { class_type: 'LoadImage', inputs: { image: 'canny.png' } },
        9: { class_type: 'BasicScheduler', inputs: { denoise: .5, steps: 20, image: ['43', 0] } },
        66: { class_type: 'SaveImage', inputs: { images: ['43', 0], filename_prefix: 'history-freshness' } },
      } }] });
    a = await CDP.launch(19811, { windowSize: '1440,900' });
    b = await CDP.launch(19812, { windowSize: '1440,900' });
    const errorsA = await collectPageErrors(a), errorsB = await collectPageErrors(b);
    await a.goto(`${ENGINE}/#fake#${name}`);
    await a.poll('!!document.querySelector(".card .variations")', 30000);
    await invoke(a, 'variations.open', { id: `fake:${name}` });
    await addParameter(a, '9.steps');
    await write(a, '[data-param-key="9.steps"] input[aria-label$=" From"]', '30');
    await write(a, '[data-param-key="9.steps"] input[aria-label$=" To"]', '32');
    await write(a, '[data-param-key="9.steps"] .vz-row-inc-input', '1');
    await settledCount(a, 3, { and: '!document.querySelector(".vz-run").disabled' });
    await a.evaluate(`(async()=>{window.historyFreshnessRun=${KZ}.handles.invoke('variations.run');return true})()`);
    await a.poll(`document.querySelector('.vz-submitting .single-line-text')?.textContent === 'Submitting 3 / 3'`, 30000);
    assert.equal((await json(FAKE, '/__test/enqueues')).length, 3);
    const list = await json(ENGINE, HISTORY);
    assert.equal(list.items.length, 1);
    const id = list.items[0].id;
    await a.poll(`(async()=>{
      const record=await (await fetch(${JSON.stringify(HISTORY) }+'/'+${JSON.stringify(id)})).json();
      const jobs=record.effects.filter(effect=>effect.kind==='permutation');
      return jobs.filter(effect=>effect.state==='started').length===2 && jobs.filter(effect=>effect.state==='rejected').length===1;
    })()`, 30000);
    const started = await json(ENGINE, `${HISTORY}/${id}`);
    assert(started.effects.some(effect => effect.state === 'started'), 'real pending effect evidence');
    await b.goto(`${ENGINE}/#fake#${name}`);
    await b.poll('!!document.querySelector("[data-workspace=variation-history]")', 30000);
    await b.clickAt('[data-workspace="variation-history"]');
    await b.poll(`!!document.querySelector(${JSON.stringify(toggleSelector(id))})`);
    await inspect(b, id);
    const renderedStarted = await assertRendered(b, started);

    await json(FAKE, '/__test/activity', { releaseEnqueues: true });
    const outcome = await a.evaluate('window.historyFreshnessRun');
    const terminal = await json(ENGINE, `${HISTORY}/${id}`);
    assert.equal(terminal.outcome, 'partial');
    assert.equal(terminal.summary.effects.confirmed, 2);
    assert.match(JSON.stringify(terminal.effects), /Controlled sibling rejection/);
    assert.match(JSON.stringify(terminal.effects), /captured-1/);
    assert.match(JSON.stringify(terminal.effects), /captured-3/);
    await activate(b);
    await collapse(b, id); await inspect(b, id);
    const renderedTerminal = await assertRendered(b, terminal);
    await assertSummary(b, terminal);
    for (let i = 0; i < 2; i++) { await collapse(b, id); await inspect(b, id); await assertRendered(b, terminal); }
    await remount(b, id); await inspect(b, id); await assertRendered(b, terminal);
    assert.equal((await json(FAKE, '/__test/enqueues')).length, 3, 'B inspection never enqueues');

    const recovered = recoverySnapshot(started), startedList = summaryPage(list, started);
    await collapse(b, id);
    await installControlledReplies(b, id, started, startedList);
    await activate(b); await inspect(b, id); await assertRendered(b, started);
    await collapse(b, id);
    await b.evaluate('window.historyFreshnessFixture.holdNext=true');
    await b.clickAt(toggleSelector(id));
    await b.poll('window.historyFreshnessFixture.held');
    // Join the UI's old flight so its public settlement is observable without
    // reaching into the view or adding a product API seam.
    await b.evaluate(`(async()=>{window.historyFreshnessOld=${KZ}.actions.variations.services.history.detail(${JSON.stringify(id)});return true})()`);
    await b.evaluate(`window.historyFreshnessFixture.detail=${JSON.stringify(recovered)}`);
    // Keep the entire summary page equal: it cannot certify mutable detail.
    await activate(b, 'pageshow');
    await inspect(b, id);
    const renderedRecovery = await assertRendered(b, recovered);
    await b.evaluate(`(()=>{
      const fixture=window.historyFreshnessFixture,root=document.querySelector(${JSON.stringify(rowSelector(id))});
      fixture.observer=new MutationObserver(()=>{if(Array.from(root.querySelectorAll('.vh-effect')).some(el=>el.textContent.includes(': started')))fixture.regressions.push(root.textContent)});
      fixture.observer.observe(root,{subtree:true,childList:true,characterData:true});
      fixture.release();return true;
    })()`);
    const redirected = await b.evaluate('window.historyFreshnessOld');
    assert.deepEqual(redirected, recovered, 'old public waiter receives current uncertainty');
    await b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await assertRendered(b, recovered);
    assert.deepEqual(await b.evaluate('window.historyFreshnessFixture.regressions'), []);
    await b.evaluate(`window.historyFreshnessFixture.list=${JSON.stringify(summaryPage(list, recovered))}`);
    await activate(b);
    await assertSummary(b, recovered);
    await collapse(b, id); await inspect(b, id); await assertRendered(b, recovered);
    await remount(b, id); await inspect(b, id); await assertRendered(b, recovered);
    const controlled = await b.evaluate(`({detailReads:window.historyFreshnessFixture.detailReads,listReads:window.historyFreshnessFixture.listReads,regressions:window.historyFreshnessFixture.regressions})`);
    await b.evaluate('window.historyFreshnessFixture.restore();true');
    await activate(b); await collapse(b, id); await inspect(b, id); await assertRendered(b, terminal);
    assert.equal((await json(FAKE, '/__test/enqueues')).length, 3);
    assert.deepEqual(errorsA, []); assert.deepEqual(errorsB, []);
    fs.writeFileSync(`${EVIDENCE}/history-detail-freshness.json`, JSON.stringify({
      qualification: 'Real engine cross-owner completion plus controlled B-only recovery/obsolete-response qualification; no cold-start migration claim',
      started, terminal, recovered, outcome, renderedStarted, renderedTerminal, renderedRecovery, controlled, errorsA, errorsB,
    }, null, 2));
    console.log('PASS history detail: two owners, reopened/remounted effects, controlled recovery and obsolete reply redirection; three enqueues only');
  } finally {
    const cleanup = await Promise.allSettled([
      json(FAKE, '/__test/activity', { releaseEnqueues: true }),
      ...(b ? [b.evaluate('window.historyFreshnessFixture?.restore();true').finally(() => b.close())] : []),
      ...(a ? [a.close()] : []),
    ]);
    const failed = cleanup.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
