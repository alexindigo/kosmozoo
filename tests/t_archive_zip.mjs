import { assert, assertEquals } from "jsr:@std/assert";
import { Database } from "@db/sqlite";
import { buildContext } from "../src/context.mjs";
import { sha256 } from "../src/cache.mjs";
import { ContentArchive } from "../src/content-archive.mjs";
import { Ingest } from "../src/ingest.mjs";
import { Store } from "../src/store.mjs";
import * as extractor from "../src/extractor.mjs";
import * as comfy from "../src/backings/comfy.mjs";
import { mediaKind, EXT_MIME, RENDERABLE, IMAGE_EXTENSIONS } from "../src/backings/mime.mjs";
import * as inspection from "../src/features/variations/inspection.mjs";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { narrowToOneOutputNode, wrapAllOutputPrefixes } from "../src/features/variations/job-projection.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { archiveGraph, archiveMembers, archiveName, archiveSchema, testZip } from "./helpers/zip.mjs";

const archive = { count: 2, files: [
  { name: "icons/aurora.svg", size: 6, compressedSize: 6 },
  { name: "manifest.txt", size: 18, compressedSize: 18 },
] };
const outputClasses = new Set(Object.entries(archiveSchema).filter(([, schema]) => schema.output_node).map(([type]) => type));
const id = `fake:${archiveName}`;

Deno.test("ZIP is renderable and served as an archive, with image-only input choices", async () => {
  assertEquals(mediaKind("icons/LOGO.ZIP"), "archive");
  assertEquals(EXT_MIME.zip, "application/zip");
  assert(RENDERABLE.has("zip"));
  assert(!IMAGE_EXTENSIONS.has("zip"));
  async function fetcher(url) {
    switch (new URL(url).pathname) {
      case "/internal/files/output":
      case "/internal/files/input":
        return Response.json([archiveName, "reference.png"]);
      case "/api/view":
        return new Response(null, { headers: {
          ETag: '"fixture"', "Content-Length": "123", "Last-Modified": "Mon, 14 Dec 2026 20:00:00 GMT",
        } });
      default:
        return new Response(null, { status: 404 });
    }
  }
  assert((await comfy.list("fake:8188", "output", { fetcher })).some(item => item.name === archiveName));
  assertEquals(await comfy.list("fake:8188", "input", { fetcher }), ["reference.png"]);
});

Deno.test("parseZipArchive lists member sizes without reading members, and retains the ZIP comment", () => {
  const note = "Synthetic archive";
  assertEquals(extractor.parseZipArchive(testZip(archiveMembers, note)), { archive, comment: note });
  assertEquals(extractor.parseZipArchive(testZip()), { archive: { count: 0, files: [] }, comment: "" });
  const sliced = new Uint8Array(10 + testZip(archiveMembers).length);
  sliced.set(testZip(archiveMembers), 10);
  assertEquals(extractor.parseZipArchive(sliced.subarray(10)).archive, archive);
});

Deno.test("parseZipArchive rejects corrupt/truncated directory structure and bounds entries and comment", () => {
  const zip = testZip(archiveMembers);
  const corrupt = zip.slice();
  const eocd = new DataView(corrupt.buffer, corrupt.length - 22);
  corrupt[eocd.getUint32(16, true)] = 0;
  assertEquals(extractor.parseZipArchive(corrupt), null);
  assertEquals(extractor.parseZipArchive(zip.subarray(0, -1)), null);
  assertEquals(extractor.parseZipArchive(testZip(Array.from({ length: 2_001 }, (_, i) => ({ name: `${i}.txt` })))), null);
  const maxComment = "a".repeat(65_535);
  assertEquals(extractor.parseZipArchive(testZip([], maxComment)).comment, maxComment);
  const tooFar = new Uint8Array(zip.length + 65_536);
  tooFar.set(zip);
  assertEquals(extractor.parseZipArchive(tooFar), null);
});

Deno.test("ZIP extraction retains provenance and the exact prompt and degrades to archive metadata on bad comments", async () => {
  const lineage = { source: "fake:original.zip" };
  const bytes = testZip(archiveMembers, `{"prompt":{"n":{"class_type":"Seed","inputs":{"seed":9007199254740993}}},"kz":${JSON.stringify(lineage)}}`);
  const [meta, hasWorkflow, graph] = await extractor.metaFromBytes(bytes, archiveName);
  assertEquals(extractor.EXTRACTOR_VERSION, 7);
  assertEquals(meta.archive, archive);
  assertEquals(meta.lineage, lineage);
  assertEquals(meta.nodes[0].inputs.seed, 9007199254740992);
  assertEquals(hasWorkflow, true);
  assertEquals(graph.n.inputs.seed, 9007199254740993n);
  assertEquals((await extractor.metaFromBytes(bytes))[2], graph);
  assertEquals(await extractor.metaFromBytes(testZip(archiveMembers, "{broken"), archiveName), [{ archive }, false, null]);
  assertEquals(await extractor.metaFromBytes(new Uint8Array(4), archiveName), [null, false, null]);
});

function historyEntry(queue, graph, item) {
  return { prompt: [queue, `job-${queue}`, graph], outputs: { node: { arbitrary_result: [item] } } };
}

Deno.test("historyPromptForOutput uses the newest exact output path across any output array", async () => {
  const entry = { type: "output", filename: archiveName, subfolder: "sets" };
  const old = { old: { class_type: "Past", inputs: {} } };
  const responses = {
    old: historyEntry(9, old, entry),
    latest: historyEntry(-10, archiveGraph, entry),
    temp: historyEntry(11, old, { ...entry, type: "temp" }),
    elsewhere: historyEntry(12, old, { ...entry, subfolder: "" }),
    otherFile: historyEntry(13, old, { ...entry, filename: "different.zip" }),
  };
  const fetcher = url => {
    assertEquals(String(url), "http://fake:8188/api/history");
    return Promise.resolve(Response.json(responses));
  };
  assertEquals(await comfy.historyPromptForOutput("fake:8188", `sets/${archiveName}`, { fetcher }), archiveGraph);
  assertEquals(await comfy.historyPromptForOutput("fake:8188", archiveName, { fetcher }), old);
  assertEquals(await comfy.historyPromptForOutput("fake:8188", `wrong/${archiveName}`, { fetcher }), null);
  assertEquals(await comfy.historyPromptForOutput("fake:8188", archiveName, { fetcher: () => Promise.resolve(new Response(null, { status: 503 })) }), null);
});

Deno.test("content.graph migrates v13 without losing rows and survives reopen with exact integers", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-archive-migration-" });
  let store;
  try {
    store = await Store.open(dir);
    store.close();
    store = null;
    const db = new Database(`${dir}/metadata.db`);
    try {
      if (db.prepare("PRAGMA table_info(content)").all().some(column => column.name === "graph")) db.exec("ALTER TABLE content DROP COLUMN graph");
      db.exec("PRAGMA user_version = 13");
      db.exec(`INSERT INTO content (hash, width, height, meta, updated_at) VALUES ('old', 4, 8, '{"legacy":true}', 1)`);
      db.exec(`INSERT INTO collection (id, kind, created_at) VALUES ('fake', 'comfy', 1)`);
      db.exec(`INSERT INTO entry (collection, name, hash, first_seen, last_seen) VALUES ('fake', '${archiveName}', 'old', 1, 1)`);
    } finally { db.close(); }
    store = await Store.open(dir);
    assertEquals(store.contentGet("old").meta, { legacy: true });
    assertEquals(store.contentGet("old").height, 8);
    assertEquals(store.contentGraph("old"), null);
    const graph = { n: { class_type: "Seed", inputs: { seed: 9007199254740993n } } };
    await store.metaPut("fake", archiveName, { archive }, { hasWorkflow: true, ext: 7, graph });
    store.close();
    store = null;
    store = await Store.open(dir);
    assertEquals(store.contentGraph("old"), graph);
    assertEquals(store.contentGet("old").meta, { archive });
    assertEquals(store.contentGet("old").width, 4);
  } finally {
    store?.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resolveOutputPrefix resolves literal or linked string coordinates and rejects ambiguous/cyclic links", () => {
  assertEquals(inspection.resolveOutputPrefix(archiveGraph, "10:63"), { value: "logo_set", nodeId: "4", key: "value", linked: true });
  assertEquals(inspection.resolveOutputPrefix(archiveGraph, "13"), null);
  const edited = structuredClone(archiveGraph);
  edited["10:63"].inputs.filename_prefix = "literal";
  assertEquals(inspection.resolveOutputPrefix(edited, "10:63"), { value: "literal", nodeId: "10:63", key: "filename_prefix", linked: false });
  edited["10:63"].inputs.filename_prefix = ["4", 0];
  edited["4"].inputs = { text: ["14", 0] };
  edited["14"] = { class_type: "PrimitiveString", inputs: { string: "nested" } };
  assertEquals(inspection.resolveOutputPrefix(edited, "10:63"), { value: "nested", nodeId: "14", key: "string", linked: true });
  edited["14"].inputs.value = "ambiguous";
  assertEquals(inspection.resolveOutputPrefix(edited, "10:63"), null);
  edited["14"].inputs = { string: ["4", 0] };
  assertEquals(inspection.resolveOutputPrefix(edited, "10:63"), null);
});

Deno.test("linked output names target the sole string input or retain a shared string unchanged", () => {
  assertEquals(inspection.findProducingOutputNode(archiveGraph, archiveName, outputClasses)?.id, "10:63");
  const targets = inspection.outputNamingTargets(archiveGraph, archiveName, "10:63", outputClasses);
  assertEquals(targets.map(({ nodeId, writeNodeId, writeKey, parameterId }) => ({ nodeId, writeNodeId, writeKey, parameterId })), [
    { nodeId: "11", writeNodeId: "11", writeKey: "filename_prefix", parameterId: "11.filename_prefix" },
    { nodeId: "12", writeNodeId: "12", writeKey: "filename_prefix", parameterId: "12.filename_prefix" },
    { nodeId: "13", writeNodeId: "13", writeKey: "filename_prefix", parameterId: "13.filename_prefix" },
    { nodeId: "10:63", writeNodeId: "4", writeKey: "value", parameterId: "4.value" },
  ]);
  const narrowed = structuredClone(archiveGraph);
  narrowToOneOutputNode(narrowed, "10:63", "logo_set", "v_", "", outputClasses, { targets });
  assertEquals(Object.keys(narrowed), ["4", "10:63"]);
  assertEquals(narrowed["4"].inputs.value, "v_logo_set");
  assertEquals(narrowed["10:63"].inputs.filename_prefix, ["4", 0]);
  const shared = structuredClone(archiveGraph);
  shared[14] = { class_type: "Consumer", inputs: { other: ["4", 0] } };
  const sharedTargets = inspection.outputNamingTargets(shared, archiveName, undefined, outputClasses);
  assertEquals(sharedTargets.map(({ writeNodeId, writeKey, parameterId }) => ({ writeNodeId, writeKey, parameterId })), [
    { writeNodeId: "11", writeKey: "filename_prefix", parameterId: "11.filename_prefix" },
    { writeNodeId: "12", writeKey: "filename_prefix", parameterId: "12.filename_prefix" },
    { writeNodeId: "13", writeKey: "filename_prefix", parameterId: "13.filename_prefix" },
    { writeNodeId: "10:63", writeKey: "filename_prefix", parameterId: "10:63.filename_prefix" },
  ]);
  wrapAllOutputPrefixes(shared, "v_", "", outputClasses, { targets: sharedTargets });
  assertEquals(shared["4"].inputs.value, "logo_set");
  assertEquals(shared["10:63"].inputs.filename_prefix, "v_logo_set");
  assertEquals(shared[13].inputs, { ...archiveGraph[13].inputs, filename_prefix: "v_" });
});

Deno.test("ingest.graph reads supplied bytes before stored workflow without reading the ordinary cache", async () => {
  const embedded = testZip(archiveMembers, JSON.stringify({ prompt: archiveGraph }));
  const plain = testZip(archiveMembers);
  const stored = { save: { class_type: "SaveImage", inputs: { filename_prefix: "stored" } } };
  const hashesRead = [];
  const ingest = new Ingest({
    contentGraph(hash) { hashesRead.push(hash); return stored; },
  }, {}, {
    cache: { get() { throw new Error("Already-read bytes must bypass the cache"); } },
  });
  const embeddedHash = await sha256(embedded);
  const plainHash = await sha256(plain);
  assertEquals(await ingest.graph(embeddedHash, { bytes: embedded, name: archiveName }), archiveGraph);
  assertEquals(hashesRead, []);
  assertEquals(await ingest.graph(plainHash, { bytes: plain, name: archiveName }), stored);
  assertEquals(hashesRead, [plainHash]);
});

Deno.test("HTTP: a fake Comfy archive keeps its workflow after upstream history is cleared", async t => {
  const dir = await Deno.makeTempDir({ prefix: "kz-archive-http-" });
  const zip = testZip(archiveMembers);
  const savedArchive = new ContentArchive(`${dir}/archives`);
  const submitted = [];
  let historyReads = 0, outputReads = 0;
  let history = { job: historyEntry(1, archiveGraph, { type: "output", filename: archiveName, subfolder: "" }) };
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    switch (new URL(req.url).pathname) {
      case "/api/view":
        if (req.method === "GET") outputReads++;
        return new Response(req.method === "HEAD" ? null : zip, {
          headers: { "Content-Type": "application/zip", ETag: '"zip"', "Content-Length": String(zip.length) },
        });
      case "/api/history": historyReads++; return Response.json(history);
      case "/api/object_info": return Response.json(archiveSchema);
      case "/api/prompt":
        submitted.push((await req.json()).prompt);
        return Response.json({ prompt_id: `zip-${submitted.length}`, node_errors: {} });
      default: return new Response(null, { status: 404 });
    }
  });
  const openEngine = () => buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  let engine;
  try {
    engine = await openEngine();
    const { status, hash } = await engine.ctx.ingest.ensure("fake", archiveName);
    assertEquals(status, 200);
    assertEquals(engine.ctx.store.contentGet(hash).meta.archive, archive);
    assertEquals(engine.ctx.store.contentGet(hash).has_workflow, 1);
    assertEquals(engine.ctx.store.contentGraph(hash), archiveGraph);
    assertEquals((await extractor.metaFromBytes(zip, archiveName))[2], null);
    await engine.close();
    engine = null;
    history = {};
    engine = await openEngine();
    function request(path, method, body) {
      return engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }));
    }
    async function call(path, body, method = body === undefined ? "GET" : "POST") {
      const response = await request(path, method, body);
      const data = await response.json();
      assertEquals(response.status, 200, JSON.stringify(data));
      return data;
    }
    const probe = await call(`/probe/${encodeURIComponent(id)}`);
    assertEquals(probe.outputNaming.parameterId, "4.value");
    assertEquals(probe.outputNaming.nodeId, "10:63");
    for (const selected of [null, "custom"]) {
      const body = { id, host: "fake", filename: archiveName, context: probe.context,
        ranges: {}, imageParams: selected === null ? { "10:63.theme": { enabled: true, values: ["Twilight"] } }
          : { "4.value": { enabled: true, values: [selected] } },
        prefix: "v_", suffix: "", acknowledgement: { version: 2, runId: crypto.randomUUID(), requestId: crypto.randomUUID() } };
      const result = await call("/run", body);
      assertEquals(result.submitted, 1, JSON.stringify(result));
    }
    assertEquals(submitted.map(prompt => prompt["4"].inputs.value), ["v_logo_set", "v_custom"]);
    for (const prompt of submitted) {
      assertEquals(Object.keys(prompt), ["4", "10:63"]);
      assertEquals(prompt["10:63"].inputs.filename_prefix, ["4", 0]);
    }

    const origin = probe.context.origin;
    const recipe = makeVariationRecipe();
    const theme = probe.parameters.find(parameter => parameter.id === "10:63.theme");
    recipe.seed("texts", theme.id, theme, { enabled: true, text: "Twilight", tpl: {} });
    recipe.seed("naming", "root", {}, { prefix: "captured_", suffix: "" });
    const runId = crypto.randomUUID();
    const encoded = encodeHistoryRecipe(recipe.capture(), runId);

    await t.step("captured Run fresh-reads and archives the original bytes, then submits the stored workflow", async () => {
      const beforeHistory = historyReads, beforeOutput = outputReads;
      await call("/history", {
        runId, format: 1, cohortMode: "single", destination: origin,
        targets: [{ id, host: "fake", filename: archiveName, origin, context: probe.context }],
        recipe: encoded.recipe, resources: encoded.resources,
      });
      const path = `/history/${runId}`;
      const prepared = await call(`${path}/prepare`, {});
      const saved = await call(path);
      assertEquals(prepared.admittedTotal, 1, JSON.stringify(saved.targets));
      assertEquals(await savedArchive.read(hash), zip);
      const result = await call(`${path}/targets/0/run`, { destination: origin, manifestDigest: prepared.manifestDigest });
      assertEquals(result.effectCounts.confirmed, 1, JSON.stringify(result));
      assertEquals(submitted.length, 3);
      assertEquals(submitted.at(-1)["10:63"].inputs.theme, "Twilight");
      assertEquals(submitted.at(-1)["4"].inputs.value, "captured_logo_set");
      assertEquals(outputReads, beforeOutput + 1);
      assertEquals(historyReads, beforeHistory);
      await call(`${path}/finish`, {});
    });

    await t.step("saved-run recall restores the original graph without ordinary cache bytes or upstream history", async () => {
      // Build an independent saved log so recall can be tested even if capture fails.
      const savedId = crypto.randomUUID();
      const targetResource = { id: "target-0", kind: "target", name: archiveName, host: "fake", root: "output" };
      const { store } = engine.ctx;
      store.variationLogBegin({ id: savedId, format: 1, cohortMode: "single", summaryJson: "{}",
        recipeJson: JSON.stringify({ format: 1, cohortMode: "single", recipe: encoded.recipe, resources: [] }),
        targets: [{ targetId: id, name: archiveName, source: "fake", originJson: JSON.stringify(origin) }],
        resources: [{ id: targetResource.id, descriptorJson: JSON.stringify(targetResource) }],
      });
      const ref = await savedArchive.retain(zip, asset => store.variationAttach(savedId, targetResource.id, asset));
      // The fixture graph's own keys are already in digest order.
      const graphHash = await sha256(new TextEncoder().encode(JSON.stringify(archiveGraph)));
      store.variationLogStageTarget(savedId, 0, { contentHash: ref.hash, resourceId: targetResource.id, graphHash, admittedCount: 1 });
      store.variationLogSeal(savedId, "{}");
      await Deno.remove(engine.ctx.cache.path(hash));

      const path = `/history/${savedId}`;
      const beforeHistory = historyReads, beforeOutput = outputReads;
      const opened = await call(`${path}/open`, {});
      try {
        assertEquals(opened.catalogueAnchor, 0, JSON.stringify(opened.targets));
        assertEquals(opened.targets[0].context, probe.context);
        assertEquals(opened.targets[0].catalogue.parameters.find(parameter => parameter.id === theme.id).currentValue, "Aurora");
        assertEquals(opened.recipe.texts[theme.id].values.text, "Twilight");
        const response = await request(`${path}/resources/${targetResource.id}/bytes?lease=${opened.leaseId}`);
        assertEquals(response.status, 200);
        assertEquals(new Uint8Array(await response.arrayBuffer()), zip);
        assertEquals(outputReads, beforeOutput);
        assertEquals(historyReads, beforeHistory);
      } finally {
        await call(`${path}/leases/${opened.leaseId}`, undefined, "DELETE");
      }
    });
  } finally {
    await engine?.close();
    await fake.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});
