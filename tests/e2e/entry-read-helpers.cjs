const assert = require('node:assert/strict');

function canonicalEntryUrl(url) {
  const address = new URL(url);
  address.searchParams.delete('priority');
  address.searchParams.delete('_r');
  return address.href;
}

function entryReadCallers(stack) {
  const names = [];
  for (let current = stack; current; current = current.parent) {
    names.push(...(current.callFrames ?? []).map(frame => frame.functionName));
  }
  return names;
}

function recordEntryRead(network, method, params, phase) {
  const request = network.get(params?.requestId);
  if (method === 'Network.requestWillBeSent' &&
      (params.request.method === 'PUT' || params.request.url.includes('/inspect-image/'))) {
    network.set(params.requestId, { id: params.requestId, url: params.request.url, method: params.request.method, type: params.type, mutation: true,
      phase, callers: entryReadCallers(params.initiator?.stack),
      contentType: Object.entries(params.request.headers ?? {}).find(([key]) => key.toLowerCase() === 'content-type')?.[1] });
  } else if (method === 'Network.requestWillBeSent' && /\/entries\/[^/]+\/bytes(?:\?|$)/.test(params.request.url)) {
    const { url, method: verb } = params.request;
    const entry = { id: params.requestId, url, method: verb, type: params.type };
    if (verb === 'GET' && params.type !== 'Image') {
      entry.phase = phase;
      entry.callers = entryReadCallers(params.initiator?.stack);
      entry.initiator = params.initiator;
    }
    network.set(params.requestId, entry);
  } else if (request && method === 'Network.responseReceived') {
    request.status = params.response.status;
    request.length = Number(Object.entries(params.response.headers).find(([key]) => key.toLowerCase() === 'content-length')?.[1]);
  } else if (request && method === 'Network.loadingFinished') {
    request.settled = 'finished';
  } else if (request && method === 'Network.loadingFailed') {
    request.settled = 'failed';
    request.error = params.errorText;
  }
}

async function waitForEntryReads(network, expected, { timeout = 10000, now = Date.now,
  wait = () => new Promise(resolve => setTimeout(resolve, 20)) } = {}) {
  const until = now() + timeout;
  while (now() < until) {
    const gets = [...network.values()].filter(request => request.type !== 'Image' && request.method === 'GET');
    if (gets.length >= expected.length && gets.every(request => request.settled)) return assertExactEntryReads(network, expected);
    await wait();
  }
  throw new Error('Entry reads did not settle: ' + JSON.stringify([...network.values()]));
}

function assertExactEntryReads(network, expected) {
  const entries = [...network.values()].filter(request => request.type !== 'Image');
  assert.deepEqual(entries.filter(request => request.mutation), [], 'reference membership performs no browser PUT or image inspection');
  const gets = entries.filter(request => request.method === 'GET');
  assert.deepEqual(gets.map(({ phase, url, length, status, settled }) => ({ phase, url, length, status, settled })),
    expected.map(({ phase, url, bytes, status = 200, settled = 'finished' }) => ({ phase, url, length: bytes, status, settled })),
    'only the exact qualified selection and rotation reads occurred, not count GETs');
  for (const [index, get] of gets.entries()) {
    assert(get.callers.includes(expected[index].caller), `${get.phase}: originalBytes consumer ${expected[index].caller}; got ${get.callers.join(' -> ')}`);
  }
  return entries;
}

function assertExplicitFileInspections(network, expected) {
  const inspections = [...network.values()].filter(request => request.mutation);
  assert.deepEqual(inspections.map(({phase,url,method,type,status,settled}) => ({phase,url,method,type,status,settled})),
    expected.map(({phase,url}) => ({phase,url,method:'POST',type:'Fetch',status:200,settled:'finished'})),
    'only the exact explicitly created native Files are inspected');
  for (const request of inspections) {
    assert(request.callers.includes('inspectImage'), 'native File comparison consumer');
    assert.match(request.contentType, /^multipart\/form-data; boundary=/);
  }
  return inspections;
}

// Hold only fetch GET replies for entry bytes. HEAD metadata and native Image
// loads keep their normal transport. The original request still runs, so CDP
// retains its URL, initiating consumer, status and complete lifecycle.
function createEntryReplyHold(scope) {
  const original = scope.fetch, held = [];
  let released = false;
  scope.fetch = async function heldEntryFetch(input, init) {
    const response = original.call(this, input, init);
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, scope.location.href);
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    if (released || method !== 'GET' || !/\/entries\/[^/]+\/bytes$/.test(url.pathname)) return response;
    const record = { url: url.href, released: false, ready: false };
    held.push(record);
    const value = await response;
    record.ready = true;
    if (released) { record.released = true; return value; }
    return new Promise(resolve => { record.release = () => { record.released = true; resolve(value); }; });
  };
  return {
    snapshot() { return held.map(({ url, released, ready }) => ({ url, released, ready })); },
    release() { released = true; for (const record of held) record.release?.(); },
    restore() { this.release(); scope.fetch = original; },
  };
}

async function installEntryReplyHold(cdp) {
  await cdp.evaluate(`window.__entryReplyHold=(${createEntryReplyHold.toString()})(window);true`);
  return {
    snapshot: () => cdp.evaluate('window.__entryReplyHold.snapshot()'),
    release: () => cdp.evaluate('window.__entryReplyHold.release();true'),
    restore: () => cdp.evaluate('window.__entryReplyHold.restore();true'),
  };
}

async function holdNativeEntryReplies(cdp, origin, count = 4) {
  const paused = [];
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const listener = event => {
    const { method, params } = JSON.parse(event.data);
    if (method !== 'Fetch.requestPaused') return;
    paused.push(params.requestId);
    if (paused.length === count) resolveReady(paused.length);
  };
  cdp.ws.addEventListener('message', listener);
  await cdp.send('Fetch.enable', { patterns: [{
    urlPattern: `${origin}/api/collections/*/entries/*/bytes*`, resourceType: 'Image', requestStage: 'Response',
  }] });
  return {
    ready,
    count: () => paused.length,
    async release() {
      await cdp.send('Fetch.disable');
      cdp.ws.removeEventListener('message', listener);
    },
  };
}

module.exports = { canonicalEntryUrl, entryReadCallers, recordEntryRead, assertExactEntryReads, assertExplicitFileInspections, waitForEntryReads, createEntryReplyHold, installEntryReplyHold, holdNativeEntryReplies };
