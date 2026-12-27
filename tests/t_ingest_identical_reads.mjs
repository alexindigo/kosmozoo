import { assertEquals } from "jsr:@std/assert";
import * as ingestion from "../src/ingest.mjs";
import { mkStateRig } from "./helpers/rig.mjs";
import { sha256 } from "../src/cache.mjs";
import { buildContext } from "../src/context.mjs";
import { testPng } from "./helpers/png.mjs";
import { loadImage, saveImage } from "./helpers/comfy-object-info.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";

Deno.test("resource read acceptance: expected version or identical received version, never another version", () => {
  const before = { hash: "old", stamp: "old" }, read = { hash: "new", stamp: null };
  assertEquals(ingestion.resourceReadAccepted(before, before, read), true);
  assertEquals(ingestion.resourceReadAccepted(read, before, read), true);
  assertEquals(ingestion.resourceReadAccepted({ hash: "new" }, null, read), true);
  assertEquals(ingestion.resourceReadAccepted({ hash: "other", stamp: null }, before, read), false);
  assertEquals(ingestion.resourceReadAccepted({ ...read, stamp: "other" }, before, read), false);
  assertEquals(ingestion.resourceReadAccepted(null, before, read), false);
});

for (const kind of ["input", "temp", "output"]) for (const stamp of ["same", null]) for (const winner of [0, 1]) {
  Deno.test(`identical overlapping ${kind} reads both succeed: stamp=${stamp}, winner=${winner}`, async () => {
    const rig = await mkStateRig("identical-reads", { hosts: { c: "fake:8188" } });
    const entered = [Promise.withResolvers(), Promise.withResolvers()], gates = [Promise.withResolvers(), Promise.withResolvers()];
    const bytes = new Uint8Array([1, 2, 3]);
    let reads = 0;
    const ingest = new ingestion.Ingest(rig.store, rig.hosts, { cache: rig.cache, backingFor: () => ({
      async read() {
        const index = reads++;
        entered[index].resolve();
        await gates[index].promise;
        return { status: 200, body: bytes, stamp };
      },
    }) });
    const pending = [];
    try {
      pending.push(ingest.ensure("c", "same.png", kind, { priority: "high" }));
      await entered[0].promise;
      pending.push(ingest.ensure("c", "same.png", kind, { priority: "high", fresh: true }));
      await entered[1].promise;
      gates[winner].resolve();
      assertEquals((await pending[winner]).status, 200);
      const version = kind === "output" ? rig.store.outputVersion("c", "same.png") : rig.store.resourceCacheGet("c", "same.png", kind);
      gates[1 - winner].resolve();
      const second = await pending[1 - winner];
      assertEquals(second.status, 200);
      assertEquals(second.hash, await sha256(bytes));
      assertEquals(kind === "output" ? rig.store.outputVersion("c", "same.png") : rig.store.resourceCacheGet("c", "same.png", kind), version);
    } finally {
      gates.forEach(gate => gate.resolve());
      await Promise.allSettled(pending);
      await rig.close();
    }
  });
}

for (const kind of ["input", "temp", "output"]) for (const conflict of ["hash", "stamp", "gone"]) {
  if (conflict === "gone" && kind !== "output") continue;
  Deno.test(`overlapping ${kind} read still refuses a different ${conflict}`, async () => {
    const rig = await mkStateRig("different-reads", { hosts: { c: "fake:8188" } });
    const entered = Promise.withResolvers(), gate = Promise.withResolvers(), bytes = new Uint8Array([1]);
    const ingest = new ingestion.Ingest(rig.store, rig.hosts, { cache: rig.cache, backingFor: () => ({
      async read() { entered.resolve(); await gate.promise; return { status: 200, body: bytes, stamp: null }; },
    }) });
    let pending;
    try {
      pending = ingest.ensure("c", "same.png", kind, { priority: "high", fresh: true });
      await entered.promise;
      await ingest.ensureBytes("c", "same.png", conflict === "hash" ? new Uint8Array([2]) : bytes,
        { kind, stamp: conflict === "stamp" ? "changed" : null });
      if (conflict === "gone") rig.store.entryGone("c", "same.png");
      const accepted = rig.store.entryGet("c", "same.png", kind);
      gate.resolve();
      assertEquals((await pending).status, 499);
      assertEquals(rig.store.entryGet("c", "same.png", kind), accepted);
    } finally { gate.resolve(); await pending; await rig.close(); }
  });
}

for (const kind of ["input", "temp", "output"]) Deno.test(`identical ${kind} evidence does not bypass a retired caller`, async () => {
  const rig = await mkStateRig("identical-retired-caller", { hosts: { c: "fake:8188" } });
  const bytes = new Uint8Array([1]);
  try {
    await rig.ingest.ensureBytes("c", "same.png", bytes, { kind });
    const result = await rig.ingest.ingest("c", "same.png", kind, { bytes, current: () => false }).catch(error => error);
    assertEquals(result.code, "cancelled");
  } finally { await rig.close(); }
});

for (const kind of ["input", "temp"]) Deno.test(`Run capture admits ${kind} while a normal read publishes identical bytes`, async () => {
  const dir = await Deno.makeTempDir({ prefix: "capture-overlap-" });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const graph = { image: { class_type: "LoadImage", inputs: { image: `same.png [${kind}]` } },
    label: { class_type: "ImageLabel", inputs: { image: ["image", 0], text: "old" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["label", 0] } } };
  const png = testPng(10, 10, undefined, graph), input = testPng(2, 2);
  let held = false;
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async request => {
    const url = new URL(request.url);
    if (url.pathname === "/api/object_info") return Response.json({ LoadImage: loadImage(["same.png"]), SaveImage: saveImage(),
      ImageLabel: { input: { required: { image: ["IMAGE", {}], text: ["STRING", {}] } }, output: ["IMAGE"] } });
    if (url.pathname === "/api/view") {
      const bytes = url.searchParams.get("type") === kind ? input : png;
      if (bytes === input && request.method !== "HEAD" && !held) {
        held = true; entered.resolve(); await release.promise;
      }
      return new Response(request.method === "HEAD" ? null : bytes, { headers: { ETag: '"same"', "Content-Length": String(bytes.length) } });
    }
    return new Response(null, { status: 404 });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  async function call(method, path, body) {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`,
      { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) }));
    return { status: response.status, data: await response.json() };
  }
  let preparing;
  try {
    await engine.ctx.ingest.ensure("fake", "source_00001_.png");
    const { data: probe } = await call("GET", "/probe/fake%3Asource_00001_.png");
    const recipe = makeVariationRecipe(), runId = crypto.randomUUID();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "overlap" });
    recipe.seed("texts", "label.text", probe.parameters.find(parameter => parameter.id === "label.text"),
      { enabled: true, text: "new", tpl: {} });
    const encoded = encodeHistoryRecipe(recipe.capture(), runId);
    const target = { id: "fake:source_00001_.png", host: "fake", filename: "source_00001_.png",
      origin: probe.context.origin, context: probe.context };
    assertEquals((await call("POST", "/history", { runId, format: 1, cohortMode: "single",
      targets: [target], recipe: encoded.recipe, resources: encoded.resources })).status, 200);
    preparing = call("POST", `/history/${runId}/prepare`);
    await entered.promise;
    assertEquals((await engine.ctx.ingest.ensure("fake", "same.png", kind, { priority: "high" })).status, 200);
    release.resolve();
    const prepared = await preparing;
    assertEquals(prepared.status, 200);
    assertEquals(prepared.data.admittedTotal, 1, JSON.stringify({ ...prepared.data, problems: engine.ctx.store.variationLogProblems(runId) }));
  } finally {
    release.resolve(); await preparing;
    await engine.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true });
  }
});
