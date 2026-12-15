// Test-owned observer for the current history Run protocol, never direct-v2 Run.
function classifyRunRequest(input, init = {}, base = 'http://localhost') {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, base);
  const method = String(init.method ?? input?.method ?? 'GET').toUpperCase();
  const root = '/api/features/variations/history';
  if (url.pathname === root && method === 'POST') return { kind: 'capture', runId: null };
  const match = url.pathname.match(/^\/api\/features\/variations\/history\/([^/]+)\/(.+)$/);
  if (!match) return null;
  let runId;
  try { runId = decodeURIComponent(match[1]); } catch { return null; }
  const tail = match[2];
  if (method === 'PUT' && /^resources\/[^/]+$/.test(tail)) {
    try { return { kind: 'resource', runId, resourceId: decodeURIComponent(tail.slice(10)) }; } catch { return null; }
  }
  if (method === 'POST' && ['prepare', 'finish'].includes(tail)) return { kind: tail, runId };
  const target = tail.match(/^targets\/(0|[1-9]\d*)\/(run|proof)$/);
  if (!target || !Number.isSafeInteger(Number(target[1]))) return null;
  const targetIndex = Number(target[1]);
  if (method === 'POST' && target[2] === 'run') return { kind: 'target', runId, targetIndex };
  if (method !== 'GET' || target[2] !== 'proof') return null;
  const job = url.searchParams.get('job');
  if (job !== null && (!/^(0|[1-9]\d*)$/.test(job) || !Number.isSafeInteger(Number(job)))) return null;
  return { kind: job === null ? 'proof-header' : 'proof-job', runId, targetIndex,
    ...(job === null ? {} : { jobIndex: Number(job) }), offset: url.searchParams.get('offset') ?? '0' };
}

// Native exact JSON keeps numeric tokens intact while mutating only a named path.
function mutateRunJson(text, mutation) {
  let hasSource = false;
  JSON.parse('0', (_key, value, context) => { hasSource = context?.source === '0'; return value; });
  if (!hasSource || typeof JSON.rawJSON !== 'function') throw new Error('Exact JSON support required');
  const value = JSON.parse(text, (_key, item, context) => typeof item === 'number' &&
    /^-?\d+$/.test(context?.source ?? '') && !Number.isSafeInteger(item) ? BigInt(context.source) : item);
  const { name, path } = mutation;
  if (!Array.isArray(path) || !path.length || path.some(key => ['__proto__', 'constructor', 'prototype'].includes(String(key)))) throw new Error('Mutation requires an own-data path');
  let parent = value;
  for (const key of path.slice(0, -1)) {
    if (!parent || !Object.hasOwn(parent, key)) throw new Error(`Missing mutation path: ${path.join('.')}`);
    parent = parent[key];
  }
  const key = path.at(-1);
  if (name === 'insert') {
    if (!parent || typeof parent !== 'object' || Array.isArray(parent) || Object.hasOwn(parent, key)) throw new Error('Insert requires an absent field on an object');
    parent[key] = mutation.value;
  } else if (!parent || !Object.hasOwn(parent, key)) throw new Error(`Missing mutation field: ${path.join('.')}`);
  else if (name === 'delete') delete parent[key];
  else if (name === 'set') parent[key] = mutation.value;
  else if (name === 'splice' && Array.isArray(parent[key])) parent[key].splice(mutation.index, mutation.count);
  else throw new Error(`Unknown mutation: ${name}`);
  return JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item);
}

function createRunTransport(scope, classify = classifyRunRequest, mutate = mutateRunJson) {
  const previous = scope.fetch, rules = [], events = [], waits = new Set();
  let restored = false;
  function snapshot() {
    return { rules: rules.map(rule => ({ id: rule.id, matches: rule.matches })), events: events.map(event => ({ ...event })) };
  }
  function notify() {
    for (const waiter of waits) {
      const event = events.find(item => item.ruleId === waiter.id && item.match >= waiter.count && item.ready);
      if (event) { waits.delete(waiter); waiter.resolve({ ...event }); }
    }
  }
  function add(descriptor) {
    if (restored) throw new Error('Transport restored');
    const id = descriptor.id ?? `rule-${rules.length}`;
    if (rules.some(rule => rule.id === id)) throw new Error(`Duplicate rule: ${id}`);
    if (!['observe', 'hold', 'fail', 'mutate'].includes(descriptor.action ?? 'observe')) throw new Error('Unknown transport action');
    rules.push({ ...descriptor, id, matches: 0, releases: new Set() });
    return id;
  }
  function release(id) {
    const rule = rules.find(item => item.id === id);
    if (!rule) throw new Error(`Unknown rule: ${id}`);
    for (const resume of rule.releases) resume();
    rule.releases.clear();
  }
  function waitForMatch(id, count = 1) {
    if (!rules.some(rule => rule.id === id)) return Promise.reject(new Error(`Unknown rule: ${id}`));
    if (restored) return Promise.reject(new Error('Transport restored'));
    return new Promise((resolve, reject) => { waits.add({ id, count, resolve, reject }); notify(); });
  }
  async function hold(rule, event, signal) {
    if (restored) return;
    let resume;
    const pending = new Promise(resolve => { resume = resolve; });
    rule.releases.add(resume);
    signal?.addEventListener('abort', resume, { once: true });
    event.held = true; event.ready = true; notify();
    try {
      if (signal?.aborted) resume();
      await pending;
      signal?.throwIfAborted();
    } finally {
      rule.releases.delete(resume); signal?.removeEventListener('abort', resume); event.held = false;
    }
  }
  async function intercepted(input, init = {}) {
    if (restored) return previous.call(scope, input, init);
    const route = classify(input, init, scope.location?.href);
    const matching = route ? rules.filter(rule => rule.kind === route.kind &&
      (rule.targetIndex === undefined || rule.targetIndex === route.targetIndex) &&
      (rule.jobIndex === undefined || rule.jobIndex === route.jobIndex)) : [];
    if (!matching.length) return previous.call(scope, input, init);
    const signal = init.signal ?? input?.signal;
    const rawRequest = await new Request(input instanceof Request ? input.clone() :
      new URL(input, scope.location?.href ?? 'http://localhost'), init).text();
    if (route.kind === 'capture') {
      // Read only the string identity; the recipe stays in its original raw text.
      try { const id = JSON.parse(rawRequest).runId; if (typeof id === 'string') route.runId = id; } catch { /* record malformed captures too */ }
    }
    const observed = matching.map(rule => {
      const event = { ...route, ruleId: rule.id, match: ++rule.matches, requestText: rawRequest, ready: false, held: false };
      events.push(event); return { rule, event };
    });
    try {
      for (const { rule, event } of observed) if (rule.phase === 'request' && (rule.action === 'hold' || rule.hold)) await hold(rule, event, signal);
      const failure = matching.find(rule => rule.action === 'fail');
      let response = failure ? new Response(failure.body ?? 'Controlled Run failure', { status: failure.status ?? 500, headers: failure.headers }) : await previous.call(scope, input, init);
      const rawResponse = await response.clone().text();
      for (const { event } of observed) { event.responseText = rawResponse; event.status = response.status; }
      for (const { rule } of observed) if (rule.action === 'mutate') {
        const text = mutate(await response.clone().text(), rule.mutation), headers = new Headers(response.headers);
        for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
        headers.set('content-type', 'application/json');
        response = new Response(text, { status: response.status, statusText: response.statusText, headers });
      }
      for (const { rule, event } of observed) {
        event.deliveredText = await response.clone().text();
        if ((rule.action === 'hold' || rule.hold) && rule.phase !== 'request') await hold(rule, event, signal);
        event.ready = true; notify();
      }
      return response;
    } catch (error) {
      for (const { event } of observed) { event.error = String(error); event.ready = true; }
      notify(); throw error;
    }
  }
  function restore() {
    restored = true;
    for (const rule of rules) release(rule.id);
    for (const waiter of waits) waiter.reject(new Error('Transport restored'));
    waits.clear();
    if (scope.fetch === intercepted) scope.fetch = previous;
    return snapshot();
  }
  scope.fetch = intercepted;
  return { add, snapshot, waitForMatch, release, restore };
}

// CDP adapter: state belongs to this installation, never a product testing port.
async function installRunTransport(page, descriptors = []) {
  const key = `__runTransport_${require('node:crypto').randomUUID().replaceAll('-', '')}`;
  const owner = `globalThis[${JSON.stringify(key)}]`;
  await page.evaluate(`${owner}=(${createRunTransport.toString()})(globalThis,${classifyRunRequest.toString()},${mutateRunJson.toString()});void 0`);
  async function add(descriptor) { return page.evaluate(`${owner}.add(${JSON.stringify(descriptor)})`); }
  async function snapshot() { return page.evaluate(`${owner}.snapshot()`); }
  async function release(id) { return page.evaluate(`${owner}.release(${JSON.stringify(id)})`); }
  async function waitForMatch(id, count = 1, timeout = 10000) {
    await page.poll(`${owner}.snapshot().events.some(e=>e.ruleId===${JSON.stringify(id)}&&e.match>=${count}&&e.ready)`, timeout);
    return snapshot();
  }
  async function restore() { return page.evaluate(`(()=>{const state=${owner}.restore();delete ${owner};return state})()`); }
  try { for (const descriptor of descriptors) await add(descriptor); }
  catch (error) { await restore(); throw error; }
  return { add, snapshot, release, waitForMatch, restore };
}

module.exports = { classifyRunRequest, mutateRunJson, createRunTransport, installRunTransport };
