import { assert, assertEquals } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { inputContract, parseExactJson, stringifyExactJson } from "../src/parameters.mjs";
import { decodeHistoryRecipe, encodeHistoryRecipe, planHistoryOverlay } from "../src/features/variations/history-codec.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { testPng } from "./helpers/png.mjs";

const byteLength = text => new TextEncoder().encode(text).byteLength;
const largeListing = Array.from({ length: 3050 }, (_, i) => `reference-photos/${"unused-".repeat(12)}${i}.png`);
const rowIds = ["left.image", "right.image"];
const original = ["left-original.png", "right-original.png"];
const selected = { kind: "reference", value: "selected.png" };

function imageParameters(files) {
  const schema = { type: "COMBO", status: "known", image_upload: true, image_folder: "input", options: files, tooltip: "Input image" };
  return rowIds.map((id, i) => ({ id, type: "LoadImage", key: "image", nodeIds: [id.split(".")[0]],
    valueKind: "string", kind: "image", label: `Image ${i + 1}`, current: original[i], schema, contract: inputContract(schema), files }));
}

function imageRecipe(parameters, edit = true) {
  const recipe = makeVariationRecipe();
  recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
  for (const p of parameters) {
    recipe.seed("images", p.id, p, { enabled: false, items: [{ kind: "reference", value: p.current }] });
    if (edit) {
      recipe.write("images", p.id, "enabled", true);
      recipe.write("images", p.id, "items", [p.id === rowIds[0] ? selected : { kind: "target" }]);
    }
  }
  return recipe;
}

function withListedMetadata(recipe, snapshot) {
  return { ...recipe, images: Object.fromEntries(rowIds.map(id =>
    [id, { ...recipe.images[id], metadata: snapshot.images[id].metadata }])) };
}

Deno.test("saved recipe size is independent of the two live 3050-file image listings", () => {
  const runId = crypto.randomUUID();
  const large = imageRecipe(imageParameters(largeListing)), small = imageRecipe(imageParameters(["unused.png"]));
  const enumMetadata = { schema: { type: "COMBO", options: ["nearest", "linear"] }, contract: { choices: { evidence: "closed", values: ["nearest", "linear"] } } };
  for (const recipe of [large, small]) recipe.seed("enums", "resize.method", enumMetadata, { enabled: false, picks: ["nearest"] });
  const snapshot = large.capture(), encoded = encodeHistoryRecipe(snapshot, runId), short = encodeHistoryRecipe(small.capture(), runId);
  const size = byteLength(stringifyExactJson({ format: encoded.format, recipe: encoded.recipe, resources: encoded.resources }));
  const shortSize = byteLength(stringifyExactJson({ format: short.format, recipe: short.recipe, resources: short.resources }));
  assert(size < 50_000 && size === shortSize, `encoded ${size} bytes with 3050 files or ${shortSize} bytes with one file per field`);
  assertEquals(encoded.recipe, short.recipe);
  assertEquals(encoded.recipe.enums["resize.method"].metadata, enumMetadata);
  assertEquals(encoded.format, 1);
  for (const id of rowIds) {
    const { metadata, values, baseline } = encoded.recipe.images[id], raw = snapshot.images[id];
    const { files, schema: { options, ...schema }, contract: { choices: { values: listed, ...choices }, ...contract }, ...identity } = raw.metadata;
    assertEquals([files.length, options.length, listed.length], [3050, 3050, 3050], "encoding leaves the live metadata intact");
    assertEquals(metadata, { ...identity, schema, contract: { ...contract, choices } });
    assertEquals(values.enabled, raw.values.enabled);
    assertEquals(values.items.map(item => item.name ?? item.kind), raw.values.items.map(item => item.value ?? item.kind));
    assertEquals(baseline.enabled, raw.baseline.enabled);
    assertEquals(baseline.items.map(item => item.name), raw.baseline.items.map(item => item.value));
  }
  assertEquals(encoded.resources, short.resources);
});

Deno.test("format 1 decoding and overlay recall preserve the same edits with or without old listings", () => {
  const parameters = imageParameters(largeListing), snapshot = imageRecipe(parameters).capture(), id = crypto.randomUUID();
  const encoded = encodeHistoryRecipe(snapshot, id);
  const resources = encoded.resources.map(resource => ({ ...resource, hash: "a".repeat(64) }));
  const compact = { id, format: 1, cohortMode: "single", recipe: encoded.recipe, resources };
  const legacy = { ...compact, recipe: withListedMetadata(compact.recipe, snapshot) };
  const compactRecipe = decodeHistoryRecipe(compact), legacyRecipe = decodeHistoryRecipe(legacy);
  assertEquals(legacyRecipe.images[rowIds[0]].metadata.files.length, 3050, "old rows decode without rewriting metadata");
  assertEquals(legacyRecipe, withListedMetadata(compactRecipe, snapshot));
  const destination = imageRecipe(parameters, false).capture(), catalogue = { parameters };
  const current = planHistoryOverlay(compact, destination, [catalogue], "single");
  assertEquals(planHistoryOverlay(legacy, destination, [catalogue], "single"), current);
  assertEquals(current.counts, { applied: 2, skipped: 0, saved: 2 });
  assertEquals(current.warnings, []);
  assertEquals(current.patch, rowIds.flatMap(imageId => [
    { domain: "images", id: imageId, name: "enabled", value: true },
    { domain: "images", id: imageId, name: "items", value: compactRecipe.images[imageId].values.items },
  ]));
});

Deno.test("history HTTP compacts direct captures and recalls, plans and dispatches the exact image edits", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-compact-history-" }), prompts = [];
  const filename = "source_00001_.png";
  const graph = {
    left: { class_type: "LoadImage", inputs: { image: original[0] } },
    right: { class_type: "LoadImage", inputs: { image: original[1] } },
    combine: { class_type: "Combine", inputs: { left: ["left", 0], right: ["right", 0] } },
    save: { class_type: "SaveImage", inputs: { images: ["combine", 0], filename_prefix: "source" } },
  };
  const output = testPng(10, 10, undefined, graph);
  const inputs = new Map([...original, selected.value].map((name, i) => [name, testPng(10 + i, 10)]));
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({
      LoadImage: { input: { required: { image: [[...inputs.keys(), ...largeListing.slice(inputs.size)], { image_upload: true, image_folder: "input" }] } }, output: ["IMAGE"] },
      Combine: { input: { required: { left: ["IMAGE"], right: ["IMAGE"] } }, output: ["IMAGE"] },
      SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } }, output_node: true },
    });
    if (url.pathname === "/api/view") {
      const name = url.searchParams.get("filename");
      const bytes = url.searchParams.get("type") === "input" ? inputs.get(name) : name === filename ? output : null;
      if (bytes) return new Response(req.method === "HEAD" ? null : bytes, { headers: { ETag: '"fixture"', "Content-Length": String(bytes.length) } });
    }
    if (url.pathname === "/api/prompt") {
      prompts.push((await req.json()).prompt);
      return Response.json({ prompt_id: `job-${prompts.length}`, node_errors: {} });
    }
    return new Response(null, { status: 404 });
  });
  let engine;
  try {
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
    const call = async (method, path, body) => {
      const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
        method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body) }),
      }));
      const result = await response.text();
      assertEquals(response.status, 200, `${method} ${path}: ${result.slice(0, 1000)}`);
      return parseExactJson(result);
    };
    await engine.ctx.ingest.ensure("fake", filename);
    const { parameters, context } = await call("GET", `/probe/fake%3A${filename}`);
    const images = rowIds.map(id => parameters.find(p => p.id === id));
    assertEquals(images.map(p => p.schema.options.length), [3050, 3050]);
    const snapshot = imageRecipe(images.map(p => ({ ...p, label: p.id, files: p.schema.options }))).capture();
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(snapshot, runId);
    const target = { id: `fake:${filename}`, host: "fake", filename, origin: context.origin, context };
    const capture = { runId, format: 1, cohortMode: "single", targets: [target], destination: target.origin,
      recipe: withListedMetadata(encoded.recipe, snapshot), resources: encoded.resources };
    await call("POST", "/history", capture);
    const begun = engine.ctx.store.variationLogRecipe(runId);
    const prepared = await call("POST", `/history/${runId}/prepare`);
    const sealed = engine.ctx.store.variationLogRecipe(runId);
    assertEquals(prepared.admittedTotal, 1);
    assertEquals((await call("POST", `/history/${runId}/targets/0/run`, { manifestDigest: prepared.manifestDigest, destination: target.origin })).state, "confirmed");
    await call("POST", `/history/${runId}/finish`, {});
    const opened = await call("POST", `/history/${runId}/open`);
    const { id, host, origin, context: recalledContext, historyRef, catalogue } = opened.targets[0];
    assertEquals(catalogue.parameters.find(p => p.id === rowIds[0]).schema.options.length, 3050, "recall uses live declarations");
    assertEquals(opened.recipe.images[rowIds[0]].values.items.map(item => item.name), [selected.value]);
    assertEquals(opened.recipe.images[rowIds[0]].baseline.items.map(item => item.name), [original[0]]);
    assertEquals(opened.recipe.images[rowIds[1]].values.items, [{ kind: "target" }]);
    const nextId = crypto.randomUUID(), next = encodeHistoryRecipe(opened.recipe, nextId);
    const recalled = { ...capture, runId: nextId, recipe: next.recipe, resources: next.resources,
      targets: [{ id, host, filename, origin, context: recalledContext, historyRef }] };
    const plan = await call("POST", "/plan", recalled);
    assertEquals(plan.map(({ index, count, problem }) => ({ index, count, problem })), [{ index: 0, count: 1, problem: null }]);
    await call("POST", "/history", recalled);
    const resealed = await call("POST", `/history/${nextId}/prepare`);
    assertEquals(resealed.admittedTotal, 1);
    assertEquals((await call("POST", `/history/${nextId}/targets/0/run`, { manifestDigest: resealed.manifestDigest, destination: target.origin })).state, "confirmed");
    await call("DELETE", `/history/${runId}/leases/${opened.leaseId}`);
    const expected = { ...graph,
      left: { ...graph.left, inputs: { image: selected.value } },
      right: { ...graph.right, inputs: { image: `${filename} [output]` } },
      save: { ...graph.save, inputs: { ...graph.save.inputs, filename_prefix: "source_00001_" } },
    };
    assertEquals(prompts, [expected, expected]);
    for (const recipeJson of [begun, sealed, engine.ctx.store.variationLogRecipe(nextId)]) {
      const size = byteLength(recipeJson);
      assert(size < 50_000, `persisted recipe_json is ${size} bytes`);
      assertEquals(parseExactJson(recipeJson).format, 1);
    }
    await call("POST", "/history", { ...capture, recipe: encoded.recipe }); // Same capture digest across both inputs.
  } finally {
    await engine?.close();
    await fake.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});
