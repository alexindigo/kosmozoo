import { assert, assertEquals } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { testPng } from "./helpers/png.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { encodeHistoryRecipe, decodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { sourceImage, imageIdentity, validImageSet } from "../src/features/variations/recipe-model.mjs";
import { sourceOrigin } from "../src/source-origin.mjs";
import { parseExactJson, stringifyExactJson } from "../src/parameters.mjs";
import { sha256 } from "../src/cache.mjs";

Deno.test("engine references: recovered input/temp bytes reach ordinary serving and selected-reference archives", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-reference-freshness-" });
  const graph = { load: { class_type: "LoadImage", inputs: { image: "original.png" } },
    save: { class_type: "SaveImage", inputs: { images: ["load", 0], filename_prefix: "source" } } };
  const a = testPng(12, 12, [1, 2, 3, 255]), b = testPng(12, 12, [4, 5, 6, 255]);
  const targetBytes = testPng(12, 12, [9, 8, 7, 255], graph);
  const values = { input: { bytes: a, stamp: "A" }, temp: { bytes: a, stamp: "A" } };
  let selectedReads = 0;
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({ LoadImage: { input: { required: { image: [["original.png"], { image_upload: true }] } } }, SaveImage: { output_node: true, input: {} } });
    if (url.pathname !== "/api/view") return new Response(null, { status: 404 });
    const root = url.searchParams.get("type"), name = url.searchParams.get("filename");
    const selected = name === "pick.png" && values[root];
    const { bytes, stamp } = selected || { bytes: name === "target.png" ? targetBytes : a, stamp: "original" };
    if (selected && req.method !== "HEAD") { selectedReads++; values[root] = { bytes: b, stamp: "B" }; }
    return new Response(req.method === "HEAD" ? null : bytes, { headers: { ETag: `"${stamp}"`, "Content-Length": String(bytes.length) } });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
    KOZMOZOO_HOSTS: `source=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/plugins`, KOZMOZOO_REVALIDATE_MS: "3600000" } });
  const call = async (method, path, body) => {
    const response = await engine.router.handle(new Request(`http://local/api/features/variations${path}`, { method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body) }) }));
    const data = parseExactJson(await response.text()); assert(response.ok, stringifyExactJson(data)); return data;
  };
  try {
    for (const root of ["input", "temp"]) {
      assertEquals(new Uint8Array((await engine.ctx.ingest.ensure("source", "pick.png", root)).bytes), a);
      assertEquals(engine.ctx.store.resourceCacheGet("source", "pick.png", root).stamp, '"A"');
      await engine.ctx.ingest.revalidateNow("source", "pick.png", { kind: root });
      assertEquals(engine.ctx.store.resourceCacheGet("source", "pick.png", root), { hash: await sha256(b), stamp: '"B"' });
      const response = await engine.router.handle(new Request(`http://local/api/collections/source/entries/pick.png/bytes?kind=${root}`));
      assertEquals(new Uint8Array(await response.arrayBuffer()), b);
    }
    assertEquals((await engine.ctx.ingest.ensure("source", "target.png")).status, 200);
    const probe = await call("GET", "/probe/source%3Atarget.png");
    const recipe = makeVariationRecipe(), parameter = probe.parameters.find(p => p.id === "load.image");
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("images", "load.image", parameter, { enabled: true, items: [] });
    recipe.write("images", "load.image", "items", ["input", "temp"].map(root => sourceImage(probe.context.origin, "pick.png", root)));
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    const target = { id: "source:target.png", host: "source", filename: "target.png", origin: probe.context.origin, context: probe.context };
    await call("POST", "/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources });
    await call("POST", `/history/${runId}/prepare`);
    const detail = await call("GET", `/history/${runId}`);
    const selected = detail.resources.filter(resource => resource.name === "pick.png");
    assertEquals(selected.map(resource => resource.root).sort(), ["input", "temp"]);
    for (const resource of selected) {
      assertEquals(resource.hash, await sha256(b));
      const archived = await engine.router.handle(new Request(`http://local/api/features/variations/history/${runId}/resources/${resource.id}/bytes`));
      assertEquals(archived.status, 200);
      assertEquals(new Uint8Array(await archived.arrayBuffer()), b);
    }
    assertEquals(selectedReads, 4, "history uses the two recovered cached resources");
  } finally { await engine.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true }); }
});

Deno.test("engine references: address-only preview counts two, preparation excludes the foreign temp-equal reference", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-reference-estimate-" });
  const name = "same.png", filename = "target.png";
  const graph = {
    input: { class_type: "LoadImage", inputs: { image: name } },
    output: { class_type: "LoadImage", inputs: { image: `${name} [output]` } },
    temp: { class_type: "LoadImage", inputs: { image: `${name} [temp]` } },
    save: { class_type: "SaveImage", inputs: { images: ["temp", 0], filename_prefix: "roots" } },
  };
  const pixels = { input: testPng(12, 12, [200, 40, 40, 255]),
    output: testPng(12, 12, [40, 160, 60, 255]), temp: testPng(12, 12, [40, 70, 200, 255]) };
  const targetBytes = testPng(12, 12, [4, 5, 6, 255], graph);
  let foreignReads = 0;
  const hosts = ["source", "foreign"].map(host => Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({
      LoadImage: { output: ["IMAGE"], input: { required: { image: [[name], { image_upload: true }] } } },
      SaveImage: { output_node: true, input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } } },
    });
    if (url.pathname !== "/api/view") return new Response(null, { status: 404 });
    const file = url.searchParams.get("filename"), root = url.searchParams.get("type");
    const bytes = host === "foreign" ? pixels.temp : file === filename ? targetBytes : pixels[root];
    if (host === "foreign" && req.method !== "HEAD") foreignReads++;
    return bytes ? new Response(req.method === "HEAD" ? null : bytes,
      { headers: { ETag: `"${host}/${root}/${file}"`, "Content-Length": String(bytes.length) } }) : new Response(null, { status: 404 });
  }));
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
    KOZMOZOO_HOSTS: hosts.map((server, i) => `${["source", "foreign"][i]}=127.0.0.1:${server.addr.port}`).join(","), KOZMOZOO_PLUGINS: `${dir}/plugins` } });
  async function call(method, path, body) {
    const response = await engine.router.handle(new Request(`http://local/api/features/variations${path}`, { method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body) }) }));
    const data = parseExactJson(await response.text());
    assert(response.ok, stringifyExactJson(data)); return data;
  }
  try {
    await engine.ctx.ingest.ensure("source", filename);
    const probe = await call("GET", `/probe/source%3A${filename}`);
    const recipe = makeVariationRecipe(), parameter = probe.parameters.find(p => p.id === "temp.image");
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("images", "temp.image", parameter, { enabled: true, items: [] });
    recipe.write("images", "temp.image", "items", [
      sourceImage(probe.context.origin, name, "input"),
      sourceImage(sourceOrigin("foreign", engine.ctx.sourceActivity.source("foreign")), "temp-copy.png", "input"),
    ]);
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    const body = { cohortMode: "single", targets: [{ id: `source:${filename}`, host: "source", filename,
      origin: probe.context.origin, context: probe.context }], recipe: encoded.recipe, resources: encoded.resources };
    assertEquals(encoded.files.size, 0, "source-tab selections remain references");
    assertEquals((await call("POST", "/plan", body))[0].count, 2);
    assertEquals(foreignReads, 0, "address-only preview does not fetch foreign bytes");
    await call("POST", "/history", { ...body, runId, format: 1 });
    assertEquals((await call("POST", `/history/${runId}/prepare`)).admittedTotal, 1);
    assertEquals(foreignReads, 1, "preparation acquires bytes before excluding current-equivalent content");
  } finally {
    await engine.close();
    for (const server of hosts) await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("engine references: 20 source/root resources archive cache-first, upload by destination receipt, Run and old File recall", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-engine-refs-" });
  const graph = { load: { class_type: "LoadImage", inputs: { image: "original.png" } },
    save: { class_type: "SaveImage", inputs: { images: ["load", 0], filename_prefix: "source" } } };
  const original = testPng(12, 12, [1, 2, 3, 255]), targetBytes = testPng(12, 12, [9, 8, 7, 255], graph);
  const hosts = Array.from({ length: 3 }, () => ({ inputs: new Map([["original.png", original]]), outputs: new Map([["target.png", targetBytes]]), reads: [], uploads: [], jobs: [] }));
  const servers = hosts.map(host => Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/v1/photos/42") return Response.json({ id: 42, src: { original: `${url.origin}/api/view?type=input&filename=original.png` } });
    if (url.pathname === "/api/object_info") return Response.json({ LoadImage: { input: { required: { image: [["original.png"], { image_upload: true }] } } }, SaveImage: { output_node: true, input: {} } });
    if (url.pathname === "/api/view") {
      const name = [url.searchParams.get("subfolder"), url.searchParams.get("filename")].filter(Boolean).join("/"), root = url.searchParams.get("type");
      const bytes = (root === "input" ? host.inputs : host.outputs).get(name);
      if (req.method !== "HEAD") host.reads.push([root, name]);
      return bytes ? new Response(req.method === "HEAD" ? null : bytes, { headers: { ETag: `"${root}/${name}"`, "Content-Length": String(bytes.length) } }) : new Response(null, { status: 404 });
    }
    if (url.pathname === "/api/upload/image") {
      const file = (await req.formData()).get("image"), bytes = new Uint8Array(await file.arrayBuffer());
      const name = `delivered-${host.uploads.length}-${file.name}`;
      host.inputs.set(name, bytes); host.uploads.push({ name, bytes }); return Response.json({ name, type: "input", subfolder: "" });
    }
    if (url.pathname === "/api/prompt") { host.jobs.push(parseExactJson(await req.text())); return Response.json({ prompt_id: `job-${host.jobs.length}`, node_errors: {} }); }
    return new Response(null, { status: 404 });
  }));
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
    KOZMOZOO_HOSTS: servers.map((server, i) => `${["source", "foreign", "destination"][i]}=127.0.0.1:${server.addr.port}`).join(","), KOZMOZOO_PLUGINS: `${dir}/plugins` } });
  const call = async (method, path, body) => {
    const response = await engine.router.handle(new Request(`http://local/api/features/variations${path}`, { method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body) }) }));
    const data = parseExactJson(await response.text()); assert(response.ok, stringifyExactJson(data)); return data;
  };
  try {
    await engine.ctx.ingest.ensure("source", "target.png");
    const probe = await call("GET", "/probe/source%3Atarget.png");
    const foreign = sourceOrigin("foreign", engine.ctx.sourceActivity.source("foreign"));
    const destination = sourceOrigin("destination", engine.ctx.sourceActivity.source("destination"));
    const selected = [];
    for (let i = 0; i < 20; i++) {
      const root = i % 2 ? "output" : "input", name = `dir/pick-${i}.png`;
      (root === "input" ? hosts[1].inputs : hosts[1].outputs).set(name, testPng(12, 12, [i * 11, 10, 20, 255]));
      selected.push(sourceImage(foreign, name, root));
    }
    assert(validImageSet(selected)); assertEquals(new Set(selected.map(imageIdentity)).size, 20);
    const recipe = makeVariationRecipe(), parameter = probe.parameters.find(p => p.id === "load.image");
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("images", "load.image", parameter, { enabled: true, items: [] }); recipe.write("images", "load.image", "items", selected);
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    assertEquals(encoded.files.size, 0);
    const target = { id: "source:target.png", host: "source", filename: "target.png", origin: probe.context.origin, context: probe.context };
    const before = hosts[1].reads.length;
    const planned = await call("POST", "/plan", { cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources, destination });
    assertEquals(planned[0].count, 20, stringifyExactJson(planned));
    assertEquals(hosts[1].reads.length, before, "preview does not fetch selected foreign bytes");
    // A cached selected image does not need a second upstream GET at preparation.
    await engine.ctx.ingest.ensure("foreign", "dir/pick-0.png", "input", { priority: "high" });
    const cachedReads = hosts[1].reads.length;
    await call("POST", "/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources, destination });
    const prepared = await call("POST", `/history/${runId}/prepare`);
    const detail = await call("GET", `/history/${runId}`);
    assertEquals(detail.resources.filter(r => r.source === "foreign" && r.hash).length, 20);
    assertEquals(hosts[1].reads.length - cachedReads, 19, "all foreign resources read once, cached one reused");
    const active = detail.recipe.images["load.image"].values.items.map(item => item.resourceId);
    const result = await call("POST", `/history/${runId}/targets/0/run`, { destination, manifestDigest: prepared.manifestDigest });
    assertEquals(result.effectCounts.confirmed, 20);
    assertEquals(hosts[0].uploads.length + hosts[1].uploads.length, 0);
    for (const [i, resourceId] of active.entries()) {
      const receipt = parseExactJson(engine.ctx.store.variationLogEffect(runId, 0, `upload-${resourceId}`).result_json);
      assertEquals(receipt.origin, destination);
      assertEquals(hosts[2].inputs.get(receipt.value), (selected[i].root === "input" ? hosts[1].inputs : hosts[1].outputs).get(`dir/pick-${i}.png`));
      assertEquals(hosts[2].jobs[i].prompt.load.inputs.image, receipt.value);
    }
    assertEquals(hosts[2].jobs.length, 20);
    assert(hosts[2].jobs.every(job => hosts[2].inputs.has(job.prompt.load.inputs.image)));
    const reopened = await call("POST", `/history/${runId}/open`);
    assertEquals(decodeHistoryRecipe(reopened).images["load.image"].values.items.length, 20);
    await call("DELETE", `/history/${runId}/leases/${reopened.leaseId}`);
    // Existing format-1 File archives still encode, PUT, prepare and recall.
    const oldId = crypto.randomUUID(), file = new File([original], "browser.png", { type: "image/png" });
    recipe.write("images", "load.image", "items", [{ kind: "upload", name: file.name, file }]);
    const old = encodeHistoryRecipe(recipe.capture(), oldId);
    await call("POST", "/history", { runId: oldId, format: 1, cohortMode: "single", targets: [target], recipe: old.recipe, resources: old.resources, destination });
    for (const [id, value] of old.files) {
      const response = await engine.router.handle(new Request(`http://local/api/features/variations/history/${oldId}/resources/${id}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: value }));
      assertEquals(response.status, 200); await response.text();
    }
    await call("POST", `/history/${oldId}/prepare`);
    const oldRecall = await call("POST", `/history/${oldId}/open`);
    assertEquals(oldRecall.recipe.images["load.image"].values.items[0].sourceKind, "upload");
    assert(oldRecall.recipe.images["load.image"].values.items[0].hash);
    await call("DELETE", `/history/${oldId}/leases/${oldRecall.leaseId}`);
    const service = await call("POST", "/pexels/services", { name: "Fixture photos", url: `http://127.0.0.1:${servers[1].addr.port}` });
    const photoId = crypto.randomUUID();
    recipe.write("images", "load.image", "items", [{ kind: "pexels", service: service.id, url: service.url, photo: "42", name: "Photo 42" }]);
    const photo = encodeHistoryRecipe(recipe.capture(), photoId); assertEquals(photo.files.size, 0);
    await call("POST", "/history", { runId: photoId, format: 1, cohortMode: "single", targets: [target], recipe: photo.recipe, resources: photo.resources, destination });
    const photoArchive = await call("POST", `/history/${photoId}/prepare`);
    const acquiredPhoto = (await call("GET", `/history/${photoId}`)).resources.find(r => r.kind === "pexels");
    assertEquals(acquiredPhoto.name, "pexels-42.png"); assert(acquiredPhoto.hash);
    assertEquals((await call("POST", `/history/${photoId}/targets/0/run`, { destination, manifestDigest: photoArchive.manifestDigest })).effectCounts.confirmed, 1);
    const photoReceipt = parseExactJson(engine.ctx.store.variationLogEffect(photoId, 0, `upload-${acquiredPhoto.id}`).result_json);
    assertEquals(hosts[2].inputs.get(photoReceipt.value), original);
    assertEquals(hosts[2].jobs.at(-1).prompt.load.inputs.image, photoReceipt.value);
    // A forged/stale source never falls back to the first target's source.
    const staleId = crypto.randomUUID(); recipe.write("images", "load.image", "items", [sourceImage({ ...foreign, incarnation: "retired" }, "dir/pick-0.png", "input")]);
    const stale = encodeHistoryRecipe(recipe.capture(), staleId);
    await call("POST", "/history", { runId: staleId, format: 1, cohortMode: "single", targets: [target], recipe: stale.recipe, resources: stale.resources, destination });
    const staleReadCount = hosts[1].reads.length;
    const rejection = await engine.router.handle(new Request(`http://local/api/features/variations/history/${staleId}/prepare`, { method: "POST" }));
    assertEquals(rejection.status, 412); await rejection.text(); assertEquals(hosts[1].reads.length, staleReadCount);
  } finally { await engine.close(); for (const server of servers) await server.shutdown(); }
});
