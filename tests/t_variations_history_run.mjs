import { assert, assertEquals } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { ContentArchive } from "../src/content-archive.mjs";
import { testPng } from "./helpers/png.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { numericDefaults, editorDomain } from "../client-solid/features/variations/graph.mjs";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { parameterCurrent, parseExactJson, stringifyExactJson } from "../src/parameters.mjs";
import { snapshotDraft } from "../src/features/variations/recipe-model.mjs";
import { isEntryPath } from "../src/entry-path.mjs";
import { sha256 } from "../src/cache.mjs";
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

Deno.test("history list projects only captured destination names, including old pages without live sources", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-sources-" });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  const store = engine.ctx.store;
  const origin = source => ({ source, address: "127.0.0.1:9999", kind: "comfy", incarnation: "archived" });
  const target = (host, filename = "input.png") => ({ host, filename, origin: origin(host) });
  const page = async before => {
    const query = new URLSearchParams({ limit: "1", ...(before ? { before } : {}) });
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations/history?${query}`));
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    return body;
  };
  try {
    const cases = [
      { targets: [target("origin"), target("source-b")], destination: origin("acropolis"), expected: ["acropolis"] },
      { targets: [target("legacy")], expected: ["legacy"] },
      { targets: [target("source-b"), target("legacy"), target("source-b", "other.png")], expected: ["source-b", "legacy"] },
      { targets: [{ filename: "input.png", host: "not-destination-evidence" }], expected: [] },
    ].map((fixture, index) => ({ ...fixture, id: crypto.randomUUID(), at: 100 - index }));
    for (const { id, at, targets, destination } of cases) store.variationBegin({ id, now: at, format: 1,
      recipeJson: JSON.stringify({ format: 1, recipe: { private: "recipe" }, ...(destination ? { destination } : {}) }),
      targetsJson: JSON.stringify(targets), summaryJson: JSON.stringify({ targets: targets.map(t => t.filename), parameters: [] }), resources: [] });
    const before = cases.map(({ id }) => store.variationGet(id));
    let cursor = null;
    for (const { id, expected } of cases) {
      const response = await page(cursor);
      assertEquals(response.items.length, 1);
      assertEquals(response.items[0].id, id);
      assertEquals(response.items[0].summary.destinationSources, expected);
      assert(!JSON.stringify(response).includes("127.0.0.1:9999"));
      cursor = response.nextCursor;
    }
    assertEquals(cursor, null);
    assertEquals(cases.map(({ id }) => store.variationGet(id)), before, "listing must not rewrite archived rows");
  } finally { await engine.close(); await Deno.remove(dir, { recursive: true }); }
});

Deno.test("history HTTP: newline text variations queue only addressable prefixes and retain exact values", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-safe-names-" }), jobs = [], bodies = [];
  const wideKey = "p".repeat(34000);
  const graph = { text: { class_type: "Text", is_changed: ["old fingerprint"], inputs: { value: { __value__: "original" }, [wideKey]: "kept" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["text", 0] } } };
  const png = testPng(10, 10, undefined, graph);
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({ SaveImage: { output_node: true, input: {} } });
    if (url.pathname === "/api/view") return new Response(req.method === "HEAD" ? null : png, { headers: { ETag: '"fixture"', "Content-Length": String(png.length) } });
    if (url.pathname === "/api/prompt") {
      const bytes = new Uint8Array(await req.arrayBuffer());
      bodies.push(bytes); jobs.push(parseExactJson(new TextDecoder().decode(bytes)));
      return Response.json({ prompt_id: `safe-${jobs.length}`, node_errors: {} });
    }
    return new Response(null, { status: 404 });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  const call = async (method, path, body) => {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
      method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: stringifyExactJson(body) }),
    }));
    return { status: response.status, data: parseExactJson(await response.text()) };
  };
  try {
    await engine.ctx.ingest.ensure("fake", "source_00001_.png");
    const probe = (await call("GET", "/probe/fake%3Asource_00001_.png")).data;
    const recipe = makeVariationRecipe();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("texts", "text.value", probe.parameters.find(p => p.id === "text.value"),
      { enabled: true, text: "\n{{place}}\r\nwith zero bulk.\n", tpl: { place: "Chedi Daan;Temple" } });
    const wide = probe.parameters.find(p => p.key === wideKey);
    recipe.seed("texts", wide.id, wide, { enabled: false, text: "kept", tpl: {} });
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    const target = { id: "fake:source_00001_.png", host: "fake", filename: "source_00001_.png", origin: probe.context.origin, context: probe.context };
    assertEquals((await call("POST", "/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources })).status, 200);
    const prepared = await call("POST", `/history/${runId}/prepare`);
    assertEquals(prepared.status, 200, stringifyExactJson(prepared));
    const result = await call("POST", `/history/${runId}/targets/0/run`, { destination: target.origin, manifestDigest: prepared.data.manifestDigest });
    assertEquals(result.status, 200, stringifyExactJson(result));
    assertEquals(result.data.effectCounts, { sent: 2, confirmed: 2, partial: 0, unknown: 0, unsent: 0 });
    assertEquals(jobs.length, 2);
    const proofPath = `/api/features/variations/history/${runId}/targets/0/proof`;
    const page = (query = {}, path = proofPath) => engine.router.handle(new Request(`http://localhost${path}?${new URLSearchParams({
      manifestDigest: prepared.data.manifestDigest, handle: result.data.proofHandle, ...query,
    })}`));
    const chunks = [], decoder = new TextDecoder("utf-8", { fatal: true });
    let offset = 0;
    do {
      const response = await page({ offset });
      assertEquals(response.status, 200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const next = response.headers.get("X-Kosmozoo-Next-Offset");
      assert(bytes.length <= 64 * 1024);
      if (next !== null) assertEquals([bytes.length, Number(next)], [64 * 1024, offset + bytes.length]);
      chunks.push(decoder.decode(bytes, { stream: next !== null }));
      offset = next === null ? 0 : Number(next);
    } while (offset);
    assert(chunks.length >= 2, "large exact proof must cross the byte page boundary");
    const header = parseExactJson(chunks.join(""));
    assertEquals(header.planHash, result.data.planHash);
    assertEquals(header.acknowledgement, { version: 2, runId, requestId: result.data.requestId, target: { id: target.id, host: target.host, filename: target.filename }, context: probe.context });
    assertEquals(header.operations.map(op => [op.id.replace(wide.id, "<wide>"), op.disposition]), [["imageSelections:<wide>", "off"], ["imageSelections:text.value", "apply"],
      ["imageParams:text.value", "apply"], ["naming:prefix", "apply"], ["naming:suffix", "apply"]]);
    for (const [query, expected, path] of [[{ manifestDigest: "0".repeat(64) }, 409], [{ handle: crypto.randomUUID() }, 409],
      [{ job: 2 }, 409], [{ offset: -1 }, 400], [{ offset: 1_000_000 }, 410], [{}, 410, proofPath.replace("/0/", "/1/")]]) {
      const refused = await page(query, path);
      assertEquals(refused.status, expected, await refused.text());
    }
    for (const [index, place] of ["Chedi Daan", "Temple"].entries()) {
      const job = jobs[index];
      assert(isEntryPath(job.prompt.save.inputs.filename_prefix));
      const value = `\n${place}\r\nwith zero bulk.\n`;
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 6);
      assertEquals(job.prompt.save.inputs.filename_prefix, `source_00001__${place === "Chedi Daan" ? "Chedi_Daan" : "Temple_wit"}~${digest}`);
      assertEquals(job.prompt.text.inputs.value, value);
      assert(!Object.hasOwn(job.prompt.text, "is_changed"));
      assertEquals(job.extra_data.extra_pnginfo.kz.params["text.value"], job.prompt.text.inputs.value);
      const effect = engine.ctx.store.variationLogEffect(runId, 0, `job-${index}`);
      assertEquals(effect.request_hash, await sha256(bodies[index]));
      assertEquals(parseExactJson(effect.request_json).outputNames, [{ nodeId: "save", value: job.prompt.save.inputs.filename_prefix }]);
      const accepted = await page({ job: index });
      assertEquals(accepted.status, 200);
      const proof = parseExactJson(await accepted.text());
      assertEquals({ ...proof, selections: { ...proof.selections, imageParams: proof.selections.imageParams.map(id => id === wide.id ? "<wide>" : id) } },
        { index, promptId: `safe-${index + 1}`, applied: { ranges: [], imageParams: ["text.value"] },
          selections: { ranges: [], imageParams: ["text.value", "<wide>"] }, naming: ["prefix", "suffix"] });
    }
  } finally { await engine.close(); await fake.shutdown(); }
});

function recipeFor(catalogue) {
  const r = makeVariationRecipe();
  r.seed("naming", "root", {}, { prefix: "", suffix: "" });
  for (const p of catalogue.parameters) {
    const domain = editorDomain(p), label = p.id;
    const numeric = domain === "numeric" ? numericDefaults(p, false) : null;
    r.seed(domain, p.id, { ...p, label, ...numeric?.metadata }, numeric?.defaults ?? (domain === "images" ? { enabled: false, items: [{ kind: "reference", value: parameterCurrent(p) }] }
      : domain === "texts" ? { enabled: false, text: parameterCurrent(p), tpl: {} }
      : { enabled: false, candidates: [stringifyExactJson(parameterCurrent(p))] }));
  }
  r.write("numeric", "n.seed", "enabled", true);
  r.write("numeric", "n.seed", "mode", "value");
  r.write("numeric", "n.seed", "value", "18446744073709551614");
  return r;
}

Deno.test("history HTTP: immutable raw capture/archive barrier, engine plan and idempotent exact final effects", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-run-" });
  const graph = { load: { class_type: "LoadImage", inputs: { image: "original.png" } },
    n: { class_type: "Test", inputs: { seed: JSON.rawJSON("18446744073709551615"), images: ["load", 0] } },
    save: { class_type: "SaveImage", inputs: { images: ["n", 0], filename_prefix: "source" } } };
  const original = testPng(10, 10, [20, 50, 80, 255]);
  const outputs = new Map([["source_00001_.png", testPng(20, 20, [10, 30, 70, 255], graph)]]), inputs = new Map([["original.png", original]]);
  const jobs = [], uploads = [], promptGates = [], uploadGates = [];
  let acceptance = "confirmed";
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({ SaveImage: { output_node: true, input: {} } });
    if (url.pathname === "/api/view") {
      const bytes = (url.searchParams.get("type") === "input" ? inputs : outputs).get(url.searchParams.get("filename"));
      return bytes ? new Response(bytes, { headers: { ETag: '"fixture"' } }) : new Response(null, { status: 404 });
    }
    if (url.pathname === "/api/upload/image") {
      const gate = uploadGates.shift();
      if (gate) { gate.entered.resolve(); await gate.release.promise; if (gate.reject) return new Response("rejected", { status: 400 }); }
      const file = (await req.formData()).get("image"), bytes = new Uint8Array(await file.arrayBuffer());
      const name = `archived-${uploads.length}-${file.name}`; inputs.set(name, bytes); uploads.push({ name, bytes });
      return Response.json({ name, type: "input", subfolder: "" });
    }
    if (url.pathname === "/api/prompt") {
      jobs.push(await req.text()); const index = jobs.length;
      const gate = promptGates.shift();
      if (gate) { gate.entered.resolve(); await gate.release.promise; }
      return Response.json(acceptance === "uncertain" || gate?.uncertain ? {} : { prompt_id: `job-${index}`, node_errors: acceptance === "partial" ? { save: { errors: ["fixture"] } } : {} });
    }
    return new Response(null, { status: 404 });
  });
  const env = { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` };
  let engine = await buildContext({ env, start: false });
  const call = async (method, path, body) => {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
      method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: stringifyExactJson(body) }),
    }));
    return { status: response.status, data: parseExactJson(await response.text()) };
  };
  const run = (id, prepared, destination, index = 0) => call("POST", `/history/${id}/targets/${index}/run`, { destination, manifestDigest: prepared.manifestDigest });
  try {
    await engine.ctx.ingest.ensure("fake", "source_00001_.png");
    const probe = (await call("GET", "/probe/fake%3Asource_00001_.png")).data;
    const raw = recipeFor(probe), id = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw.capture(), id);
    const target = { id: "fake:source_00001_.png", host: "fake", filename: "source_00001_.png", origin: probe.context.origin, context: probe.context };
    const capture = { runId: id, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources };
    for (const phase of ["target-read", "attached-resource"]) {
      const deletedId = crypto.randomUUID(), entered = deferred(), resume = deferred();
      const owner = phase === "target-read" ? engine.ctx.ingest : ContentArchive.prototype;
      const method = phase === "target-read" ? "ensure" : "retain", originalMethod = owner[method];
      let first = true;
      owner[method] = async function (...args) {
        const result = await originalMethod.apply(this, args);
        if (first) { first = false; entered.resolve(); await resume.promise; }
        return result;
      };
      const before = { jobs: jobs.length, uploads: uploads.length };
      try {
        const deleted = encodeHistoryRecipe(raw.capture(), deletedId);
        assertEquals((await call("POST", "/history", { ...capture, runId: deletedId, recipe: deleted.recipe, resources: deleted.resources })).status, 200);
        const preparing = call("POST", `/history/${deletedId}/prepare`);
        await entered.promise;
        assertEquals((await call("DELETE", `/history/${deletedId}`)).status, 200);
        assertEquals(engine.ctx.store.variationGet(deletedId).targets_json, null);
        resume.resolve();
        const result = await preparing;
        assertEquals(result.status, 410, stringifyExactJson(result));
        assert(result.data.error.includes("unavailable"));
        assertEquals({ jobs: jobs.length, uploads: uploads.length }, before);
      } finally { resume.resolve(); owner[method] = originalMethod; }
    }
    assertEquals((await call("POST", "/history", capture)).status, 200);
    assertEquals((await call("POST", "/history", capture)).status, 200);
    assertEquals(jobs.length + uploads.length, 0);
    assertEquals((await run(id, { manifestDigest: "a".repeat(64) }, target.origin)).status, 409);
    const prepared = await call("POST", `/history/${id}/prepare`);
    assertEquals(prepared.status, 200, stringifyExactJson(prepared));
    assertEquals(jobs.length + uploads.length, 0);
    assertEquals((await call("POST", "/history", capture)).status, 200, "same initial capture remains idempotent after derived graph resources are reserved");
    const heldReply = { entered: deferred(), release: deferred() }; promptGates.push(heldReply);
    const sending = run(id, prepared.data, target.origin);
    await heldReply.entered.promise;
    let sendingDetail, sendingList;
    try {
      sendingDetail = (await call("GET", `/history/${id}`)).data;
      assertEquals(sendingDetail.submission, { sent: 1, total: 1 });
      assertEquals((await call("GET", `/history/${id}/progress`)).data, sendingDetail.submission);
      assertEquals(sendingDetail.summary.submitted, 0, "body-written progress never claims queue acceptance");
      sendingList = (await call("GET", "/history")).data.items.find(item => item.id === id);
      assertEquals(sendingDetail.effects.find(effect => effect.kind === "permutation").state, "started");
    } finally { heldReply.release.resolve(); }
    const submitted = await sending;
    assertEquals(sendingDetail.summary.effects, { sent: 1, confirmed: 0, partial: 0, unknown: 1, unsent: 0 });
    assertEquals(sendingList.summary.effects, sendingDetail.summary.effects);
    assertEquals(submitted.status, 200, stringifyExactJson(submitted));
    assertEquals(submitted.data.state, "confirmed");
    assertEquals(submitted.data.effectCounts, { sent: 1, confirmed: 1, partial: 0, unknown: 0, unsent: 0 });
    assertEquals((await call("GET", `/history/${id}`)).data.submission, { sent: 1, total: 1 });
    assertEquals(parseExactJson(jobs[0]).prompt.n.inputs.seed, 18446744073709551614n);
    assertEquals((await run(id, prepared.data, target.origin)).status, 409);
    assertEquals((await run(id, { manifestDigest: "0".repeat(64) }, target.origin)).status, 409);
    assertEquals(jobs.length, 1);
    const immutableTarget = engine.ctx.store.variationLogTarget(id, 0, prepared.data.manifestDigest);
    await engine.close();
    // Ordinary cache and originals are not the saved configuration's identity.
    await Deno.remove(`${dir}/cache`, { recursive: true }); outputs.clear(); inputs.clear();
    engine = await buildContext({ env, start: false });
    assertEquals((await run(id, prepared.data, target.origin)).status, 409, "restart does not replay a sealed target");
    const opened = await call("POST", `/history/${id}/open`);
    assertEquals(opened.status, 200, stringifyExactJson(opened));
    assertEquals(opened.data.recipe.numeric["n.seed"].values.value, "18446744073709551614");
    const nextId = crypto.randomUUID(), next = encodeHistoryRecipe(opened.data.recipe, nextId), recalled = opened.data.targets[0];
    const nextTarget = { id: recalled.id, host: recalled.host, filename: recalled.filename, origin: recalled.origin, context: recalled.context, historyRef: recalled.historyRef };
    assertEquals((await call("POST", "/history", { runId: nextId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: next.recipe, resources: next.resources })).status, 200);
    const nextPrepared = await call("POST", `/history/${nextId}/prepare`);
    assertEquals(nextPrepared.status, 200, stringifyExactJson(nextPrepared));
    assertEquals((await run(nextId, nextPrepared.data, nextTarget.origin)).data.effectCounts.confirmed, 1);
    assertEquals(jobs.length, 2);
    assertEquals(parseExactJson(jobs[1]).prompt.n.inputs.seed, 18446744073709551614n);
    const assigned = parseExactJson(jobs[1]).prompt.load.inputs.image;
    assertEquals(inputs.get(assigned), original);
    assertEquals(engine.ctx.store.variationLogTarget(id, 0, prepared.data.manifestDigest), immutableTarget);
    assertEquals((await call("GET", "/history")).data.items.length, 2);
    // Deleting the original row cannot revoke the already opened draft's bytes.
    assertEquals((await call("DELETE", `/history/${id}`)).status, 200);
    assertEquals((await call("DELETE", `/history/${id}`)).status, 200);
    const retained = await engine.router.handle(new Request(`http://localhost/api/features/variations/history/${id}/resources/target-0/bytes?lease=${opened.data.leaseId}`));
    assertEquals(retained.status, 200);
    assertEquals((await call("GET", `/history/${id}`)).status, 410);
    for (const mode of ["partial", "uncertain", "storage-failure"]) {
      acceptance = mode === "storage-failure" ? "confirmed" : mode;
      const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(opened.data.recipe, runId);
      assertEquals((await call("POST", "/history", { runId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: encoded.recipe, resources: encoded.resources })).status, 200);
      const saved = await call("POST", `/history/${runId}/prepare`);
      assertEquals(saved.status, 200, stringifyExactJson(saved));
      const before = jobs.length;
      const saveResult = engine.ctx.store.variationLogEffectResult.bind(engine.ctx.store);
      if (mode === "storage-failure") engine.ctx.store.variationLogEffectResult = (...args) => {
        if (args[2].startsWith("job-")) throw new Error("fixture receipt disk failure");
        return saveResult(...args);
      };
      let result;
      try { result = await run(runId, saved.data, nextTarget.origin); }
      finally { engine.ctx.store.variationLogEffectResult = saveResult; }
      if (mode === "storage-failure") {
        assertEquals(result.data.state, "uncertain");
        assert(result.data.problem.message.includes("receipt disk failure"));
        assertEquals(result.data.problem.code, "dispatch-tracking");
        assertEquals(result.data.problem.effects.unknown, 1);
        assertEquals(engine.ctx.store.variationEffects(runId).find(e => e.kind === "permutation").state, "started");
      } else {
        assertEquals(result.data.state, mode);
        assertEquals(result.data.effectCounts, { sent: 1, confirmed: 0, partial: mode === "partial" ? 1 : 0, unknown: mode === "uncertain" ? 1 : 0, unsent: 0 });
        assertEquals(result.data.problem.target.name, nextTarget.filename);
      }
      assertEquals((await call("POST", `/history/${runId}/finish`, {})).status, 200);
      const detail = (await call("GET", `/history/${runId}`)).data;
      assertEquals(detail.summary.effects.confirmed, 0);
      assertEquals(detail.summary.effects[mode === "partial" ? "partial" : "unknown"], 1);
      assert(detail.summary.problems.length > 0);
      assertEquals(detail.summary.problems[0].target.name, nextTarget.filename);
      assertEquals(jobs.length, before + 1);
      assertEquals((await run(runId, saved.data, nextTarget.origin)).status, 409);
      assertEquals(jobs.length, before + 1, "repeated partial/uncertain dispatch never re-enters enqueue");
      await call("DELETE", `/history/${runId}`);
      assertEquals(engine.ctx.store.variationResources(runId).length > 0, mode !== "partial",
        "unresolved effects, not finished request pins, protect uncertain bytes");
    }
    const invalidId = crypto.randomUUID(), invalidRecipe = snapshotDraft(opened.data.recipe);
    invalidRecipe.numeric["n.seed"].values.value = "1e";
    const invalid = encodeHistoryRecipe(invalidRecipe, invalidId), beforeInvalid = { jobs: jobs.length, uploads: uploads.length };
    assertEquals((await call("POST", "/history", { runId: invalidId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: invalid.recipe, resources: invalid.resources })).status, 200);
    const invalidPrepared = await call("POST", `/history/${invalidId}/prepare`);
    assertEquals(invalidPrepared.status, 200);
    assertEquals((await call("POST", `/history/${invalidId}/finish`, {})).status, 200);
    const invalidDetail = (await call("GET", `/history/${invalidId}`)).data;
    assertEquals(invalidDetail.outcome, "rejected");
    assert(invalidDetail.admission[0].problem.message.includes("Enter a number"));
    assertEquals((await call("POST", `/history/${invalidId}/prepare`)).data, invalidPrepared.data);
    assertEquals((await call("GET", `/history/${invalidId}`)).data.admission, invalidDetail.admission);
    assertEquals(invalidDetail.recipe.numeric["n.seed"].values.value, "1e");
    assertEquals({ jobs: jobs.length, uploads: uploads.length }, beforeInvalid);
    const overId = crypto.randomUUID(), overRecipe = snapshotDraft(opened.data.recipe);
    Object.assign(overRecipe.numeric["n.seed"].values, { mode: "range", min: "1", max: "1020", rawIncrement: "1" });
    const over = encodeHistoryRecipe(overRecipe, overId);
    const overCapture = { runId: overId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: over.recipe, resources: over.resources };
    const preview = await call("POST", "/plan", overCapture);
    assertEquals(preview.data[0].count, 1020, stringifyExactJson(preview));
    assertEquals(preview.data[0].problem.code, "too-many");
    assertEquals((await call("POST", "/history", overCapture)).status, 200);
    const overPrepared = await call("POST", `/history/${overId}/prepare`);
    assertEquals(overPrepared.status, 200, stringifyExactJson(overPrepared));
    assertEquals((await call("POST", `/history/${overId}/finish`, {})).status, 200);
    const overDetail = (await call("GET", `/history/${overId}`)).data;
    assertEquals(overDetail.admission, preview.data);
    assertEquals(overDetail.outcome, "rejected");
    assertEquals(overPrepared.data.admittedTotal, 0, "workload size cannot become admitted submission work");
    assertEquals((await run(overId, overPrepared.data, nextTarget.origin)).status, 409);
    assertEquals({ jobs: jobs.length, uploads: uploads.length }, beforeInvalid);
    acceptance = "confirmed";
    const largeId = crypto.randomUUID(), largeRecipe = snapshotDraft(opened.data.recipe);
    const images = Array.from({ length: 80 }, (_, i) => testPng(8, 8, [i * 3, 40, 180 - i, 255]));
    largeRecipe.images["load.image"].values.enabled = true;
    largeRecipe.images["load.image"].values.items = images.map(bytes => ({ kind: "upload", name: "same.png", file: new File([bytes], "same.png") }));
    const large = encodeHistoryRecipe(largeRecipe, largeId);
    assertEquals((await call("POST", "/history", { runId: largeId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: large.recipe, resources: large.resources })).status, 200);
    const beforeArchive = { jobs: jobs.length, uploads: uploads.length };
    assertEquals((await call("POST", `/history/${largeId}/prepare`)).status, 409, "missing browser bytes cannot pass the archive barrier");
    for (const [resourceId, file] of large.files) {
      const r = await engine.router.handle(new Request(`http://localhost/api/features/variations/history/${largeId}/resources/${resourceId}`, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file,
      }));
      assertEquals(r.status, 200);
    }
    const largePrepared = await call("POST", `/history/${largeId}/prepare`);
    assertEquals(largePrepared.status, 200, stringifyExactJson(largePrepared));
    assertEquals({ jobs: jobs.length, uploads: uploads.length }, beforeArchive);
    assertEquals(largePrepared.data.admittedTotal, 80);
    const largeRun = await run(largeId, largePrepared.data, nextTarget.origin);
    assertEquals(largeRun.data.effectCounts.confirmed, 80, stringifyExactJson(largeRun));
    for (let i = 0; i < 80; i++) assertEquals(inputs.get(parseExactJson(jobs[beforeArchive.jobs + i]).prompt.load.inputs.image), images[i]);
    const largeSummary = (await call("GET", "/history")).data.items.find(item => item.id === largeId).summary;
    assertEquals(largeSummary.parameters.find(p => p.id === "load.image").count, 80);
    assertEquals(largeSummary.parameters.find(p => p.id === "load.image").images.length, 4, "list summaries must not carry 80 image payloads");
    // A File matching an already verified original graph binding keeps that
    // exact named value, rather than changing the admitted choice at execution.
    inputs.set("original.png", original);
    const namedId = crypto.randomUUID(), namedRecipe = snapshotDraft(opened.data.recipe);
    namedRecipe.images["load.image"].values = { enabled: true, items: [
      { kind: "reference", value: "original.png" }, { kind: "upload", name: "alias.png", file: new File([original], "alias.png") },
    ] };
    const named = encodeHistoryRecipe(namedRecipe, namedId);
    assertEquals((await call("POST", "/history", { runId: namedId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: named.recipe, resources: named.resources })).status, 200);
    for (const [resourceId, file] of named.files) {
      const response = await engine.router.handle(new Request(`http://localhost/api/features/variations/history/${namedId}/resources/${resourceId}`, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file,
      }));
      assertEquals(response.status, 200); await response.text();
    }
    const namedPrepared = await call("POST", `/history/${namedId}/prepare`), beforeNamedUploads = uploads.length;
    assertEquals(namedPrepared.data.admittedTotal, 1, stringifyExactJson(namedPrepared));
    const namedResult = await run(namedId, namedPrepared.data, nextTarget.origin);
    assertEquals(namedResult.data.effectCounts.confirmed, 1, stringifyExactJson(namedResult));
    assertEquals(uploads.length, beforeNamedUploads);
    assertEquals(parseExactJson(jobs.at(-1)).prompt.load.inputs.image, "original.png");
    // Concurrent targets and a delayed duplicate own independent dispatch pins.
    inputs.set("original.png", original);
    outputs.set("second_00001_.png", outputs.get("source_00001_.png") ?? testPng(20, 20, [10, 30, 70, 255], graph));
    await engine.ctx.ingest.ensure("fake", "second_00001_.png");
    const secondProbe = (await call("GET", "/probe/fake%3Asecond_00001_.png")).data;
    const bulkId = crypto.randomUUID(), bulk = encodeHistoryRecipe(raw.capture(), bulkId);
    const bulkTargets = [nextTarget, { id: "fake:second_00001_.png", host: "fake", filename: "second_00001_.png", origin: secondProbe.context.origin, context: secondProbe.context }];
    assertEquals((await call("POST", "/history", { runId: bulkId, format: 1, cohortMode: "bulk", targets: bulkTargets, recipe: bulk.recipe, resources: bulk.resources })).status, 200);
    const bulkPrepared = await call("POST", `/history/${bulkId}/prepare`);
    assertEquals(bulkPrepared.status, 200, stringifyExactJson(bulkPrepared));
    const backing = engine.ctx.comfy("fake"), objectInfo = backing.objectInfo;
    const delayed = deferred(), inspection = deferred(); let delayNext = true;
    backing.objectInfo = async options => {
      if (delayNext) { delayNext = false; inspection.resolve(); await delayed.promise; }
      return objectInfo(options);
    };
    const gates = [0, 1].map(() => ({ entered: deferred(), release: deferred() })); promptGates.push(...gates);
    const firstTarget = run(bulkId, bulkPrepared.data, nextTarget.origin);
    try {
      await inspection.promise;
      assertEquals((await run(bulkId, bulkPrepared.data, nextTarget.origin)).status, 409, "duplicate cannot displace the claimed target");
      const secondTarget = run(bulkId, bulkPrepared.data, nextTarget.origin, 1);
      delayed.resolve();
      await gates[0].entered.promise; await gates[1].entered.promise;
      gates[0].release.resolve(); assertEquals((await firstTarget).data.effectCounts.confirmed, 1);
      gates[1].release.resolve(); assertEquals((await secondTarget).data.effectCounts.confirmed, 1);
    } finally { delayed.resolve(); for (const gate of gates) gate.release.resolve(); backing.objectInfo = objectInfo; }
    assertEquals((await call("DELETE", `/history/${bulkId}`)).status, 200);
    assertEquals(engine.ctx.store.variationResources(bulkId), [], "no completed target or losing duplicate can strand archive references");
    // The planned proof describes the captured recipe, including the relative
    // axis excluded for just one target. The execution body must omit that axis.
    const relativeTargets = [];
    let relativeRecipe;
    for (const hasSeed of [false, true]) {
      const filename = `relative-${hasSeed}_00001_.png`, id = `fake:${filename}`;
      const siblingGraph = { text: { class_type: "Text", inputs: { value: { __value__: "original" } } },
        ...(hasSeed ? { n: { class_type: "Test", inputs: { seed: 42 } } } : {}),
        save: { class_type: "SaveImage", inputs: { images: ["text", 0], filename_prefix: "source" } } };
      outputs.set(filename, testPng(10, 10, undefined, siblingGraph));
      await engine.ctx.ingest.ensure("fake", filename);
      const catalogue = (await call("GET", `/probe/${encodeURIComponent(id)}`)).data;
      relativeTargets.push({ id, host: "fake", filename, origin: catalogue.context.origin, context: catalogue.context });
      if (!hasSeed) continue;
      relativeRecipe = makeVariationRecipe();
      const seed = catalogue.parameters.find(p => p.id === "n.seed"), numeric = numericDefaults(seed, true);
      relativeRecipe.seed("numeric", seed.id, { ...seed, ...numeric.metadata }, { ...numeric.defaults, enabled: true, mode: "range", min: "1", max: "1", rawIncrement: "1" });
      relativeRecipe.seed("texts", "text.value", catalogue.parameters.find(p => p.id === "text.value"), { enabled: true, text: "changed", tpl: {} });
      relativeRecipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    }
    const relativeId = crypto.randomUUID(), relative = encodeHistoryRecipe(relativeRecipe.capture(), relativeId);
    assertEquals((await call("POST", "/history", { runId: relativeId, format: 1, cohortMode: "bulk", targets: relativeTargets, recipe: relative.recipe, resources: relative.resources })).status, 200);
    const relativePrepared = await call("POST", `/history/${relativeId}/prepare`);
    assertEquals(relativePrepared.status, 200, stringifyExactJson(relativePrepared));
    assertEquals(relativePrepared.data.admittedTotal, 2, stringifyExactJson(relativePrepared));
    const relativeStart = jobs.length;
    const relativeResults = await Promise.all(relativeTargets.map((t, index) => run(relativeId, relativePrepared.data, t.origin, index)));
    for (const [index, result] of relativeResults.entries()) {
      assertEquals(result.data.state, "confirmed", stringifyExactJson(result));
      const proof = async (extra = {}) => call("GET", `/history/${relativeId}/targets/${index}/proof?${new URLSearchParams({
        manifestDigest: relativePrepared.data.manifestDigest, handle: result.data.proofHandle, ...extra })}`);
      const disposition = index === 0 ? "absent-relative-numeric" : "apply";
      assertEquals((await proof()).data.operations.map(op => [op.id, op.disposition]), [
        ["rangeSelections:n.seed", disposition], ["ranges:n.seed", disposition], ["imageSelections:text.value", "apply"],
        ["imageParams:text.value", "apply"], ["naming:prefix", "apply"], ["naming:suffix", "apply"],
      ]);
      const applied = { ranges: index === 0 ? [] : ["n.seed"], imageParams: ["text.value"] };
      assertEquals((await proof({ job: "0" })).data, { index: 0, promptId: `job-${relativeStart + index + 1}`, applied, selections: applied, naming: ["prefix", "suffix"] });
    }
    assertEquals(jobs.slice(relativeStart).map(body => {
      const { prompt } = parseExactJson(body);
      return [prompt.text.inputs.value, prompt.n?.inputs.seed];
    }), [["changed", undefined], ["changed", 43]]);
    assertEquals((await call("DELETE", `/history/${relativeId}`)).status, 200);
    // Four parked indices hold no capacity ahead of index 0. A second run's
    // held reply consumes one of the three slots; finish drains only admitted
    // work and refuses both pool waiters and late requests.
    const start = async targets => {
      const id = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw.capture(), id);
      assertEquals((await call("POST", "/history", { runId: id, format: 1, cohortMode: "bulk", targets, recipe: encoded.recipe, resources: encoded.resources })).status, 200);
      const prepared = await call("POST", `/history/${id}/prepare`);
      assertEquals(prepared.data.admittedTotal, targets.length, stringifyExactJson(prepared));
      return { id, prepared: prepared.data };
    };
    const a = await start([bulkTargets[0], bulkTargets[1], bulkTargets[0], bulkTargets[1], bulkTargets[0]]), b = await start([bulkTargets[0]]);
    const networkGates = [false, true, false].map(uncertain => ({ uncertain, entered: deferred(), release: deferred() }));
    const beforeConcurrent = jobs.length;
    promptGates.push(...networkGates);
    const send = (which, index) => run(which.id, which.prepared, nextTarget.origin, index);
    const parked = [4, 3, 2, 1].map(index => send(a, index)), other = send(b, 0);
    let first, finishing;
    try {
      await networkGates[0].entered.promise;
      assertEquals(jobs.length - beforeConcurrent, 1);
      assertEquals((await call("GET", `/history/${a.id}/progress`)).data.sent, 0);
      first = send(a, 0);
      await networkGates[1].entered.promise;
      await networkGates[2].entered.promise;
      const bodies = jobs.slice(beforeConcurrent).map(body => parseExactJson(body).extra_data.extra_pnginfo.kz.source);
      assertEquals(bodies, [bulkTargets[0].id, bulkTargets[0].id, bulkTargets[1].id], "target 1 sent while the replies for B and A0 were held");
      finishing = call("POST", `/history/${a.id}/finish`, { error: "Cancelled" });
      for (const waiting of parked.slice(0, 3)) assertEquals((await waiting).status, 409, "global pool waiters cannot start on finish");
      assertEquals((await send(a, 4)).status, 409);
    } finally { for (const gate of networkGates) gate.release.resolve(); }
    assertEquals((await other).data.state, "confirmed");
    assertEquals((await first).data.state, "uncertain");
    assertEquals((await parked[3]).data.state, "confirmed", "failure does not reject an admitted sibling");
    assertEquals((await finishing).data.effects, { sent: 2, confirmed: 1, partial: 0, unknown: 1, unsent: 3 });
    assertEquals((await send(a, 2)).status, 409);
    assertEquals(jobs.length - beforeConcurrent, 3);
    // Shrinking a bulk editor to one target retains its relative recipe basis.
    const oneId = crypto.randomUUID(), one = encodeHistoryRecipe(raw.capture(), oneId);
    assertEquals((await call("POST", "/history", { runId: oneId, format: 1, cohortMode: "bulk", targets: [nextTarget], recipe: one.recipe, resources: one.resources })).status, 200);
    const onePrepared = await call("POST", `/history/${oneId}/prepare`);
    assertEquals(onePrepared.status, 200, stringifyExactJson(onePrepared));
    assertEquals((await call("GET", `/history/${oneId}`)).data.cohortMode, "bulk");
    const oneRun = await run(oneId, onePrepared.data, nextTarget.origin);
    assertEquals(oneRun.data.effectCounts.confirmed, 1, stringifyExactJson(oneRun));
    assertEquals((await call("POST", `/history/${oneId}/open`)).data.cohortMode, "bulk");
    await call("DELETE", `/history/${oneId}`);
    for (const reject of [false, true]) {
      inputs.set("original.png", original);
      const uploadId = crypto.randomUUID(), encodedUpload = encodeHistoryRecipe(raw.capture(), uploadId);
      assertEquals((await call("POST", "/history", { runId: uploadId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: encodedUpload.recipe, resources: encodedUpload.resources })).status, 200);
      const preparedUpload = await call("POST", `/history/${uploadId}/prepare`);
      assertEquals(preparedUpload.status, 200);
      inputs.delete("original.png");
      const gate = { entered: deferred(), release: deferred(), reject }; uploadGates.push(gate);
      const upload = run(uploadId, preparedUpload.data, nextTarget.origin);
      let removal;
      try {
        await gate.entered.promise;
        removal = call("DELETE", `/history/${uploadId}`);
        assertEquals((await call("GET", `/history/${uploadId}`)).status, 410);
        assert(engine.ctx.store.variationResources(uploadId).length, "active write protects its bytes");
      } finally { gate.release.resolve(); }
      const result = await upload;
      assertEquals(result.data.state, reject ? "rejected" : "confirmed", stringifyExactJson(result));
      assertEquals((await removal).status, 200);
      assertEquals(engine.ctx.store.variationResources(uploadId), [], "settled uploads retry tombstone collection");
    }
    // Source fencing may reject the caller, but cannot rewrite a known receipt.
    inputs.set("original.png", original);
    const fencedId = crypto.randomUUID(), fenced = encodeHistoryRecipe(raw.capture(), fencedId);
    await call("POST", "/history", { runId: fencedId, format: 1, cohortMode: "single", targets: [nextTarget], recipe: fenced.recipe, resources: fenced.resources });
    const fencedPrepared = await call("POST", `/history/${fencedId}/prepare`);
    assertEquals(fencedPrepared.status, 200);
    inputs.delete("original.png");
    const fencedGate = { entered: deferred(), release: deferred() }; uploadGates.push(fencedGate);
    const fencedUpload = run(fencedId, fencedPrepared.data, nextTarget.origin);
    await fencedGate.entered.promise;
    const address = engine.ctx.hosts.fake;
    engine.ctx.hosts.fake = "127.0.0.1:1"; fencedGate.release.resolve();
    try {
      const fencedResult = await fencedUpload;
      assertEquals(fencedResult.data.state, "rejected");
      assertEquals(fencedResult.data.problem.code, "upload-retired");
      assertEquals(fencedResult.data.problem.stage, "after");
      assertEquals(fencedResult.data.problem.uploaded.origin, nextTarget.origin);
      const effect = engine.ctx.store.variationEffects(fencedId).find(e => e.kind === "upload");
      assertEquals(effect.state, "confirmed", "a source fence cannot undo an actual old-origin receipt");
      assertEquals(parseExactJson(effect.result_json).origin, nextTarget.origin);
    } finally { engine.ctx.hosts.fake = address; }
    await call("DELETE", `/history/${fencedId}`);
    const beforeFailure = { jobs: jobs.length, uploads: uploads.length };
    await engine.close();
    const FailingArchive = class extends ContentArchive { retain() { throw new Error("fixture disk full"); } };
    engine = await buildContext({ env, start: false, fakes: { archive: new FailingArchive(`${dir}/archives`) } });
    const opening = await call("POST", `/history/${nextId}/open`), restoredTarget = opening.data.targets[0];
    const failedId = crypto.randomUUID(), failed = encodeHistoryRecipe(opening.data.recipe, failedId);
    const failedTarget = { id: restoredTarget.id, host: restoredTarget.host, filename: restoredTarget.filename, origin: restoredTarget.origin, context: restoredTarget.context, historyRef: restoredTarget.historyRef };
    assertEquals((await call("POST", "/history", { runId: failedId, format: 1, cohortMode: "single", targets: [failedTarget], recipe: failed.recipe, resources: failed.resources })).status, 200);
    const failure = await call("POST", `/history/${failedId}/prepare`);
    assertEquals(failure.status, 500);
    assert(failure.data.error.includes("disk full"));
    assertEquals({ jobs: jobs.length, uploads: uploads.length }, beforeFailure);
    assertEquals((await call("GET", `/history/${failedId}`)).data.recipe.numeric["n.seed"].values.value, "18446744073709551614");
  } finally { await engine.close(); await fake.shutdown(); }
});
