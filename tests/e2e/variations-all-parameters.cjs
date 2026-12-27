const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CDP, collectPageErrors } = require('./cdp.cjs');
const { addParameter, settledCount } = require('./variation-add-helpers.cjs');
const { installRunTransport } = require('./run-transport.cjs');
const { captureReviewRegions } = require('./variation-capture-helpers.cjs');
const { observeVariationReplies } = require('./recipe-helpers.cjs');
const ENGINE = process.env.E2E_ENGINE, FAKE = process.env.E2E_FAKE, E = process.env.E2E_EVIDENCE;
const KZ = `(await import('/store/instance.js')).appStore`;
(async () => {
  const cdp = await CDP.launch(19454, { windowSize: '1600,1000' }), errors = await collectPageErrors(cdp);
  const replies = await observeVariationReplies(cdp);
  const write = async (selector, text) => {
    await cdp.clickAt(selector); await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).select()`);
    await cdp.send('Input.insertText', { text });
    await cdp.poll(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(text)}`);
  };
  const shot = async name => { const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`${E}/${name}.png`, Buffer.from(data, 'base64')); await captureReviewRegions(cdp, E, name); };
  const candidate = id => `[data-candidate-id="92:105.${id}"]`;
  try {
    await fetch(FAKE + '/__test/activity', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ captureEnqueue: true }) });
    await cdp.goto(ENGINE + '/#fake#allparams_00001_.png');
    console.log('STEP page loaded');
    await cdp.poll('!!document.querySelector(".card .variations")', 20000);
    if (process.env.E2E_VARIATIONS_CASE === 'protections') {
      await require('./variations-raw-protections.cjs')({ cdp, errors, ENGINE, FAKE, E, KZ, write, shot });
      return;
    }
    await cdp.evaluate(`(async()=>{await fetch('/api/collections/fake/entries/allparams_00001_.png/bytes');return ${KZ}.handles.invoke('variations.open',{id:'fake:allparams_00001_.png'})})()`);
    await cdp.poll('document.querySelectorAll(".vz-catalogue-row").length===17');
    console.log('STEP complete catalogue opened');
    assert.equal(await cdp.evaluate('document.querySelectorAll(".vz-parameter").length'), 0);
    assert.equal(await cdp.evaluate('document.querySelector(".vz-suffix").value'), '');
    await shot('empty');
    console.log('STEP empty screenshot');
    // Keyboard transfer and public focus port, then exact invalid buffer retention.
    await cdp.evaluate('document.querySelector("[data-catalogue-id=\\"92:105.object\\"] button").focus()');
    await cdp.keyTrusted(' ', { code: 'Space', vk: 32 });
    console.log('KEYBOARD_TRANSFER', await cdp.evaluate('({panels:document.querySelectorAll(".vz-parameter").length,active:document.activeElement.outerHTML})'));
    await cdp.poll('document.activeElement.matches(".vz-parameter-name")');
    await write(candidate('object') + ' textarea', '{ "unfinished":');
    await settledCount(cdp);
    await cdp.clickAt('.vz-run');
    await cdp.poll('document.querySelector(".vz-messages").textContent.includes("complete JSON")&&document.querySelector(".vz-run").disabled');
    assert.equal((await (await fetch(FAKE + '/__test/enqueues')).json()).length, 0);
    await shot('invalid-json');
    await cdp.clickAt(candidate('object') + ' .vz-parameter-remove');
    await addParameter(cdp, '92:105.object');
    assert.equal(await cdp.evaluate(`document.querySelector('${candidate('object')} textarea').value`), '{ "unfinished":');
    await write(candidate('object') + ' textarea', '{"nested":[false,null,9007199254740993]}');
    await write('.vz-suffix', '_manual_{92:105.flag}');
    for (const id of ['flag', 'nullable', 'array', 'wrapped', 'choice', 'connection', 'unknown', 'seed', 'text']) await addParameter(cdp, `92:105.${id}`);
    await addParameter(cdp, '94.filename_prefix');
    await write('[data-text-id="94.filename_prefix"] textarea', 'selected');
    await write('[data-text-id="92:105.text"] textarea', '  exact\n\ntext  ');
    await write(candidate('nullable') + ' textarea', 'null');
    await write(candidate('unknown') + ' textarea', '{}');
    await write(candidate('array') + ' textarea', '[false,null,18446744073709551615]');
    await write(candidate('wrapped') + ' textarea', '{"__value__":[true,null,0]}');
    await cdp.clickAt(candidate('flag') + ' .vz-typed-options label:nth-child(1) input');
    // Both booleans selected: two actual assignments; false is not a missing value.
    await cdp.clickAt(candidate('choice') + ' .vz-typed-options label:nth-child(3) input');
    await cdp.clickAt(candidate('choice') + ' .vz-typed-options label:nth-child(4) input');
    const output = candidate('connection') + ' select[aria-label$=" output"]';
    await cdp.evaluate(`(()=>{const el=document.querySelector('${output}');el.value='';el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    assert.equal(await cdp.evaluate(`document.querySelector('${output}').value`), '');
    assert.equal(await settledCount(cdp), '--');
    await cdp.evaluate(`(()=>{const el=document.querySelector('${output}');el.value='0';el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    // LoadImage's MASK port must not be offered for this known IMAGE input.
    const node = candidate('connection') + ' select[aria-label$=" node"]';
    await cdp.evaluate(`(()=>{const el=document.querySelector('${node}');el.value='76';el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    assert.deepEqual(await cdp.evaluate(`[...document.querySelector('${output}').options].map(option=>option.value)`), ['', '0']);
    await cdp.evaluate(`(()=>{const el=document.querySelector('${node}');el.value='92:106';el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    const seed = '[data-param-key="92:105.seed"]';
    assert.equal(await cdp.evaluate(`document.querySelectorAll('${seed} [role=slider]').length`), 0);
    await cdp.clickAt(seed + ' .mode-switch button:last-child');
    await cdp.poll(`!!document.querySelector('${seed} .vz-value-field input')`);
    await write(seed + ' .vz-value-field input', '18446744073709551614');
    assert.equal(await cdp.evaluate(`document.querySelector('${seed} .vz-value-field input').value`),'18446744073709551614');
    await write('.vz-prefix', 'manual_');
    const expectedSuffix = '_manual_{92:105.flag}';
    assert.equal(await cdp.evaluate('document.querySelector(".vz-suffix").value'), expectedSuffix);
    await write('.vz-field-filter input', 'nothing-matches');
    assert.equal(await cdp.evaluate('document.querySelectorAll(".vz-parameter").length'), 11);
    await write('.vz-field-filter input', '');
    await settledCount(cdp, '2');
    const example = await cdp.evaluate('document.querySelector(".vz-output-example").textContent');
    assert(example.startsWith('manual_selected_manual_')); assert(!example.includes('18446744073709551614'));
    await shot('typed-editors');
    for (const [name, id] of [['typed-options','choice'],['typed-containers','object'],['typed-exact-number','seed']]) {
      await cdp.evaluate(`document.querySelector(${JSON.stringify(candidate(id).replace('data-candidate-id', id === 'seed' ? 'data-param-key' : 'data-candidate-id'))}).scrollIntoView({block:'center',inline:'nearest'})`);
      await shot(name);
    }
    const geometry = [];
    for (const [width, height] of [[1600,1000],[1024,768],[768,600],[500,700],[360,640],[1024,360]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await require('./recipe-helpers.cjs').tabFromSuffixToRun(cdp);
      const frame = await cdp.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
        const r=s=>document.querySelector(s).getBoundingClientRect(), viewport=r('.vz-body-scroll'), catalogue=r('.vz-catalogue'), center=r('.vz-left'), side=r('.vz-right'),run=r('.vz-run');
        const labels=[...document.querySelectorAll('.vz-panel label')].filter(el=>el.getClientRects().length);
        resolve({width:innerWidth,height:innerHeight,viewport:viewport.toJSON(),catalogue:catalogue.toJSON(),center:center.toJSON(),side:side.toJSON(),run:run.toJSON(),
          overflow:document.querySelector('.vz-body-scroll').scrollWidth-document.querySelector('.vz-body-scroll').clientWidth,
          labels:labels.every(el=>getComputedStyle(el).whiteSpace==='nowrap'),
          scrolls:['.vz-catalogue-list','.vz-sliders','.vz-sidebar-body'].map(s=>getComputedStyle(document.querySelector(s)).overflowY)});
      })))`);
      console.log('GEOMETRY', JSON.stringify(frame));
      await shot(`layout-${width}x${height}`);
      assert(frame.catalogue.right < frame.center.left && frame.center.right < frame.side.left);
      assert(frame.run.left >= frame.viewport.left - 1 && frame.run.right <= frame.viewport.right + 1);
      assert(frame.run.bottom <= frame.viewport.bottom + 1 && frame.run.top >= frame.viewport.top);
      assert(frame.labels && frame.scrolls.every(value => value === 'auto'));
      if (width >= 1024) assert(frame.overflow <= 1);
      geometry.push(frame); await shot(`layout-${width}x${height}`);
    }
    fs.writeFileSync(`${E}/geometry.json`, JSON.stringify(geometry, null, 2));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width:1600,height:1000,deviceScaleFactor:1,mobile:false });
    await cdp.evaluate('document.querySelector(".vz-body-scroll").scrollLeft=0');
    // Capture the actual immutable request/result while using the normal Run path.
    const transport = await installRunTransport(cdp, ['capture', 'target', 'proof-header', 'proof-job'].map(kind => ({ id: kind, kind })));
    try {
    await cdp.clickAt('.vz-run');
    await cdp.poll('[...document.querySelectorAll(".vz-queued")].some(el=>el.textContent==="2 confirmed, 0 partial, 0 unknown, 0 unsent; 2 sent.")',20000);
    const result = { ...await cdp.evaluate('({text:document.querySelector(".vz-messages").textContent,queued:[...document.querySelectorAll(".vz-queued")].map(el=>el.textContent),suffix:document.querySelector(".vz-suffix").value})'), transport: await transport.snapshot() };
    assert.deepEqual(result.queued, ['Run accepted: 2 of 2 jobs sent', '2 confirmed, 0 partial, 0 unknown, 0 unsent; 2 sent.']);
    assert.equal(result.suffix, expectedSuffix); assert(!result.text.includes('kept'));
    await shot('queued');
    fs.writeFileSync(`${E}/http-consumer.json`, JSON.stringify(result, null, 2));
    assert.deepEqual(result.transport.rules.map(rule => rule.matches), [1, 1, 1, 2]);
    const capture = result.transport.events.find(event => event.kind === 'capture');
    const target = result.transport.events.find(event => event.kind === 'target');
    fs.writeFileSync(`${E}/request.json`, capture.requestText); fs.writeFileSync(`${E}/response.json`, target.responseText);
    const recipe = JSON.parse(capture.requestText).recipe;
    assert.deepEqual(recipe.candidates['92:105.connection'].values.candidates.map(raw => JSON.parse(raw)), [{ node: '92:106', slot: '0' }]);
    assert.equal(recipe.numeric['92:105.seed'].values.value, '18446744073709551614');
    assert(result.transport.events.every(event => event.runId === capture.runId));
    assert.equal(JSON.parse(target.responseText).id, capture.runId);
    assert.deepEqual(JSON.parse(target.responseText).effectCounts, { sent: 2, confirmed: 2, partial: 0, unknown: 0, unsent: 0 });
    const enqueues=await(await fetch(FAKE+'/__test/enqueues')).json();
    assert.equal(enqueues.length,2);
    for (const entry of enqueues) assert.deepEqual(entry.prompt['92:105'].inputs.connection,['92:106',0]);
    } finally {
      console.log('ALL_PARAMETERS_RUN_RESULT', JSON.stringify({
        visible: await cdp.evaluate('({panel:!!document.querySelector(".vz-panel"),queued:document.querySelector(".vz-queued")?.textContent,reason:document.querySelector(".vz-messages")?.textContent})'),
        transport: await transport.snapshot(),
      }));
      await transport.restore();
    }
    await cdp.poll('!document.querySelector(".vz-panel")',8000);
    assert.deepEqual(errors, []);
    console.log('PASS complete empty catalogue, keyboard transfer, raw retention, all typed controls, manual naming, exact uint64, six layouts and actual Run 2/2');
  } catch (error) { await replies.report(error); throw error; }
  finally { replies.close(); if(errors.length)console.error(errors); await cdp.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
