import { assertEquals } from "jsr:@std/assert";
import * as ingestModule from "../src/ingest.mjs";
import { Store } from "../src/store.mjs";
import { Cache, sha256 } from "../src/cache.mjs";
import { EXTRACTOR_VERSION } from "../src/extractor.mjs";
import { historyPromptForOutput } from "../src/backings/comfy.mjs";
import { testPng } from "./helpers/png.mjs";
import { archiveGraph, archiveMembers, archiveName, testZip } from "./helpers/zip.mjs";

function historyFor(graph, name = archiveName) {
  return { prompt: [1, "job", graph], outputs: { zip: { files: [{ type: "output", filename: name, subfolder: "" }] } } };
}

async function provenanceFixture(binding, run) {
  const dir = await Deno.makeTempDir({ prefix: "kz-archive-provenance-" });
  const store = await Store.open(dir), calls = [];
  const state = { bytes: testZip(archiveMembers), stamp: "A", history: { first: historyFor(archiveGraph) } };
  const lookup = async name => {
    calls.push("history");
    await state.onHistory?.();
    return historyPromptForOutput("fake:8188", name, { fetcher: () =>
      Promise.resolve(state.historyFailed ? new Response(null, { status: 503 }) : Response.json(state.history)) });
  };
  const backing = {
    read() {
      calls.push("read");
      return { status: 200, body: state.bytes, stamp: state.stamp, size: state.bytes.length };
    },
    async stat() {
      calls.push("stat");
      await state.onStat?.();
      if (state.statError) throw state.statError;
      return state.noStat ? null : { stamp: state.stamp, size: state.bytes.length };
    },
    historyPromptForOutput: (_address, name) => lookup(name),
  };
  const cache = new Cache(`${dir}/cache`);
  const ingest = new ingestModule.Ingest(store, { c: "fake:8188" }, {
    cache, backingFor: () => backing,
    ...(binding ? { binding: () => ({ historyPromptForOutput: lookup }) } : {}),
  });
  try { await run({ state, store, ingest, cache, calls }); }
  finally { store.close(); await Deno.remove(dir, { recursive: true }); }
}

Deno.test("archive source decision distinguishes matching, replacement and missing evidence", () => {
  const decide = ingestModule.archiveWorkflowSourceState;
  const bytes = { stamp: "A", readStamp: null, size: 10 };
  assertEquals(decide(bytes, { stamp: "A", size: 10 }), "matching");
  assertEquals(decide(bytes, { stamp: "B", size: 10 }), "replaced");
  assertEquals(decide(bytes, { stamp: "A", size: 11 }), "replaced");
  assertEquals(decide(bytes, null), "unknown");
  assertEquals(decide(bytes, { stamp: null, size: 10 }), "unknown");
  assertEquals(decide(bytes, { stamp: "A", size: null }), "unknown");
  assertEquals(decide({ ...bytes, stamp: null }, { stamp: "A", size: 10 }), "unknown");
  assertEquals(decide({ ...bytes, stamp: null, readStamp: "A" }, { stamp: "A", size: 10 }), "matching");
  assertEquals(decide({ ...bytes, readStamp: "B" }, { stamp: "B", size: 10 }), "replaced", "recorded stamp has precedence");
});

for (const binding of [false, true]) {
  const path = binding ? "binding" : "backing";
  Deno.test(`archive ${path}: replacement during lookup cannot contaminate A or its aliases; B gets its workflow`, () =>
    provenanceFixture(binding, async ({ state, store, ingest, cache, calls }) => {
      const a = state.bytes, hashA = await sha256(a);
      await cache.put(hashA, a);
      await store.ingestFile("c", "alias.zip", hashA, a.length, { stamp: "A" });
      const graphB = structuredClone(archiveGraph);
      graphB["10:63"].inputs.theme = "Replacement";
      state.onHistory = () => {
        state.bytes = testZip([{ name: "replacement.txt", text: "B" }]);
        state.stamp = "B";
        state.history = { old: historyFor(archiveGraph), latest: historyFor(graphB) };
      };
      const first = await ingest.ensure("c", archiveName);
      assertEquals(first.hash, hashA);
      assertEquals(store.contentGraph(hashA), null);
      assertEquals(store.contentGet(hashA).has_workflow, 0);
      assertEquals(calls, ["read", "history", "stat"], "fresh source check follows the lookup");
      assertEquals((await ingest.ensure("c", "alias.zip")).hash, hashA);
      assertEquals(await ingest.graph(hashA), null);
      const second = await ingest.ensure("c", archiveName, "output", { fresh: true });
      assertEquals(second.hash, await sha256(state.bytes));
      assertEquals(store.contentGraph(second.hash), graphB);
      assertEquals(store.hashFor("c", "alias.zip"), hashA);
      assertEquals(await ingest.graph(hashA), null, "unchanged aliases never inherit B's workflow");
    }));

  Deno.test(`archive ${path}: normal filename reuse keeps the latest workflow and shares it with unchanged aliases`, () =>
    provenanceFixture(binding, async ({ state, store, ingest, cache, calls }) => {
      const old = { old: { class_type: "Past", inputs: {} } };
      state.history = { old: historyFor(old), latest: historyFor(archiveGraph) };
      const hash = await sha256(state.bytes);
      await cache.put(hash, state.bytes);
      await store.ingestFile("c", "alias.zip", hash, state.bytes.length, { stamp: "A" });
      assertEquals((await ingest.ensure("c", archiveName)).hash, hash);
      assertEquals(await ingest.graph(hash), archiveGraph);
      assertEquals((await ingest.ensure("c", "alias.zip")).hash, hash);
      assertEquals(await ingest.graph(hash), archiveGraph);
      assertEquals(calls, ["read", "history", "stat"]);
    }));

  for (const failure of ["failed", "timeout", "missing", "null-stamp", "history-failed"]) {
    Deno.test(`archive ${path}: ${failure} retains today's final archive-only extraction without retry`, () =>
      provenanceFixture(binding, async ({ state, store, ingest, calls }) => {
        if (failure === "failed") state.statError = new Error("source unavailable");
        if (failure === "timeout") state.statError = new DOMException("source deadline", "TimeoutError");
        if (failure === "missing") state.noStat = true;
        if (failure === "null-stamp") state.stamp = null;
        if (failure === "history-failed") state.historyFailed = true;
        const { hash } = await ingest.ensure("c", archiveName);
        assertEquals(store.contentGraph(hash), null);
        const content = store.contentGet(hash);
        assertEquals([content.ext, content.has_workflow, content.meta.archive.count], [EXTRACTOR_VERSION, 0, archiveMembers.length]);
        const before = calls.slice();
        state.statError = null; state.noStat = false; state.historyFailed = false; state.stamp = "A";
        await ingest.ensure("c", archiveName);
        assertEquals(calls, before, "current extraction is final today, just like unavailable history");
        assertEquals(store.contentGraph(hash), null);
      }));
  }

  Deno.test(`archive ${path}: a null recorded stamp can use the stamp of the exact producing read`, () =>
    provenanceFixture(binding, async ({ store, ingest, calls }) => {
      const ingestFile = store.ingestFile.bind(store);
      // Model a storage boundary that does not retain the new read's stamp.
      store.ingestFile = (host, name, hash, size, options) => ingestFile(host, name, hash, size, { ...options, stamp: null });
      const { hash } = await ingest.ensure("c", archiveName);
      assertEquals(store.fileInfo("c", archiveName).stamp, null);
      assertEquals(store.contentGraph(hash), archiveGraph);
      assertEquals(calls, ["read", "history", "stat"]);
    }));

  Deno.test(`archive ${path}: a migrated cached row cannot borrow a fresh stamp for old bytes`, () =>
    provenanceFixture(binding, async ({ state, store, ingest, cache, calls }) => {
      const hash = await sha256(state.bytes);
      await cache.put(hash, state.bytes);
      await store.ingestFile("c", archiveName, hash, state.bytes.length, { stamp: null });
      assertEquals((await ingest.ensure("c", archiveName)).hash, hash);
      assertEquals(store.contentGraph(hash), null);
      assertEquals(store.contentGet(hash).ext, EXTRACTOR_VERSION);
      assertEquals(calls, ["history", "stat"]);
    }));

  for (const kind of ["image", "embedded", "no-prompt"]) {
    Deno.test(`archive ${path}: ${kind} does not add a source-check request`, () =>
      provenanceFixture(binding, async ({ state, ingest, calls }) => {
        let name = archiveName;
        if (kind === "image") { state.bytes = testPng(10, 10); name = "image.png"; }
        if (kind === "embedded") state.bytes = testZip(archiveMembers, JSON.stringify({ prompt: archiveGraph }));
        if (kind === "no-prompt") state.history = {};
        assertEquals((await ingest.ensure("c", name)).status, 200);
        assertEquals(calls, kind === "no-prompt" ? ["read", "history"] : ["read"]);
      }));
  }
}
