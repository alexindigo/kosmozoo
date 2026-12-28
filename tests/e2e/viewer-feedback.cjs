// Real Full-view actions, persisted settings, and feed travel via trusted wheel.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CDP, collectPageErrors, sleep } = require('./cdp.cjs');
const ENGINE = process.env.E2E_ENGINE || 'http://127.0.0.1:19910';
const FAKE = process.env.E2E_FAKE || 'http://127.0.0.1:19914';
const evidence = process.env.E2E_EVIDENCE;
const source = 'feedback-fixture';
const file = i => `viewer-feedback-${i}.png`;
const id = name => `${source}:${name}`;
const entry = name => `/api/collections/${source}/entries/${name}`;
const q = JSON.stringify;
const STORE = `(await import('/store/instance.js')).appStore`;
const row = '#diffBar .viewer-feedback';
const catalog = ['variations', 'down', 'up', 'favorite', 'bookmark', 'download', 'delete'];
const graph = { '1': { class_type: 'LoadImage', inputs: { image: 'feedback-input.png' } },
  '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'viewer-feedback' } } };

async function json(base, route, method = 'GET', data) {
  const res = await fetch(base + route, { method, headers: data ? { 'Content-Type': 'application/json' } : undefined,
    body: data ? q(data) : undefined });
  assert(res.ok, `${method} ${route}: ${res.status}`);
  return res.json();
}

(async () => {
  const names = Array.from({ length: 11 }, (_, i) => file(i));
  await json(FAKE, '/__test/activity', 'POST', { assetsPlusDelete: true,
    publishInputs: [{ name: 'feedback-input.png', fixture: 'flux-basic.png' }],
    publish: names.map((name, i) => ({ name, mtime: 2100002000 - i,
      ...(i === 4 ? { fixture: 'flux-basic.png' } : i === 5 ? { fixture: 'flux-lora.png', color: [61, 71, 90, 255] } : { graph }) })) });
  const address = new URL(FAKE);
  address.hostname = '127.0.0.2'; // re-probe capabilities after enabling fake deletion
  await json(ENGINE, '/api/collections', 'POST', { name: source, address: address.host });
  const page = await CDP.launch(9466, { windowSize: '1440,900' });
  const errors = await collectPageErrors(page);
  let checks = 0;
  const ok = text => { checks++; console.log('ok ' + text); };
  const state = expr => `(async()=>{const s=${STORE};return (${expr});})()`;
  const invoke = (name, args = {}) => page.evaluate(state(`s.handles.invoke(${q(name)}, ${q(args)})`));
  const frames = () => page.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  const size = (width, height) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const shot = async name => {
    if (!evidence) return;
    if (name !== 'failure') await page.poll('!document.querySelector("#statusStack .statuschip")');
    await frames();
    const png = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(evidence, name + '.png'), Buffer.from(png.data, 'base64'));
  };
  const comparisonShot = async name => {
    await shot(name);
    await shot(name + '-repeat');
  };
  const card = name => `.card[data-name="${name}"]`;
  const accepted = name => `document.querySelector('#diffStage[data-mode="full"] .dz-a img')?.src === ${q(ENGINE + entry(name) + '/bytes')} && document.querySelector('#diffStage .dz-a img')?.naturalWidth > 0`;
  const showInFeed = async name => {
    await page.evaluate(state(`(s.actions.ui.setWorkspace('anchors'), s.actions.current.set(${q(source)},${q(name)}), s.actions.feed.restoreToIndex(s.state.currentEntry().index))`));
    await page.poll(`document.querySelector(${q(card(name) + ' .media-box img')})?.naturalWidth > 0`);
  };
  const open = async name => {
    await page.clickAt(card(name) + ' .media-box img');
    await page.poll(accepted(name));
  };
  const openVisible = async name => {
    // clickAt deliberately recenters its target. That is a second scroll,
    // not the wheel whose direction these cases are meant to exercise.
    const point = await page.evaluate(`(()=>{
      const image=document.querySelector(${q(card(name) + ' .media-box img')});
      const r=image.getBoundingClientRect(),v=document.querySelector('#candidatesCol').getBoundingClientRect();
      const left=Math.max(r.left,v.left,0),right=Math.min(r.right,v.right,innerWidth);
      const top=Math.max(r.top,v.top,0),bottom=Math.min(r.bottom,v.bottom,innerHeight);
      if(right<=left||bottom<=top)throw Error('wheel target is not visible');
      return {x:(left+right)/2,y:(top+bottom)/2,top:document.querySelector('#candidatesCol').scrollTop};
    })()`);
    await page.mouse('mousePressed', point.x, point.y, { clickCount: 1, buttons: 1 });
    await page.mouse('mouseReleased', point.x, point.y, { clickCount: 1, buttons: 0 });
    await page.poll(accepted(name));
    assert.equal(await page.evaluate('document.querySelector("#candidatesCol").scrollTop'), point.top,
      'opening an already visible image cannot introduce another scroll');
  };
  const close = async () => {
    await page.clickAt('#diffClose');
    // The viewer stays mounted when closed; assert that it no longer renders.
    await page.poll('document.querySelector("#diff").hidden && !document.querySelector("#diffStage").getClientRects().length');
  };
  const menu = async () => {
    await page.clickAt('#menuBtn');
    await page.poll('!!document.querySelector("#menu")');
  };
  const settingsLayout = async width => {
    const geometry = await page.evaluate(`(() => {
      const label = document.querySelector('label[for="nextImage"]');
      const row = label.parentElement;
      const range = document.createRange();
      range.selectNodeContents(label);
      const l = label.getBoundingClientRect(), r = row.getBoundingClientRect();
      const s = label.control.getBoundingClientRect();
      const i = row.querySelector('.chevron-slot svg').getBoundingClientRect();
      return { width: innerWidth, lines: range.getClientRects().length,
        centerDelta: (l.top + l.bottom - s.top - s.bottom) / 2, gap: s.left - l.right,
        rowGap: parseFloat(getComputedStyle(row).columnGap), trailingGap: r.right - s.right,
        chevronGaps: [i.top - s.top, s.bottom - i.bottom, s.right - i.right] };
    })()`);
    assert.equal(geometry.width, width);
    assert.equal(geometry.lines, 1, 'Next image label must stay on one line');
    assert(Math.abs(geometry.centerDelta) < 0.5, 'label and Select share a centerline');
    assert(Math.abs(geometry.gap - geometry.rowGap) < 0.5 && Math.abs(geometry.trailingGap) < 0.5,
      'Select starts after the row gap and fills remaining width');
    assert(Math.max(...geometry.chevronGaps) - Math.min(...geometry.chevronGaps) <= 1,
      'Select chevron has uniform facing-edge gaps');
    console.log(`settings geometry ${q(geometry)}`);
  };
  const keyboard = async (key, vk) => page.keyTrusted(key, { code: key, vk });
  const setDirection = async value => {
    await menu();
    await page.clickAt('#nextImage');
    await keyboard('Home', 36);
    for (let i = 0; i < ['older', 'newer', 'auto'].indexOf(value); i++) await keyboard('ArrowDown', 40);
    await keyboard('Enter', 13);
    await page.poll(`document.querySelector('#nextImage').value === ${q(value)}`);
    await page.poll(`(async()=> (await (await fetch('/api/settings/core.ui')).json()).nextImage === ${q(value)})()`);
    await page.clickAt('#menuBtn');
  };
  const judgment = async (name, field, expected) => {
    // Unsetting a boolean omits it from the persisted wire representation.
    await page.poll(`(async()=> ((await (await fetch(${q(entry(name))})).json()).judgment?.[${q(field)}] ?? false) === ${q(expected)})()`);
  };
  const setDownvoteHides = async value => {
    await menu();
    const checkbox = '#menu label[title^="thumbs-down"] input';
    await page.poll(`!!document.querySelector(${q(checkbox)})`);
    if (await page.evaluate(`document.querySelector(${q(checkbox)}).checked`) !== value) await page.clickAt('#menu label[title^="thumbs-down"]');
    await page.poll(state(`s.state.judgmentPrefs.downvoteHides === ${value}`));
    await page.poll(`(async()=> (await (await fetch('/api/settings/core.judgment')).json()).downvoteHides === ${value})()`);
    await page.clickAt('#menuBtn');
  };
  const press = async (selector, name, field, expected) => {
    // The real click must not retire the focused button when its data changes.
    await page.evaluate(`(() => {const b = document.querySelector(${q(selector)});window.feedbackButton = b;
      window.feedbackPeers = [...b.parentElement.querySelectorAll('button')];b.focus();})()`);
    await page.clickAt(selector);
    await judgment(name, field, expected);
    const pressed = field === 'vote' || expected;
    await page.poll(`(document.querySelector(${q(selector)}).getAttribute('aria-pressed') === 'true') === ${pressed}`);
    await frames();
    assert.equal(await page.evaluate(`window.feedbackButton === document.querySelector(${q(selector)}) && document.activeElement === window.feedbackButton`), true,
      `${selector} must retain its DOM identity and focus when the same image's judgment settles`);
    assert.equal(await page.evaluate('window.feedbackPeers.every(b => b.isConnected)'), true, `${selector}: same-image sibling buttons stay mounted`);
  };
  const actionColours = async (selector, active = [], viewer = false) => {
    await page.mouse('mouseMoved', 300, 400);
    const accents = { variations: '--foreground-mid', down: '--negative', up: '--positive', favorite: '--attention',
      bookmark: '--primary', download: '--foreground-mid', delete: '--negative' };
    const colors = await page.evaluate(`(() => {
      const probe = document.createElement('span');
      document.body.append(probe);
      try {
        return [...document.querySelectorAll(${q(selector + ' button')})].map((b, i) => {
          const variant = ${q(catalog)}[i], token = ${q(accents)}[variant], active = ${q(active)}.includes(variant);
          probe.style.color = active ? 'var(' + token + ')' : 'color-mix(in srgb, var(' + token + ') 55%, transparent)';
          const style = getComputedStyle(b), expected = getComputedStyle(probe).color;
          const drawable = [...b.querySelectorAll('svg path:not([stroke="none"])')];
          return { variant, actual: style.color, expected, bg: style.backgroundColor,
            filled: drawable.length > 0 && drawable.every(p => getComputedStyle(p).fill === expected) };
        });
      } finally { probe.remove(); }
    })()`);
    assert.equal(colors.length, catalog.length);
    for (const c of colors) {
      assert.equal(c.actual, c.expected, `${c.variant} ${active.includes(c.variant) ? 'active' : 'idle'} accent`);
      if (viewer) assert.equal(c.bg, 'rgba(0, 0, 0, 0)', `${c.variant} should not have a generic active disc`);
      if (active.includes(c.variant)) assert(c.filled, `${c.variant} active glyph fill`);
    }
  };
  const noButtons = async label => {
    await frames();
    assert.equal(await page.evaluate(`document.querySelector(${q(row)})`), null, label);
  };
  const layout = async width => {
    const geometry = await page.evaluate(`(()=>{const rect=e=>e.getBoundingClientRect(),barEl=document.querySelector('#diffBar'),bar=rect(barEl),
      groupEl=document.querySelector(${q(row)}),group=rect(groupEl),
      keys=rect(document.querySelector('#diffKeysBtn')), buttons=[...document.querySelectorAll(${q(row + ' button')})].map(e=>{
         const b=rect(e),i=rect(e.querySelector('svg'));return {x:b.x,right:b.right,y:b.y,w:b.width,h:b.height,gaps:[i.x-b.x,b.right-i.right,i.y-b.y,b.bottom-i.bottom]};});
      return {bar:[bar.x,bar.right],group:group.x,padding:[barEl,groupEl].map(e=>parseFloat(getComputedStyle(e).paddingLeft)),
        keys:[keys.x,keys.right,keys.y,keys.width,keys.height],buttons};})()`);
    const [first] = geometry.buttons;
    console.log(`geometry ${width}: ${q(geometry)}`);
    assert(Math.abs(geometry.group - geometry.bar[0] - geometry.padding[0]) <= 1);
    assert(Math.abs(first.x - geometry.group - geometry.padding[1]) <= 1);
    assert(geometry.keys[1] <= width && geometry.keys[0] >= geometry.buttons.at(-1).right);
    for (const b of geometry.buttons) {
      assert.deepEqual([b.y, b.w, b.h], geometry.keys.slice(2));
      assert(b.gaps.every(gap => gap >= 3));
      assert(Math.abs(b.gaps[0] - b.gaps[1]) <= 1 && Math.abs(b.gaps[2] - b.gaps[3]) <= 1);
    }
  };
  const openPair = async (a, b) => {
    await page.goto(`${ENGINE}/diff?subject=a#${source}#${a}:${source}#${b}`);
    await page.poll(state(`s.state.diff.open && s.state.diffPair().b?.file === ${q(b)}`));
  };
  const pairLoaded = () => page.poll(`[...document.querySelectorAll('#diffStage img')].filter(i=>i.naturalWidth>0).length >= 2`);
  const info = '.infoimg[data-file="feedback-input.png"] img';
  const barGeometry = () => page.evaluate(`(() => {
    const rect = el => el?.getClientRects().length ? el.getBoundingClientRect().toJSON() : null;
    const get = selector => rect(document.querySelector(selector));
    return { bar: get('#diffBar'), left: get('#diffCtl'), row: get(${q(row)}),
      modes: get('#diffModes'), keys: get('.viewer-keys'), side: get('.viewer-side-slot .dz-sidebtn'),
      opacity: get('#diffCtl .dz-active-op'), alignment: get('#diffAlignment'), close: get('#diffClose'),
      controls: [...document.querySelectorAll('#diffCtl .viewer-control-slot')]
        .filter(slot => slot.firstElementChild).map(rect).filter(Boolean) };
  })()`);
  const barIssues = ({ bar, left, row, modes, keys, side, opacity, alignment, controls }, { feedback, paired, comparison = false }) => {
    const issues = [];
    const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const inside = (a, b) => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
    if (!!row !== feedback) issues.push('wrong feedback row presence');
    if (!!modes !== paired) issues.push('wrong mode switch presence');
    if (!!side !== comparison) issues.push('wrong comparison side presence');
    if (!!alignment !== comparison) issues.push('wrong comparison alignment presence');
    if (!!opacity !== comparison) issues.push('wrong comparison opacity presence');
    if (modes) {
      const drift = (modes.left + modes.right - bar.left - bar.right) / 2;
      if (Math.abs(drift) > 1) issues.push(`mode centre drift: ${drift}px`);
    }
    if (!keys) issues.push('keys button missing');
    const leftItems = [['row', row], ...controls.map((rect, i) => [`control ${i + 1}`, rect])].filter(([, rect]) => rect);
    for (const [name, rect] of leftItems) if (!inside(rect, left)) issues.push(`${name} escapes left column`);
    const items = [...leftItems, ['modes', modes], ['keys', keys]].filter(([, rect]) => rect);
    for (const [i, [name, rect]] of items.entries()) {
      if (!inside(rect, bar)) issues.push(`${name} escapes bar`);
      for (const [other, otherRect] of items.slice(0, i)) if (overlaps(rect, otherRect)) issues.push(`${name} overlaps ${other}`);
    }
    return issues;
  };
  const checkBar = async (name, state) => assert.deepEqual(barIssues(await barGeometry(), state), [], name);

  const checkCoalescedWheel = async () => {
    const results = [];
    await setDownvoteHides(true);
    await setDirection('newer');
    await setDirection('auto');
    try {
      for (const preserve of ['default', false]) for (const expired of [false, true]) for (const initial of [-1, 1]) {
        await page.evaluate(state(`s.actions.judgments.dispatch(${q(id(file(2)))},{type:'set',patch:{vote:null}})`));
        await judgment(file(2), 'vote', false);
        await page.evaluate('window.scrollOrderReload=true');
        await page.send('Page.reload', { ignoreCache: true });
        await page.poll('!window.scrollOrderReload&&document.readyState==="complete"');
        await page.poll(state('s.state.images.length>=11&&!!s.state.currentEntry()'));
        await showInFeed(file(7)); await open(file(7));
        await page.evaluate(state(`s.actions.diff.step(${initial})`));
        await page.poll(accepted(file(7 + initial))); await close();
        await showInFeed(file(8));
        await page.poll(state('s.state.feedActivity()==="settled"'));
        // One JS turn: no native scroll event can publish the restore before
        // the accepted wheel moves. No product-only diagnostic seam is needed.
        const order = await page.evaluate(state(`(()=>{
          const col=document.querySelector('#candidatesCol'),before=s.state.feedScrollTop();
          s.actions.current.set(${q(source)},${q(file(2))});
          s.actions.feed.restoreToIndex(s.state.currentEntry().index,${preserve === 'default' ? 'undefined' : '{preserveCurrent:false}'});
          const restored=col.scrollTop,activity=s.state.feedActivity();
          window.scrollOrderNow=Date.now;
          if(${expired})Date.now=()=>window.scrollOrderNow()+1000;
          const admission=s.actions.feed.wheel({media:false,ctrl:false,dx:0,dy:42,cancelable:true});
          col.scrollTop+=42;
          return {before,restored,activity,admission,applied:col.scrollTop,published:s.state.feedScrollTop()};
        })()`));
        assert(order.before > order.applied, 'restore moved upward despite the older wheel');
        assert.equal(order.published, order.before, 'native restore event is still undelivered');
        assert.equal(order.activity, 'settled', 'activity alone cannot acknowledge a restore');
        assert.equal(order.applied, order.restored + 42);
        assert.equal(order.admission.prevent, false);
        await page.poll(state(`s.state.feedScrollTop()===${order.applied}&&s.state.feedActivity()==="settled"`));
        await page.evaluate('Date.now=window.scrollOrderNow;delete window.scrollOrderNow');
        await page.poll(`document.querySelector(${q(card(file(2)) + ' .media-box img')})?.naturalWidth>0`);
        await openVisible(file(2)); await page.clickAt(row + ' .down'); await judgment(file(2), 'vote', 'down');
        await page.poll(accepted(file(3)));
        results.push({ preserve, expired, initial, order, replacement: file(3) });
        if (evidence) fs.writeFileSync(path.join(evidence, 'coalesced-wheel.json'), q(results));
        await close();
      }
    } finally {
      await page.evaluate('if(window.scrollOrderNow){Date.now=window.scrollOrderNow;delete window.scrollOrderNow}');
    }
    await page.evaluate(state(`s.actions.judgments.dispatch(${q(id(file(2)))},{type:'set',patch:{vote:null}})`));
    await judgment(file(2), 'vote', false);
    await setDownvoteHides(false);
    await showInFeed(file(4));
    ok('all eight same-turn restore/wheel orders select the older accepted image');
  };

  try {
    const target = file(4), neighbor = file(5);
    await size(1440, 900);
    await page.goto(`${ENGINE}/#${source}#${target}`);
    await page.poll(state('s.state.images.length >= 11'));
    assert.deepEqual(await page.evaluate(state('s.state.images.slice(0,11).map(e=>e.filename)')), names);
    await setDownvoteHides(false);
    await showInFeed(target);
    await checkCoalescedWheel();
    const describe = selector => page.evaluate(`[...document.querySelectorAll(${q(selector + ' button')})].map(b=>({variant:b.classList[1],title:b.title,svg:b.querySelector('svg')?.innerHTML,pressed:b.getAttribute('aria-pressed')}))`);
    const cardButtons = await describe(card(target) + ' .btnwrap');
    assert.deepEqual(cardButtons.map(b => b.variant), catalog);
    await open(target);
    const baseline = process.argv.includes('--capture-bar-baseline');
    if (baseline || process.argv.includes('--capture-bar')) {
      const matrix = [];
      const capture = async (name, state) => {
        for (const [width, height] of [[1440, 900], [600, 800]]) {
          await size(width, height);
          await page.mouse('mouseMoved', width / 2, height / 2);
          await frames();
          const label = `${name}-${width}x${height}`;
          const geometry = await barGeometry();
          const issues = barIssues(geometry, state);
          console.log(`${label}: ${issues.join('; ') || 'geometry passes'}`);
          matrix.push(...issues.map(issue => `${label}: ${issue}`));
          if (evidence) fs.writeFileSync(path.join(evidence, label + '.json'), q(geometry));
          await comparisonShot(label);
        }
        await size(1440, 900);
        await frames();
      };
      await capture('full-no-partner', { feedback: !baseline, paired: false });
      await close();
      await showInFeed(file(7));
      await page.evaluate(state(`s.actions.ui.setWorkspace('details')`));
      await page.poll(`document.querySelector(${q(info)})?.naturalWidth > 0`);
      await open(file(7));
      assert.deepEqual(await page.evaluate(state('s.state.diffPair().b')), { source: `input:${source}`, file: 'feedback-input.png' });
      await capture('full-info-partner', { feedback: !baseline, paired: true });
      await invoke('workbench.mode', { mode: 'split' });
      await page.poll('!!document.querySelector("#diffStage[data-mode=split]")');
      await pairLoaded();
      await capture('split-info-partner', { feedback: false, paired: true, comparison: true });
      if (!baseline) assert.deepEqual(matrix, [], 'bar geometry across capture matrix');
      return;
    }
    // Use identical states on the baseline and feature builds for pixel review.
    if (process.argv.includes('--capture-comparison')) {
      await page.mouse('mouseMoved', 720, 450);
      await comparisonShot('full-default');
      await size(600, 800);
      await frames();
      await size(1440, 900);
      const hit = await page.evaluate(`(() => { const b = document.querySelector('#diffClose');
        const r = b.getBoundingClientRect();
        return [innerWidth, innerHeight, b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))]; })()`);
      assert.deepEqual(hit, [1440, 900, true]);
      await close();
      assert(await page.evaluate(state('!s.state.diff.open')));
      console.log('PASS close after 1440 -> 600 -> 1440: button hit-test succeeds, stage stays mounted and hidden');
      await invoke('prefetch.enabled', { value: false });
      await page.poll(state('!s.state.scraper?.enabled'));
      await menu();
      await page.mouse('mouseMoved', 720, 450);
      await comparisonShot('settings-default');
      await openPair(target, neighbor);
      await invoke('workbench.mode', { mode: 'split' });
      await page.poll('!!document.querySelector("#diffStage[data-mode=split]")');
      await pairLoaded();
      await comparisonShot('comparison-default');
      return;
    }
    const viewerButtons = await describe(row);
    await checkBar('Full feed without partner', { feedback: true, paired: false });
    // Viewer skin may use a different size class; icon drawings and copy must match.
    assert.deepEqual(viewerButtons, cardButtons, 'Full feed viewer shares the card action catalogue');
    await actionColours(card(target) + ' .btnwrap');
    await actionColours(row, [], true);
    ok('Full feed row: same order, titles, icons and default state');

    await page.clickAt(row + ' .variations');
    await page.poll('!!document.querySelector(".vz-panel")');
    assert((await page.evaluate('document.querySelector(".vz-panel").innerText')).includes(target), 'Variations uses the displayed filename');
    await page.key('Escape');
    await page.poll('!document.querySelector(".vz-panel")');
    await page.clickAt(row + ' .down');
    await judgment(target, 'vote', 'down');
    await page.poll(accepted(target));
    await page.poll(`document.querySelector(${q(row + ' .down')}).getAttribute('aria-pressed') === 'true'`);
    await actionColours(row, ['down'], true);
    await press(row + ' .up', target, 'vote', 'up');
    await page.clickAt(row + ' .favorite');
    await judgment(target, 'favorite', true);
    await page.clickAt(row + ' .bookmark');
    await judgment(target, 'bookmark', true);
    assert((await json(ENGINE, entry(neighbor))).judgment?.vote == null);
    await page.poll(`[...document.querySelectorAll(${q(row + ' [aria-pressed=true]')})].length === 3`);
    await actionColours(row, ['up', 'favorite', 'bookmark'], true);
    ok('Full feed row uses neutral actions, muted idle accents and matching filled active accents');
    ok('Variations, down, up, star and bookmark use the shown image; active states render');

    const downloads = fs.mkdtempSync(path.join(evidence || process.env.TMPDIR, 'feedback-download-'));
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await page.clickAt(row + ' .download');
    const downloaded = path.join(downloads, `${source}#${target}`);
    for (let i = 0; i < 100 && !fs.existsSync(downloaded); i++) await sleep(50);
    assert.deepEqual(fs.readFileSync(downloaded), Buffer.from(await (await fetch(ENGINE + entry(target) + '/bytes')).arrayBuffer()));
    ok('download delivers original bytes of the shown image');
    await page.mouse('mouseMoved', 720, 450);
    await comparisonShot('full-1440');
    await layout(1440);
    const bookmark = await page.evaluate(`document.querySelector(${q(row + ' .bookmark')}).getBoundingClientRect().toJSON()`);
    await page.mouse('mouseMoved', bookmark.x + bookmark.width / 2, bookmark.y + bookmark.height / 2);
    await shot('full-hover');
    await page.mouse('mouseMoved', 720, 450);
    await keyboard('Tab', 9);
    await page.evaluate(`document.querySelector(${q(row + ' .bookmark')}).focus()`);
    await page.poll(`document.querySelector(${q(row + ' .bookmark')}).matches(':focus-visible')`);
    await shot('full-focus');
    await page.evaluate('document.activeElement.blur()');
    // No minimum is documented; exercise a narrow workbench viewport.
    await size(600, 800);
    await layout(600);
    await comparisonShot('full-minimum');
    await size(1440, 900);
    await close();
    await showInFeed(target);
    await press(card(target) + ' .favorite', target, 'favorite', false);
    ok('same-image viewer and card actions retain focused buttons through persistence');
    await menu();
    assert.deepEqual(await page.evaluate(`[...document.querySelector('#nextImage').options].map(o=>o.text)`), ['Older', 'Newer', 'Auto']);
    assert.equal(await page.evaluate(`document.querySelector('#nextImage').value`), 'auto');
    await settingsLayout(1440);
    await size(600, 800);
    await frames();
    await settingsLayout(600);
    await size(1440, 900);
    await frames();
    await page.clickAt('#menuBtn');
    await setDirection('newer');
    await page.evaluate('window.beforeReload = true');
    await page.send('Page.reload', { ignoreCache: true });
    await page.poll('!window.beforeReload && document.readyState === "complete"');
    // Feed position can settle to a different entry before reload; this setting is independent of it.
    await page.poll(state(`s.state.nextImage === 'newer'`));
    await page.poll(state('s.state.images.length >= 11 && !!s.state.currentEntry() && s.state.feedActivity() === "settled"'));
    await menu();
    assert.equal(await page.evaluate(`document.querySelector('#nextImage').value`), 'newer');
    await page.clickAt('#menuBtn');
    ok('settings options, default and persisted value after reload');
    await json(ENGINE, '/api/settings/core.ui', 'PATCH', { nextImage: 'invalid' });
    await page.evaluate('window.beforeReload = true');
    await page.send('Page.reload', { ignoreCache: true });
    await page.poll('!window.beforeReload && document.readyState === "complete"');
    await page.poll(state('s.state.images.length >= 11 && !!s.state.currentEntry()'));
    await menu();
    assert.equal(await page.evaluate(`document.querySelector('#nextImage').value`), 'auto');
    await page.clickAt('#menuBtn');
    await setDirection('newer');
    ok('invalid stored Next image normalizes to Auto');

    const travel = async delta => {
      const start = await page.evaluate('document.querySelector("#candidatesCol").scrollTop');
      const point = await page.evaluate(`(()=>{const r=document.querySelector('#candidatesCol').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await page.mouse('mouseWheel', point.x, point.y, { deltaY: delta });
      await page.poll(`(document.querySelector('#candidatesCol').scrollTop-${start})*${Math.sign(delta)}>0`);
      await page.poll(state(`s.state.feedActivity() === 'settled'`));
    };
    const remove = async (start, expected, action, mode, wheel) => {
      await showInFeed(start);
      if (wheel) {
        await page.poll(state(`s.state.feedActivity() === 'settled'`));
        await travel(wheel);
      }
      if (wheel) await openVisible(start);
      else await open(start);
      await page.clickAt(row + ' .' + action);
      if (action === 'delete') {
        await page.poll('!!document.querySelector("#confirmPanel .confirm-ok")');
        assert((await page.evaluate('document.querySelector("#confirmPanel").innerText')).includes(start));
        await page.clickAt('#confirmPanel .confirm-ok');
      } else await judgment(start, 'vote', 'down');
      await page.poll(accepted(expected)).catch(async error => {
        console.error('replacement observed:', await page.evaluate(state(`s.state.current()`)));
        throw error;
      });
      assert.equal(await page.evaluate(state('s.state.currentEntry()?.entry.id')), id(expected));
      if (action === 'delete') assert(!(await json(FAKE, '/api/assets_plus/output/list').then(list => q(list))).includes(start));
      await page.poll(`!!document.querySelector(${q(row + ' .up')})`);
      const priorBookmark = !!(await json(ENGINE, entry(expected))).judgment?.bookmark;
      await page.clickAt(row + ' .bookmark');
      await judgment(expected, 'bookmark', !priorBookmark);
      if (action === 'down') await judgment(start, 'vote', 'down');
      ok(`${mode}: ${action} ${start} -> ${expected}, viewer stays open`);
      await close();
    };
    // Use the real setting checkbox, leaving travel independent of fixture setup.
    await setDownvoteHides(true);
    await remove(file(4), file(3), 'delete', 'Newer');
    await setDirection('older');
    await remove(file(6), file(7), 'down', 'Older');
    await setDirection('auto');
    await remove(file(2), file(3), 'down', 'Auto after wheel older', 42);
    await remove(file(8), file(7), 'down', 'Auto after wheel newer', -42);

    await showInFeed(file(7));
    await page.evaluate(state(`s.actions.ui.setWorkspace('details')`));
    await page.poll(`document.querySelector(${q(info)})?.naturalWidth > 0`);
    const feedbackButtons = async (partnerSource, partnerFile) => {
      await open(file(7));
      assert.deepEqual(await page.evaluate(state('s.state.diffPair().b')), { source: partnerSource, file: partnerFile });
      assert.equal(await page.evaluate(state('s.state.diff.subject')), 'a');
      for (const [width, height] of [[600, 800], [1440, 900]]) {
        await size(width, height);
        await frames();
        await checkBar(`Full feed with ${partnerSource} partner at ${width}px`, { feedback: true, paired: true });
      }
      const buttons = await page.evaluate(`document.querySelectorAll(${q(row + ' button')}).length`);
      await close();
      return buttons;
    };
    const withInput = await feedbackButtons(`input:${source}`, 'feedback-input.png');
    await page.clickAt(info);
    await page.poll('document.querySelector("#diff:not([hidden]) #diffStage[data-mode=full] .dz-b img")?.naturalWidth > 0');
    await noButtons('info input Full');
    await close();

    await page.evaluate(`(async()=>{const s=${STORE},b=await(await fetch(${q(entry(neighbor) + '/bytes')})).blob();
      await s.actions.anchors.addFiles([new File([b],'feedback-anchor.png',{type:'image/png'})]);s.actions.ui.setWorkspace('anchors');})()`);
    await page.poll(`document.querySelector('.anchor[data-name="feedback-anchor.png"] img')?.naturalWidth > 0`);
    const withAnchor = await feedbackButtons('anchor', 'feedback-anchor.png');
    await page.clickAt('.anchor[data-name="feedback-anchor.png"] img');
    await page.poll('document.querySelector("#diff:not([hidden]) #diffStage[data-mode=full] .dz-b img")?.naturalWidth > 0');
    await noButtons('pinned Full');
    await close();
    assert.deepEqual({ withInput, withAnchor }, { withInput: catalog.length, withAnchor: catalog.length },
      'feed Full feedback remains visible with either default comparison partner');
    ok('Full feed feedback with an info input or anchor as the comparison partner');
    await openPair(file(3), neighbor);
    for (const mode of ['two-up', 'one-up', 'split', 'difference']) {
      await invoke('workbench.mode', { mode });
      await page.poll(`!!document.querySelector('#diffStage[data-mode=${mode}]')`);
      await noButtons('paired ' + mode);
      await checkBar(mode, { feedback: false, paired: true, comparison: true });
      if (mode === 'split') {
        await pairLoaded();
        await shot('comparison');
      }
    }
    ok('no feedback in info input or pinned Full, or in comparison modes');
    await invoke('workbench.mode', { mode: 'full' });
    await page.poll(accepted(file(3)));
    const identities = await page.evaluate(`(async () => {
      const s = ${STORE}, old = s.actions.diff.resolve(s.state.diffPair().a);
      const project = () => ({ name: s.state.viewerFeedbackEntry()?.filename ?? null,
        feedback: s.state.diffPresentation().feedbackAvailable, follows: s.state.diffPresentation().feedContinuation });
      const result = [];
      const fakeFrame = resource => s.actions.diff.registerDisplay(() => ({ a: { resource }, b: { resource } }));
      const retireOld = fakeFrame(old);
      s.actions.current.set(${q(source)}, ${q(neighbor)});
      result.push(project());
      retireOld();
      fakeFrame({ ...old, stamp: 'retired-source' });
      result.push(project());
      fakeFrame({ ...old, session: old.session - 1 });
      result.push(project());
      fakeFrame(old);
      s.actions.diff.setCol('right');
      result.push(project());
      return result;
    })()`);
    assert.deepEqual(identities, [
      { name: file(3), feedback: true, follows: true },
      { name: null, feedback: false, follows: true },
      { name: null, feedback: false, follows: true },
      { name: null, feedback: false, follows: false },
    ], 'accepted feed frame and intended feed continuation are independent; right output is not feed-owned');
    ok('feedback follows accepted identity and rejects retired source/session and right output');
    assert.deepEqual(errors, [], 'no uncaught page errors');
    console.log(`PASS ${checks} Chromium checks`);
  } catch (error) {
    console.error(error);
    await shot('failure').catch(() => {});
    process.exitCode = 1;
  } finally { page.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
