// Real Chromium candidate-view contract (run against fake-comfy with --bulk 1100).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CDP, collectPageErrors } = require('./cdp.cjs');

const engine = process.env.E2E_ENGINE || 'http://127.0.0.1:18260';
const port = Number(process.env.E2E_BIRDS_CDP || 9363);
const evidence = process.env.E2E_EVIDENCE;
const capture = process.env.E2E_BIRDS_CAPTURE === '1';
const viewport = '#candidatesCol';
const tile = '.feed-grid-tile';
const slider = '.feed-tile-size';
const view = mode => `button[data-candidates-view="${mode}"]`;
const right = ['#divider', '#workspace', '#wsBar'];
const js = (fn, ...args) => `(${fn})(${args.map(v => JSON.stringify(v)).join(',')})`;
const store = `(await import('/store/instance.js')).appStore`;
const url = engine + '/#fake#flux-basic.png';
let passed = 0, failed = 0;

function measured(selectors) {
  return selectors.map(selector => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const {left, top, right, bottom, width, height} = el.getBoundingClientRect();
    return {left, top, right, bottom, width, height};
  });
}

async function exercise(page, width, height) {
  const evaluate = (fn, ...args) => page.evaluate(js(fn, ...args));
  const boxes = (...selectors) => evaluate(measured, selectors);
  const poll = (fn, ...args) => page.poll(js(fn, ...args));
  const report = name => { passed++; console.log(`ok ${width}x${height} ${name}`); };
  const selected = '.feed-grid-tile[aria-current="true"]';
  const decoded = selector => page.poll(js(selector => {
    const img = document.querySelector(selector);
    if (!img?.complete || img.naturalWidth === 0) return false;
    const css = getComputedStyle(img);
    return css.visibility === 'visible' && css.display !== 'none';
  }, selector), 20000);
  const imageEvidence = selector => evaluate(async selector => {
    const img = document.querySelector(selector);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const {width, height} = canvas;
    const samples = [[0, 0], [width >> 1, height >> 1], [width - 1, height - 1]]
      .map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
    // Sample the same resource only after the application's img decoded it.
    const response = await fetch(img.currentSrc);
    return {width, height, samples, path: new URL(img.currentSrc).pathname,
      status: response.status, type: response.headers.get('content-type'), bytes: (await response.arrayBuffer()).byteLength};
  }, selector);
  const isVisible = selector => poll((selector, viewport) => {
    const r = document.querySelector(selector)?.getBoundingClientRect();
    const v = document.querySelector(viewport)?.getBoundingClientRect();
    return r && r.width > 0 && r.top < v.bottom && r.bottom > v.top;
  }, selector, viewport);
  const stable = async () => {
    await page.poll(`(async()=>${store}.state.feedActivity()==='settled' && document.querySelector('.card.current .imgwrap img')?.complete !== false)()`, 45000);
    await page.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
  };
  const checkTileHits = async state => {
    await stable();
    const result = await evaluate((viewport, tile) => {
      const scroller = document.querySelector(viewport);
      const {left, top, right, bottom} = scroller.getBoundingClientRect();
      const points = [...scroller.querySelectorAll(tile)].flatMap(el => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return x > left && x < right && y > top && y < bottom ? [{el, x, y}] : [];
      });
      const sample = [...new Set([points[0], points[Math.floor(points.length / 2)], points.at(-1),
        points.find(({el}) => el.hasAttribute('aria-current'))].filter(Boolean))];
      const hits = () => sample.flatMap(({el, x, y}) => {
        const target = document.elementFromPoint(x, y);
        return target?.closest(tile) === el ? [] : [{tile: el.dataset.entryId, target: target?.className ?? null}];
      });
      const native = hits();
      // A glimmer can obscure pixels while still letting native hit tests pass.
      // Include only that painter in a second hit test, without affecting actual input.
      const glimmer = scroller.parentElement.querySelector('.feed-glimmer');
      let withGlimmer = native;
      if (glimmer) {
        const rule = document.createElement('style');
        rule.textContent = '.feed-glimmer, .feed-glimmer * { pointer-events: auto !important; }';
        document.head.append(rule);
        try { withGlimmer = hits(); } finally { rule.remove(); }
      }
      return {sampled: sample.length, native, withGlimmer, glimmer: Boolean(glimmer)};
    }, viewport, tile);
    assert(result.sampled > 0, `${state}: expected visible tile centres`);
    assert.deepEqual(result.native, [], `${state}: native tile centre hit test`);
    assert.deepEqual(result.withGlimmer, [], `${state}: tile centre is obscured by the loading layer`);
    assert.equal(result.glimmer, false, `${state}: no loading layer after source settles`);
  };
  const shot = async name => {
    if (!capture) return;
    if (name.startsWith('grid-')) {
      // Inventory can settle before visible thumbnails have decoded.
      await page.poll(js((viewport, tile) => {
        const scroller = document.querySelector(viewport);
        const v = scroller.getBoundingClientRect();
        const visible = [...scroller.querySelectorAll(tile)].filter(el => {
          const r = el.getBoundingClientRect();
          return r.top < v.bottom && r.bottom > v.top;
        });
        return visible.length > 0 && visible.every(el => el.querySelector('img.vz-thumbnail-loaded, .vz-thumbnail-placeholder'));
      }, viewport, tile), 20000);
    }
    await stable();
    const png = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(evidence, `${width}x${height}-${name}.png`), Buffer.from(png.data, 'base64'));
  };
  const pressed = mode => poll(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', view(mode));
  const clickView = async mode => { await page.clickAt(view(mode)); await pressed(mode); };
  const resize = async (key, value) => {
    await page.keyTrusted(key, { code: key });
    await poll((slider, value) => document.querySelector(slider)?.valueAsNumber === value, slider, value);
  };

  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await page.goto(url);
  await page.poll(`(async()=>${store}.state.entriesWithKnownSize().length>1000&&document.querySelector('.card.current[data-name="flux-basic.png"]'))()`, 60000);
  await isVisible('.card.current');
  await shot('feed'); // same state on base and feature for decoded-pixel comparison
  assert.equal(await evaluate(sel => document.querySelector(sel)?.getAttribute('aria-pressed'), view('feed')), 'true', 'default Feed button is pressed');
  assert.deepEqual(await boxes(slider), [null]);
  const [rail, button, column] = await boxes('.feed-rail-column', view('feed'), viewport);
  assert.equal(rail.right, column.left, 'the rail and candidates are adjacent flex items');
  assert.equal(button.left - rail.left, rail.right - button.right, 'the button is centred in the rail');
  console.log(`rail ${width}x${height}: width=${rail.width}, button=${button.width}, inset=${button.left - rail.left}, candidates x=${column.left}`);
  const rightBefore = await boxes(...right);
  assert(rightBefore.every(box => box?.width > 0 && box.height > 0));
  await clickView('grid');
  await isVisible(`${selected}[data-entry-id="fake:flux-basic.png"]`);
  assert.deepEqual(await boxes(...right), rightBefore, 'right column and divider retain their rectangles');
  report('swap to Grid lands on the current entry without moving the right column');

  const checkRail = async () => {
    const feed = view('feed'), grid = view('grid');
    const [a, ai, b, bi, s, tape] = await boxes(feed, `${feed} svg`, grid, `${grid} svg`, slider, '#feedRail .fr-tape');
    for (const box of [a, ai, b, bi, s, tape]) assert(box?.width > 0 && box.height > 0);
    for (const [button, icon] of [[a, ai], [b, bi]]) {
      const gaps = [icon.left - button.left, button.right - icon.right, icon.top - button.top, button.bottom - icon.bottom];
      assert(Math.min(...gaps) > 0 && Math.max(...gaps) - Math.min(...gaps) <= 1, `uniform icon clearance: ${gaps}`);
    }
    assert(a.bottom <= b.top && b.bottom <= s.top && s.bottom <= tape.top, 'buttons, slider and tape are ordered and disjoint');
    assert(Math.abs((a.left + a.right - s.left - s.right) / 2) <= 1, 'slider follows icon centerline');
  };
  await checkRail();
  report('controls and tape are disjoint; icons are centered');

  const checkGrid = async requested => {
    await poll((slider, px) => document.querySelector(slider)?.valueAsNumber === px, slider, requested);
    const geometry = await evaluate((viewport, tile) => {
      const v = document.querySelector(viewport);
      const rows = [...v.querySelectorAll('.feed-grid-row')];
      const first = rows[0];
      const style = getComputedStyle(first);
      const bounds = [...first.querySelectorAll(tile)].map(el => {
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height, left: r.left, right: r.right };
      });
      return { width: v.clientWidth, height: v.clientHeight, gap: parseFloat(style.columnGap),
        columns: style.gridTemplateColumns.split(' ').length, bounds, rows: rows.length,
        total: Number(document.querySelector('.fr-total').textContent) };
    }, viewport, tile);
    const {width: w, height: h, gap, columns, bounds, rows, total} = geometry;
    const effective = Math.min(requested, w);
    const fits = Math.floor((w + gap) / (effective + gap));
    assert.equal(columns, fits);
    assert.equal(bounds.length, fits);
    for (const {width, height} of bounds) assert.deepEqual([width, height], [effective, effective]);
    for (let i = 1; i < bounds.length; i++) assert.equal(bounds[i].left - bounds[i - 1].right, gap);
    assert(rows <= Math.ceil(h / (effective + gap)) + 3 && rows < Math.ceil(total / fits), `only viewport and overscan mount (${rows} rows)`);
    assert.deepEqual(await boxes(...right), rightBefore);
    await checkTileHits(`Grid ${requested}px${requested === 96 ? ' after Feed -> Grid' : ''}`);
    report(`${requested}px: ${columns} columns in ${w}px, square tiles, ${rows} rows mounted`);
  };

  await checkGrid(96);
  await shot('grid-96');
  await page.clickAt(slider);
  await resize('End', 256);
  await checkGrid(256);
  await shot('grid-256');
  await resize('Home', 64);
  await checkGrid(64);
  await shot('grid-64');

  const other = await evaluate((tile, viewport) => {
    const v = document.querySelector(viewport).getBoundingClientRect();
    return [...document.querySelectorAll(tile)].find(el => {
      const r = el.getBoundingClientRect();
      return !el.matches('[aria-current]') && r.top >= v.top && r.bottom <= v.bottom && el.title === 'flux-controlnet.png';
    })?.dataset.entryId || [...document.querySelectorAll(tile)].find(el => {
      const r = el.getBoundingClientRect();
      return !el.matches('[aria-current]') && r.top >= v.top && r.bottom <= v.bottom;
    })?.dataset.entryId;
  }, tile, viewport);
  assert(other, 'another tile is visible');
  const otherTile = `${tile}[data-entry-id=${JSON.stringify(other)}]`;
  const filename = await evaluate(sel => document.querySelector(sel).title, otherTile);
  await page.clickAt(otherTile);
  await poll((sel, name) => document.querySelector(sel)?.getAttribute('aria-current') === 'true' &&
    document.querySelector('#workspace')?.textContent.includes(name), otherTile, filename);
  await pressed('grid');
  assert.deepEqual(await boxes(...right), rightBefore);
  await checkTileHits('Grid after selection');
  const setJudgment = patch => page.evaluate(`(async()=>${store}.handles.invoke('judgment.apply', ${JSON.stringify({
    id: other, intent: { type: 'set', patch },
  })}))()`);
  await setJudgment({ vote: 'up', favorite: true, bookmark: true });
  await poll(sel => ['up', 'favorite', 'bookmark'].every(name => document.querySelector(`${sel} [data-judgment="${name}"]`)), otherTile);
  await page.mouse('mouseMoved', width / 2, 20); // Leave the selected outline, not the hover outline, in the frame.
  await shot('grid-selected');
  await setJudgment({ vote: null, favorite: false, bookmark: false });
  await poll(sel => !document.querySelector(`${sel} [data-judgment]`), otherTile);
  report('tile click selects, updates Details and leaves Grid open');
  await clickView('feed');
  await isVisible(`.card.current[data-name=${JSON.stringify(filename)}]`);
  assert.deepEqual(await boxes(...right), rightBefore);
  await stable();
  assert.equal(await evaluate(() => Boolean(document.querySelector('.feed-glimmer'))), false, 'no loading layer after Grid -> Feed');
  assert(await evaluate(viewport => {
    const card = document.querySelector('.card.current');
    const r = card.getBoundingClientRect(), v = document.querySelector(viewport).getBoundingClientRect();
    const x = (Math.max(r.left, v.left) + Math.min(r.right, v.right)) / 2;
    const y = (Math.max(r.top, v.top) + Math.min(r.bottom, v.bottom)) / 2;
    return document.elementFromPoint(x, y)?.closest('.card.current') === card;
  }, viewport), 'visible centre of the current card is hit-testable after Grid -> Feed');
  await clickView('grid');
  await isVisible(`${otherTile}[aria-current="true"]`);
  await checkTileHits('Grid after returning from Feed');
  report('both swap directions reveal the newly selected entry');

  await page.goto(await page.evaluate('location.href'));
  await pressed('grid');
  await poll(slider => document.querySelector(slider)?.valueAsNumber === 64, slider);
  await isVisible(`${otherTile}[aria-current="true"]`);
  await checkTileHits('Grid after reload');
  report('reload restores Grid and its 64px slider setting');

  const wave = () => [...document.querySelectorAll('#feedRail .fr-tick.wave')].map(el => el.dataset.entryId);
  // A selected tile can render before the reloaded inventory is large enough
  // to scroll, especially in the wide grid.
  await page.poll(`(async()=>${store}.state.entriesWithKnownSize().length>1000&&document.querySelector('#feedRail .fr-tick.wave'))()`, 60000);
  const startWave = await evaluate(wave);
  const [v] = await boxes(viewport);
  await page.mouse('mouseWheel', (v.left + v.right) / 2, (v.top + v.bottom) / 2, { deltaY: 1500 });
  await poll((viewport, startWave) => document.querySelector(viewport).scrollTop > 100 &&
    [...document.querySelectorAll('#feedRail .fr-tick.wave')].some(el => !startWave.includes(el.dataset.entryId)), viewport, startWave);
  await checkTileHits('Grid after wheel scrolling');
  const [tape] = await boxes('#feedRail .fr-tape');
  const beforeBrowse = await evaluate(viewport => ({
    top: document.querySelector(viewport).scrollTop,
    tapeStart: Number(document.querySelector('.fr-top').textContent),
  }), viewport);
  // The wide 64px grid can mount every tick in the following window.
  // Browse the tape independently first so scrubbing must move the Grid.
  await page.mouse('mouseWheel', (tape.left + tape.right) / 2, (tape.top + tape.bottom) / 2, { deltaY: 100000 });
  await poll(start => Number(document.querySelector('.fr-top').textContent) > start, beforeBrowse.tapeStart);
  assert.equal(await evaluate(viewport => document.querySelector(viewport).scrollTop, viewport), beforeBrowse.top,
    'tape wheel does not scroll the Grid');
  const target = await evaluate(viewport => {
    const v = document.querySelector(viewport);
    const mounted = new Set([...v.querySelectorAll('[data-entry-id]')].map(el => el.dataset.entryId));
    const ticks = [...document.querySelectorAll('#feedRail .fr-tick[data-entry-id]')];
    const offWindow = ticks.filter(el => /^fake:bulk-\d{5}\.png$/.test(el.dataset.entryId) && !mounted.has(el.dataset.entryId));
    return offWindow[Math.floor(offWindow.length / 2)]?.dataset.entryId;
  }, viewport);
  assert(target, 'tape has an unmounted byte-backed bulk fixture to scrub to');
  const targetTile = `${tile}[data-entry-id=${JSON.stringify(target)}]`;
  await page.clickAt(`#feedRail .fr-tick[data-entry-id=${JSON.stringify(target)}]`);
  await isVisible(targetTile);
  assert.notEqual(await evaluate(viewport => document.querySelector(viewport).scrollTop, viewport), beforeBrowse.top,
    'scrubbing moves the Grid to the off-window entry');
  await pressed('grid');
  await checkTileHits('Grid after tape scrub');
  report('tape tracks the visible window and scrubs the Grid');

  await decoded(`${targetTile} img.vz-thumbnail-loaded`);
  const gridImage = await imageEvidence(`${targetTile} img`);
  assert.deepEqual([gridImage.width, gridImage.height], [640, 360], 'off-window bulk tile decodes after scrolling into view');
  assert(gridImage.status === 200 && gridImage.type === 'image/png' && gridImage.bytes > 8, 'Grid displays actual PNG bytes');
  await page.clickAt(targetTile);
  await isVisible(`${targetTile}[aria-current="true"]`);
  await shot('grid-bulk-proof');
  await clickView('feed');
  const name = target.slice('fake:'.length);
  const targetCard = `.card.current[data-name=${JSON.stringify(name)}]`;
  await isVisible(targetCard);
  await decoded(`${targetCard} .imgwrap img`);
  const feedImage = await imageEvidence(`${targetCard} .imgwrap img`);
  assert.deepEqual(feedImage, gridImage, 'Feed and Grid display the same bulk fixture bytes and pixels');
  assert(gridImage.samples.every(pixel => pixel.every((value, i) => value === gridImage.samples[0][i])), 'bulk fixture is solid at the sampled pixels');
  console.log(`fixture ${width}x${height} ${target}: both views ${JSON.stringify(gridImage)}`);
  await shot('feed-bulk-proof');
  report('unmounted bulk fixture decodes after scrub and matches the Feed image');
}

(async () => {
  for (const [i, [width, height]] of [[1440, 900], [600, 800]].entries()) {
    // Each viewport starts with a fresh origin/profile, no inherited view or size.
    const page = await CDP.launch(port + i, { windowSize: '1440,1000' });
    const errors = await collectPageErrors(page);
    try {
      await exercise(page, width, height);
      assert.deepEqual(errors, [], 'uncaught page exceptions');
    } catch (error) {
      failed++;
      console.error(`not ok ${width}x${height}: ${error.stack}`);
    } finally { await page.shutdown(); }
  }
  console.log(`Bird's-eye Chromium: ${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
