import { assert, assertEquals } from "jsr:@std/assert";
import { collectNodes, metaFromBytes, EXTRACTOR_VERSION } from "../src/extractor.mjs";
import { makeRouter } from "../src/routes.mjs";
import { Prefetch } from "../src/prefetch.mjs";
import { Ingest } from "../src/ingest.mjs";
import { compileFilter } from "../client/js/feed-filter-model.mjs";
import { mkStateRig } from "./helpers/rig.mjs";
import { testPng } from "./helpers/png.mjs";
import { fullTextPrompt, fullTextEnding, fullTextGraph } from "./helpers/full-text.mjs";

const textValue = meta => meta.nodes.find(node => node.id === "1").inputs.text;
const png = () => testPng(64, 48, undefined, fullTextGraph);

async function staleRig() {
  const rig = await mkStateRig("stale-cached-text", { hosts: { local: "fake:8188" } });
  const bytes = png(), hash = await rig.ingest.ensureBytes("local", "full-text.png", bytes);
  await rig.store.ingestFile("local", "alias.png", hash, bytes.length);
  await rig.store.metaPut("local", "full-text.png", {
    nodes: [{ id: "1", type: "CLIPTextEncode", inputs: { text: fullTextPrompt.slice(0, 4096) } }],
  }, { ext: 5 });
  let writes = 0, requests = 0;
  const put = rig.store.metaPut.bind(rig.store);
  rig.store.metaPut = (...args) => { writes++; return put(...args); };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { requests++; throw new Error("cached metadata must not access the network"); };
  return { ...rig, hash, bytes, writes: () => writes, requests: () => requests,
    async close() { globalThis.fetch = originalFetch; await rig.close(); } };
}

Deno.test("full text: cached ensure refreshes once across concurrent callers and aliases without network", async () => {
  const rig = await staleRig();
  try {
    const results = await Promise.all([
      rig.ingest.ensure("local", "full-text.png"),
      rig.ingest.ensure("local", "full-text.png", "output", { priority: "high" }),
      rig.ingest.ensure("local", "alias.png"),
    ]);
    assertEquals(results.map(r => r.status), [200, 200, 200]);
    assertEquals(rig.store.contentGet(rig.hash).ext, EXTRACTOR_VERSION);
    assertEquals(textValue(rig.store.metaState("local", "alias.png").meta), fullTextPrompt);
    await rig.ingest.ensure("local", "full-text.png");
    assertEquals(rig.writes(), 1);
    assertEquals(rig.requests(), 0);
  } finally { await rig.close(); }
});

Deno.test("full text: prefetch refreshes cached version 5, drains and never requeues on relist", async () => {
  const rig = await staleRig();
  const names = ["full-text.png", "alias.png"];
  let lists = 0;
  const inventory = async () => { lists++; return { items: names }; };
  const worker = new Prefetch({ ...rig, inventory, interFileDelayMs: 0, dimsInterFileDelayMs: 0 });
  const wait = async condition => {
    for (let i = 0; i < 400 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert(condition(), "worker must settle within two seconds");
  };
  try {
    assertEquals(worker.feed("local", names), 2);
    await worker.start();
    await wait(() => worker.pending("local") === 0);
    assertEquals(rig.store.contentGet(rig.hash).ext, EXTRACTOR_VERSION);
    assertEquals(textValue(rig.store.metaState("local", "full-text.png").meta), fullTextPrompt);
    const before = lists;
    worker.requestRelist("local");
    await wait(() => lists > before);
    assertEquals(worker.pending("local"), 0);
    assertEquals(worker.feed("local", names), 0);
    assertEquals(rig.writes(), 1);
    assertEquals(rig.requests(), 0);
    assertEquals(worker.lastError("local"), null);
  } finally { await worker.stop(); await rig.close(); }
});

Deno.test("full text: shown-entry metadata read refreshes cached version 5 exactly once without network", async () => {
  const rig = await staleRig();
  const router = makeRouter({ ...rig, plugins: null });
  const read = async name => {
    const response = await router.handle(new Request(`http://x/api/collections/local/entries/${name}/meta`));
    assertEquals(response.status, 200);
    return response.json();
  };
  try {
    const records = await Promise.all([read("full-text.png"), read("alias.png")]);
    for (const record of records) {
      assert(record.extracted);
      assertEquals(textValue(record.meta), fullTextPrompt);
    }
    assertEquals(rig.store.contentGet(rig.hash).ext, EXTRACTOR_VERSION);
    await read("full-text.png");
    assertEquals(rig.writes(), 1);
    assertEquals(rig.requests(), 0);
  } finally { await rig.close(); }
});

Deno.test("full text: concurrent cached and raw-byte ingestion publish one upgrade for their shared content", async () => {
  const rig = await staleRig();
  try {
    await Promise.all([
      rig.ingest.ensure("local", "full-text.png"),
      rig.ingest.ensureBytes("local", "alias.png", rig.bytes),
      rig.ingest.ensureBytes("local", "full-text.png", rig.bytes),
    ]);
    assertEquals(rig.store.contentGet(rig.hash).ext, EXTRACTOR_VERSION);
    assertEquals(rig.writes(), 1);
    assertEquals(rig.requests(), 0);
  } finally { await rig.close(); }
});

Deno.test("full text: stale cached completion cannot put old metadata onto a replaced entry", async () => {
  const rig = await staleRig();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const ingest = new Ingest(rig.store, rig.hosts, {
    cache: { has: hash => rig.cache.has(hash), async get(hash) {
      const bytes = await rig.cache.get(hash);
      entered.resolve(); await release.promise;
      return bytes;
    } },
  });
  let pending;
  try {
    pending = ingest.ensure("local", "full-text.png");
    await entered.promise;
    const replacement = testPng(32, 16, undefined, { "1": { class_type: "CLIPTextEncode", inputs: { text: "replacement" } } });
    const hash = await rig.ingest.ensureBytes("local", "full-text.png", replacement);
    release.resolve();
    assertEquals((await pending).status, 200);
    assertEquals(rig.store.hashFor("local", "full-text.png"), hash);
    assertEquals(textValue(rig.store.metaState("local", "full-text.png").meta), "replacement");
    assertEquals(rig.store.contentGet(rig.hash).ext, 5, "old bytes must not refresh a different named content");
    assertEquals(rig.requests(), 0);
  } finally { release.resolve(); await pending; await rig.close(); }
});

Deno.test("full text: cached metadata-free content settles at the current version without retrying", async () => {
  const rig = await staleRig();
  try {
    const hash = await rig.ingest.ensureBytes("local", "bare.png", testPng(2, 2));
    await rig.store.metaPut("local", "bare.png", null, { ext: 5 });
    const writes = rig.writes();
    await rig.ingest.ensure("local", "bare.png");
    await rig.ingest.ensure("local", "bare.png");
    assertEquals(rig.store.contentGet(hash).ext, EXTRACTOR_VERSION);
    assertEquals(rig.store.metaState("local", "bare.png").meta, null);
    assertEquals(rig.writes(), writes + 1);
    assertEquals(rig.requests(), 0);
  } finally { await rig.close(); }
});

Deno.test("full text: 10,000 characters round-trip through generic and byte extraction exactly", async () => {
  assertEquals(fullTextPrompt.length, 10_000);
  assertEquals(collectNodes(fullTextGraph)[0].inputs.text, fullTextPrompt);
  const [meta, , graph] = await metaFromBytes(png(), "full-text.png");
  assertEquals(textValue(meta), fullTextPrompt);
  assertEquals(graph, fullTextGraph, "the original graph is independent of display metadata");
});

Deno.test("full text: stored metadata APIs retain the complete extracted parameter", async () => {
  const rig = await mkStateRig("full-text-api", { hosts: { local: "folder:/unused" } });
  const router = makeRouter({ ...rig, plugins: null, prefetch: { pending: () => 0, dimsPending: () => 0 } });
  const get = async path => {
    const response = await router.handle(new Request(`http://x/api/collections/local/${path}`));
    assertEquals(response.status, 200);
    return response.json();
  };
  try {
    await rig.ingest.ensureBytes("local", "full-text.png", png());
    const record = await get("entries/full-text.png/meta");
    assert(record.extracted);
    assertEquals(textValue(record.meta), fullTextPrompt);
    assertEquals(textValue((await get("meta")).items["full-text.png"]), fullTextPrompt);
  } finally { await rig.close(); }
});

Deno.test("full text: version 5 content re-extracts on next ingest, including content aliases", async () => {
  const rig = await mkStateRig("full-text-upgrade", { hosts: { local: "folder:/unused" } });
  try {
    const bytes = png(), hash = await rig.ingest.ensureBytes("local", "full-text.png", bytes);
    await rig.store.ingestFile("local", "alias.png", hash, bytes.length);
    await rig.store.metaPut("local", "full-text.png", {
      nodes: [{ id: "1", type: "CLIPTextEncode", inputs: { text: fullTextPrompt.slice(0, 4096) + "\u2026" } }],
    }, { ext: 5 });
    assertEquals(rig.store.contentGet(hash).ext, 5);
    const since = rig.store.metaVersion;
    await rig.ingest.ensureBytes("local", "full-text.png", bytes);
    assert(EXTRACTOR_VERSION > 5, "version 5 must be stale");
    assertEquals(rig.store.contentGet(hash).ext, EXTRACTOR_VERSION);
    for (const name of ["full-text.png", "alias.png"]) {
      assertEquals(textValue(rig.store.metaState("local", name).meta), fullTextPrompt);
      assertEquals(textValue(rig.store.metadataSince("local", since).items[name]), fullTextPrompt);
    }
  } finally { await rig.close(); }
});

Deno.test("full text: feed Contains finds text beyond 4,096 and Equals uses the complete value", async () => {
  const [meta] = await metaFromBytes(png(), "full-text.png");
  assert(fullTextPrompt.indexOf(fullTextEnding) > 4096);
  const condition = { parameter: "CLIPTextEncode.text", parameterMode: "contains", parameterValue: fullTextEnding };
  assertEquals(compileFilter(condition)({ meta }), true);
  assertEquals(compileFilter({ ...condition, parameterValue: "not in the prompt" })({ meta }), false);
  assertEquals(compileFilter({ ...condition, parameterMode: "equals", parameterValue: fullTextPrompt })({ meta }), true);
  assertEquals(compileFilter({ ...condition, parameterMode: "equals", parameterValue: fullTextPrompt.slice(0, 4096) })({ meta }), false);
});
