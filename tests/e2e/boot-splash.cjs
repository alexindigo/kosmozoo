const assert = require('node:assert/strict');

// Runs inside the document before its modules. Capture the first chrome
// insertion in the same mutation delivery, before controller latency or the
// stylesheet fallback can separate the state and colour observations.
function observeFirstChrome(environment = globalThis) {
  const { document, MutationObserver } = environment;
  function record() {
    if (environment.__bootFirstChrome || !document.querySelector('#chrome')) return;
    const splash = document.querySelector('#bootSplash');
    const spinner = document.querySelector('.boot-spinner');
    const style = splash && environment.getComputedStyle(splash);
    const ring = spinner && environment.getComputedStyle(spinner);
    environment.__bootFirstChrome = {
      at: environment.performance.now(),
      splashPresent: !!splash,
      splashDisplay: style?.display ?? null,
      colours: style && ring ? [style.backgroundColor, style.color, ring.borderRightColor, ring.borderTopColor] : null,
    };
    observer.disconnect();
  }
  const observer = new MutationObserver(record);
  observer.observe(document, { childList: true, subtree: true });
  record();
}

function appStylesApplied(document = globalThis.document) {
  const link = document.querySelector('link[data-app-style][href="/css/app.css"]');
  return !!link?.sheet && link.media === 'all';
}

module.exports = { observeFirstChrome, appStylesApplied };

if (require.main === module) require('./loading-harness.cjs').run(async ({ page, release, waitHeld, shot, ENGINE }) => {
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/main.js' }] });
  await page.goto(ENGINE + '/#fake');
  await waitHeld();
  for (const [width, height] of [[1440, 900], [800, 600]]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await page.poll(`document.querySelector('#bootSplash img')?.complete && document.querySelector('#bootSplash img').naturalWidth>=256`, 10000, 50, { firstLoad: "counts" });
    const geometry = await page.evaluate(`(()=>{const splash=document.querySelector('#bootSplash');if(!splash)return null;const b=splash.querySelector('.boot-brand').getBoundingClientRect(),s=splash.querySelector('.boot-spinner').getBoundingClientRect(),im=splash.querySelector('img'),i=im.getBoundingClientRect(),n=splash.querySelector('.boot-name'),r=n.getBoundingClientRect();return{brand:[b.x+b.width/2,b.y+b.height/2],logoCenter:i.x+i.width/2,nameCenter:r.x+r.width/2,spinnerCenter:s.x+s.width/2,spinner:s.y+s.height/2,naturalWidth:im.naturalWidth,logoWidth:i.width,logoHeight:i.height,name:n.textContent,fontSize:getComputedStyle(n).fontSize,fontWeight:getComputedStyle(n).fontWeight,status:splash.querySelector('[role="status"]').textContent,background:getComputedStyle(splash).backgroundColor}})()`);
    assert(geometry, 'static boot splash visible while main module is held');
    assert(Math.abs(geometry.brand[0] - width / 2) <= 1 && Math.abs(geometry.brand[1] - height / 2) <= 1, 'brand centered within 1px');
    assert(geometry.naturalWidth >= 256 && geometry.logoWidth === 160 && geometry.logoHeight === 160, 'large hi-res logo with declared stable size');
    assert.equal(geometry.name, 'kosmozoo');
    assert.equal(geometry.fontSize, '24px');
    assert.equal(geometry.fontWeight, '700');
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('.boot-brand')).gap`), '24px', 'wordmark size and brand gap share one token');
    for (const center of [geometry.logoCenter, geometry.nameCenter, geometry.spinnerCenter]) assert(Math.abs(center - width / 2) <= 1, 'logo, wordmark and spinner share viewport center');
    assert.equal(geometry.background, 'rgb(17, 17, 17)');
    assert.equal(geometry.status, 'Loading Kosmozoo');
    assert(geometry.spinner / height >= .75 && geometry.spinner / height <= .85, 'spinner centered in the lower flex slot');
    console.log('ok splash geometry', width, height, geometry);
    await shot(`loading-splash-${width}x${height}`);
  }
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.evaluate(`new Promise(requestAnimationFrame)`);
  assert.equal(await page.evaluate(`document.querySelector('#bootSplash').getAnimations({subtree:true}).length`), 0);
  await release();
  await page.poll(`!!document.querySelector('#chrome') && !document.querySelector('#bootSplash')`, 15000);
  console.log('ok splash removed after mount; reduced motion has no animation');
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/css/app.css' }] });
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(${observeFirstChrome.toString()})()`,
  });
  try {
    await page.send('Page.reload', { ignoreCache: true });
    await waitHeld();
    // The order is already recorded in-page; retrieving it is ordinary
    // first-load readiness, not a live observation whose clock must count.
    const first = await page.poll(`window.__bootFirstChrome`);
    console.log('FIRST_CHROME', JSON.stringify(first));
    assert(first.splashPresent && first.splashDisplay === 'flex', 'inline splash paints without app CSS and remains until styles apply');
    const fallback = first.colours;
    // Captures describe their capture time, not the earlier ordering event.
    // The app's own fallback may already have retired the splash by now.
    await shot('loading-splash-fallback');
    await shot('loading-splash-fallback-detail', { x: 300, y: 230, width: 200, height: 280, scale: 2 });
    await release(); await page.send('Fetch.disable');
    // Splash retirement can precede CSS after its fallback. Compare colours
    // only once the released stylesheet has actually applied.
    await page.poll(`(${appStylesApplied.toString()})()`);
    await page.poll(`!document.querySelector('#bootSplash')`);
    const palette = await page.evaluate(`(()=>{const p=document.createElement('span');document.body.append(p);const values=['--background','--foreground','--border','--foreground-mid'].map(t=>{p.style.color='var('+t+')';return getComputedStyle(p).color});p.remove();return values})()`);
    assert.deepEqual(fallback, palette, 'inline fallback equals real background/foreground/border/foreground-mid tokens');
    console.log('ok fallback equals applied palette', palette);
    console.log('ok delayed stylesheet retains splash after mount, then normal fade retires it');
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
});
