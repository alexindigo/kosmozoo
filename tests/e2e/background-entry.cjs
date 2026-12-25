const { setTimeout: sleep } = require('node:timers/promises');

// Observe only: neither endpoint requests extraction or promotes a queued name.
async function waitForBackgroundEntry(engine, collection, name, ports = {}) {
  const read = ports.fetch ?? fetch, now = ports.now ?? Date.now, pause = ports.sleep ?? sleep;
  const report = ports.report ?? console.log;
  const idleMs = ports.idleMs ?? 600000, outerMs = ports.outerMs ?? 2700000;
  const started = now();
  let changed = started, previous;
  async function json(url) {
    const response = await read(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Background observation failed: ${response.status} ${url}`);
    return response.json();
  }
  for (;;) {
    const [entry, queue] = await Promise.all([
      json(`${engine}/api/collections/${encodeURIComponent(collection)}/entries/${encodeURIComponent(name)}`),
      json(`${engine}/api/prefetch`),
    ]);
    if (entry.extracted) return entry;
    const progress = JSON.stringify([queue.pending[collection], queue.dimsPending, entry.hash]);
    if (progress !== previous) {
      previous = progress; changed = now();
      report(`background entry ${name}: ${progress}`);
    }
    if (now() - started >= outerMs) throw new Error(`Background entry outer guard: ${name}`);
    if (now() - changed >= idleMs) throw new Error(`Background entry stalled: ${name}; ${JSON.stringify(queue)}`);
    await pause(1000);
  }
}

module.exports = { waitForBackgroundEntry };
