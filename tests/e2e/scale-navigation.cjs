// Slow inventory/media only after the app's module graph has loaded.
// Chromium can strand module requests started under network emulation.
async function navigateWithSlowData(page, url, throughput) {
  const original = page.ws.onmessage;
  const held = new Set();
  let releasing = false;
  const pending = [];
  let inventoryArrived;
  const firstInventory = new Promise(resolve => { inventoryArrived = resolve; });
  page.ws.onmessage = event => {
    original(event);
    const message = JSON.parse(event.data);
    if (message.method !== 'Fetch.requestPaused') return;
    const requestId = message.params.requestId;
    if (releasing) pending.push(page.send('Fetch.continueRequest', { requestId }));
    else { held.add(requestId); inventoryArrived(); }
  };
  try {
    await page.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
    await page.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/collections/*/entries?inventory=1*', requestStage: 'Request' }],
    });
    await page.goto(url);
    // This intentionally held inventory must not block the first-load guard.
    await page.poll(`(async()=>{await import('/main.js');return !!document.querySelector('#chrome')})()`,
      20000, 50, { firstLoad: 'counts' });
    let deadline;
    try {
      await Promise.race([firstInventory, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('initial inventory request was not intercepted')), 20000);
      })]);
    } finally { clearTimeout(deadline); }
    await page.send('Network.emulateNetworkConditions', {
      offline: false, latency: 3, downloadThroughput: throughput, uploadThroughput: throughput / 2,
    });
    releasing = true;
    for (const requestId of held) await page.send('Fetch.continueRequest', { requestId });
    await Promise.all(pending);
    console.log('scale navigation: modules ready before slow inventory release', { held: held.size });
  } finally {
    try { await page.send('Fetch.disable'); }
    finally { page.ws.onmessage = original; }
  }
}

module.exports = { navigateWithSlowData };
