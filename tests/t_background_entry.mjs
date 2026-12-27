import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { waitForBackgroundEntry } = createRequire(import.meta.url)("./e2e/background-entry.cjs");

function observations(mode) {
  let step = 0, time = 0;
  const urls = [], reports = [];
  return { urls, reports, ports: {
    now: () => time, sleep: async () => { step++; time += 1000; },
    idleMs: 2000, outerMs: 10000, report: message => reports.push(message),
    fetch: async url => {
      urls.push(url);
      const value = url.endsWith('/api/prefetch')
        ? { pending: { fake: mode === 'stall' ? 20 : 20 - step }, dimsPending: 0 }
        : { extracted: mode === 'done' && step === 5, meta: { nodes: ['exact fixture'] } };
      return { ok: true, json: async () => value };
    },
  } };
}

Deno.test("background entry waits for extraction despite continued queue progress and never promotes it", async () => {
  const h = observations('done');
  const entry = await waitForBackgroundEntry('http://engine', 'fake', 'info/registry.png', h.ports);
  assertEquals(entry.meta.nodes, ['exact fixture']);
  assertEquals(h.reports.length, 5);
  assert(h.urls.every(url => url === 'http://engine/api/prefetch' ||
    url === 'http://engine/api/collections/fake/entries/info%2Fregistry.png'));
});

Deno.test("background entry guards a stall and endless progress separately", async () => {
  for (const [mode, message] of [['stall', 'stalled'], ['endless', 'outer guard']]) {
    const h = observations(mode);
    await assertRejects(() => waitForBackgroundEntry('http://engine', 'fake', 'entry', h.ports), Error, message);
  }
});
