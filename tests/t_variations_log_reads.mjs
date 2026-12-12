import { assert, assertEquals } from "jsr:@std/assert";
import { Database } from "@db/sqlite";
import { buildContext } from "../src/context.mjs";
import { ContentArchive } from "../src/content-archive.mjs";
import { sourceOrigin } from "../src/source-origin.mjs";
import { sha256 } from "../src/cache.mjs";
import { testPng } from "./helpers/png.mjs";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { makeVariationEditor, validateHistoryOpening } from "../client-solid/features/variations/editor.js";
import { parseExactJson } from "../src/parameters.mjs";

Deno.test("archived graph recall restores captured locations without schema authority", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-log-offline-" });
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, req =>
    new URL(req.url).pathname === "/api/object_info" ? Response.json({ Loader: { input: {} } }) : new Response(null, { status: 404 }));
  let engine;
  try {
    const address = `127.0.0.1:${fake.addr.port}`;
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_HOSTS: `fake=${address}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
    const { store, sourceActivity } = engine.ctx;
    const archive = new ContentArchive(`${dir}/archives`), current = sourceOrigin("fake", sourceActivity.source("fake"));
    store.variationLegacySnapshot = () => { throw new Error("Log recall read a legacy snapshot"); };
    const graph = { "459:451": { class_type: "Loader", inputs: { unet_name: "original.safetensors" } } };
    const graphHash = await sha256(new TextEncoder().encode(JSON.stringify(graph))), parameter = "459:451.unet_name";
    const request = (path, method) => engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, { method }));
    const cases = [["offline", { ...current, address: "127.0.0.1:1" }], ["missing input declaration", current]];
    for (const [label, origin] of cases) {
      const id = crypto.randomUUID(), name = "source.png", targetId = `fake:${name}`;
      const draft = makeVariationRecipe();
      draft.seed("enums", parameter, {}, { enabled: false, picks: ["original.safetensors"] });
      draft.write("enums", parameter, "enabled", true);
      draft.write("enums", parameter, "picks", ["saved.safetensors"]);
      const { recipe } = encodeHistoryRecipe(draft.capture(), id);
      store.variationLogBegin({ id, format: 1, cohortMode: "single", recipeJson: JSON.stringify({ recipe, cohortMode: "single" }), summaryJson: "{}",
        targets: [{ targetId, name, source: "fake", originJson: JSON.stringify(origin) }],
        resources: [{ id: "target-0", descriptorJson: JSON.stringify({ id: "target-0", kind: "target", name, host: "fake", root: "output" }) }] });
      const { hash } = await archive.retain(testPng(10, 10, [20, 50, 80, 255], graph), ref => store.variationAttach(id, "target-0", ref));
      store.variationLogStageTarget(id, 0, { contentHash: hash, resourceId: "target-0", graphHash, admittedCount: 1 });
      store.variationLogSeal(id, "{}");
      const response = await request(`/history/${id}/open`, "POST"), opened = parseExactJson(await response.text());
      assertEquals(response.status, 200, label);
      validateHistoryOpening(opened);
      const editor = makeVariationEditor({ targets: opened.targets, currentOrigin: () => current, services: {} });
      try {
        editor.restoreHistory(opened);
        assertEquals(editor.rows("enums")[parameter].picks, ["saved.safetensors"], label);
        assertEquals(editor.rows("enums")[parameter].currentValue, "original.safetensors", label);
        assertEquals(editor.targetProblem(targetId)?.code, "saved-unavailable", label);
        assertEquals(editor.canRun(), false, label);
        const path = `/history/${id}/catalogue?${new URLSearchParams({ lease: opened.leaseId, target: 0, destination: JSON.stringify(current) })}`;
        assertEquals((await request(path)).status, 409, label);
      } finally { editor.dispose(); }
    }
  } finally {
    await engine?.close();
    await fake.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("saved catalogue reads only the leased target and its archived graph", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-log-read-" });
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, req =>
    new URL(req.url).pathname === "/api/object_info" ? Response.json({ SaveImage: { output_node: true, input: {} } }) : new Response(null, { status: 404 }));
  let engine;
  try {
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
    const { store, sourceActivity } = engine.ctx;
    const archive = new ContentArchive(`${dir}/archives`);
    const origin = sourceOrigin("fake", sourceActivity.source("fake")), id = crypto.randomUUID(), lease = crypto.randomUUID();
    const targets = ["sibling.png", "wanted.png"].map(name => ({ targetId: `fake:${name}`, name, source: "fake", originJson: JSON.stringify(origin) }));
    const resources = targets.map(({ name }, index) => ({ id: `target-${index}`, descriptorJson: JSON.stringify({ id: `target-${index}`, kind: "target", name, host: "fake", root: "output" }) }));
    store.variationLogBegin({ id, format: 1, cohortMode: "bulk", recipeJson: '{"format":1,"cohortMode":"bulk","recipe":{},"resources":[]}', summaryJson: '{}', targets, resources });
    for (const [index, { name }] of targets.entries()) {
      const graph = { save: { class_type: "SaveImage", inputs: { filename_prefix: name.slice(0, -4) } } };
      const graphHash = await sha256(new TextEncoder().encode(JSON.stringify(graph)));
      const { hash } = await archive.retain(testPng(10, 10, [20, 50, 80, 255], graph), ref => store.variationAttach(id, resources[index].id, ref));
      store.variationLogStageTarget(id, index, { contentHash: hash, resourceId: resources[index].id, graphHash, admittedCount: 1 });
    }
    store.variationLogSeal(id, "{}");
    store.variationLeaseAcquire(id, "editor", lease);
    const reads = [];
    for (const method of ["variationGet", "variationLegacySnapshot", "variationLogTargetRefs", "variationLogTarget", "variationResources", "variationResource", "variationEffects"]) {
      if (!store[method]) continue;
      const read = store[method].bind(store);
      store[method] = (...args) => { reads.push([method, ...args.slice(0, 2)]); return read(...args); };
    }
    const path = `/history/${id}/catalogue?${new URLSearchParams({ lease, target: 1, destination: JSON.stringify(origin) })}`;
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`));
    const body = await response.json();
    assertEquals(reads, [["variationLogTarget", id, 1], ["variationResource", id, "target-1"]]);
    assertEquals(response.status, 200, JSON.stringify(body));
    assertEquals(body.outputNaming.sourceStem, "wanted");
  } finally {
    await engine?.close();
    await fake.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("capture writes compact target admissions and excludes an unarchivable sibling", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-log-capture-" });
  const graph = { text: { class_type: "Text", inputs: { value: "original" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "good", images: ["text", 0] } } };
  const png = testPng(10, 10, undefined, graph);
  let effects = 0;
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({ Text: {}, SaveImage: { output_node: true, input: {} } });
    if (url.pathname === "/api/view" && url.searchParams.get("filename") === "good_00001_.png") {
      return new Response(req.method === "HEAD" ? null : png, { headers: { ETag: '"fixture"', "Content-Length": String(png.length) } });
    }
    if (url.pathname === "/api/prompt" || url.pathname.startsWith("/api/upload/")) effects++;
    return new Response(null, { status: 404 });
  });
  let engine;
  try {
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
    const { store, sourceActivity } = engine.ctx;
    const runId = crypto.randomUUID(), origin = sourceOrigin("fake", sourceActivity.source("fake"));
    const recipe = makeVariationRecipe();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    const targets = ["good_00001_.png", "missing.png"].map(filename => ({ id: `fake:${filename}`, host: "fake", filename, origin }));
    const call = async (method, path, body) => {
      const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
        method, ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      }));
      return { status: response.status, body: response.headers.get("Content-Type")?.includes("application/json") ? await response.json() : await response.text() };
    };
    await engine.ctx.ingest.ensure("fake", "good_00001_.png");
    const probe = await call("GET", "/probe/fake%3Agood_00001_.png");
    assertEquals(probe.status, 200, JSON.stringify(probe.body));
    recipe.seed("texts", "text.value", probe.body.parameters.find(p => p.id === "text.value"), { enabled: true, text: "changed", tpl: {} });
    const { recipe: raw, resources } = encodeHistoryRecipe(recipe.capture(), runId);
    const beginBody = { runId, format: 1, cohortMode: "bulk", destination: origin, targets, recipe: raw, resources };
    assertEquals(await call("POST", "/history", beginBody), { status: 200, body: { id: runId, captureState: "preparing" } });
    assertEquals(store.variationLogGet(runId)?.target_count, 2);
    assertEquals(store.variationLegacySnapshot(runId), undefined);
    const reads = [];
    for (const method of ["variationGet", "variationLegacySnapshot", "variationLogTargetRefs", "variationResources", "variationEffects"]) {
      const read = store[method].bind(store);
      store[method] = (...args) => { reads.push(method); return read(...args); };
    }
    const prepared = await call("POST", `/history/${runId}/prepare`);
    assertEquals(prepared, { status: 200, body: { id: runId, manifestDigest: store.variationLogGet(runId).manifest_digest,
      targetCount: 2, admittedTotal: 1, captureState: "complete" } });
    assertEquals(await call("POST", `/history/${runId}/prepare`), prepared);
    assertEquals(await call("GET", `/history/${runId}/progress`), { status: 200, body: { sent: 0, total: 1 } });
    const rejected = store.variationLogTarget(runId, 1, prepared.body.manifestDigest);
    assertEquals(rejected.admitted_count, 0);
    assertEquals(JSON.parse(rejected.evidence_json).problem.code, "history-read");
    const lookups = [];
    for (const method of ["variationLogTarget", "variationResource", "variationLogPrepareEffect", "variationLogClaimExecution"]) {
      const original = store[method].bind(store);
      store[method] = (...args) => { lookups.push([method, ...args.slice(0, 2)]); return original(...args); };
    }
    const handle = { manifestDigest: prepared.body.manifestDigest, destination: origin };
    const run = (index, request = handle) => call("POST", `/history/${runId}/targets/${index}/run`, request);
    const refused = await run(1);
    assertEquals(refused.status, 409, JSON.stringify(refused.body));
    assertEquals(lookups.splice(0), [["variationLogTarget", runId, 1]]);
    const wrongManifest = await run(0, { ...handle, manifestDigest: "a".repeat(64) });
    assertEquals(wrongManifest.status, 409, JSON.stringify(wrongManifest.body));
    assertEquals(lookups.splice(0), [["variationLogTarget", runId, 0]]);
    // Tamper with the selected row without its digest. The real Store must
    // reject it before any archived member lookup (let alone an external call).
    const db = new Database(`${dir}/metadata.db`);
    try {
      const filename = targets[0].filename;
      db.prepare("UPDATE variation_target SET filename = ? WHERE run_id = ? AND target_index = 0").run("foreign.png", runId);
      const tampered = await run(0);
      assertEquals(tampered.status, 409, JSON.stringify(tampered.body));
      assertEquals(lookups.splice(0), [["variationLogTarget", runId, 0]]);
      db.prepare("UPDATE variation_target SET filename = ? WHERE run_id = ? AND target_index = 0").run(filename, runId);
    } finally { db.close(); }
    const finished = await call("POST", `/history/${runId}/finish`, {});
    assertEquals(finished.status, 200, JSON.stringify(finished.body));
    assertEquals(finished.body.outcome, "rejected");
    assertEquals(finished.body.effects, { sent: 0, confirmed: 0, partial: 0, unknown: 0, unsent: 1 });
    assertEquals(finished.body.leftovers.map(({ index, problem }) => [index, problem.code]), [[1, "history-read"]]);
    assertEquals(reads, []);
    assertEquals(effects, 0);
  } finally {
    await engine?.close();
    await fake.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("target execution journals exact intent and restart cannot resend or resume the saved stream", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-log-run-" });
  const names = ["first", "interrupted", "unsent"].map(stem => `${stem}_00001_.png`);
  const graph = filename => ({ text: { class_type: "Text", inputs: { value: "original" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: filename.split("_")[0], images: ["text", 0] } } });
  const sent = [], upstreamClaims = [];
  let engine, runId;
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({ Text: {}, SaveImage: { output_node: true, input: {} } });
    if (url.pathname === "/api/view" && names.includes(url.searchParams.get("filename"))) {
      const png = testPng(10, 10, undefined, graph(url.searchParams.get("filename")));
      return new Response(req.method === "HEAD" ? null : png, { headers: { ETag: '"fixture"', "Content-Length": String(png.length) } });
    }
    if (url.pathname === "/api/prompt" && req.method === "POST") {
      upstreamClaims.push(engine.ctx.store.variationLogEffect(runId, 0, "job-0"));
      sent.push(await req.json());
      return Response.json({ prompt_id: "queued-first", node_errors: {} });
    }
    return new Response(null, { status: 404 });
  });
  const env = { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
    KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` };
  const call = async (method, route, body) => {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${route}`, {
      method, ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
    }));
    return { status: response.status, body: response.headers.get("Content-Type")?.includes("application/json") ? await response.json() : await response.text() };
  };
  try {
    engine = await buildContext({ start: false, env });
    const { store, sourceActivity } = engine.ctx;
    runId = crypto.randomUUID();
    const destination = sourceOrigin("fake", sourceActivity.source("fake"));
    await engine.ctx.ingest.ensure("fake", names[0]);
    const probe = await call("GET", `/probe/${encodeURIComponent(`fake:${names[0]}`)}`);
    assertEquals(probe.status, 200, JSON.stringify(probe.body));
    const recipe = makeVariationRecipe();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("texts", "text.value", probe.body.parameters.find(p => p.id === "text.value"), { enabled: true, text: "changed", tpl: {} });
    const { recipe: raw, resources } = encodeHistoryRecipe(recipe.capture(), runId);
    const targets = names.map(filename => ({ id: `fake:${filename}`, host: "fake", filename, origin: destination }));
    const base = `/history/${runId}`;
    assertEquals((await call("POST", "/history", { runId, format: 1, cohortMode: "bulk", destination, targets, recipe: raw, resources })).status, 200);
    const capture = await call("POST", `${base}/prepare`);
    assertEquals(capture.body.admittedTotal, 3, JSON.stringify(capture.body));
    const { manifestDigest } = capture.body, handle = { manifestDigest, destination };
    const run = index => call("POST", `${base}/targets/${index}/run`, handle);
    const reads = [];
    for (const method of ["variationGet", "variationLegacyRead", "variationLegacySnapshot", "variationLogTargetRefs", "variationResources", "variationEffects",
      "variationLogTarget", "variationLogRecipe", "variationResource", "variationLogEffect"]) {
      const original = store[method].bind(store);
      store[method] = (...args) => { reads.push([method, ...args]); return original(...args); };
    }
    const first = await run(0);
    assertEquals(first.status, 200, JSON.stringify(first.body));
    assertEquals(first.body.state, "confirmed");
    assertEquals(first.body.effectCounts, { sent: 1, confirmed: 1, partial: 0, unknown: 0, unsent: 0 });
    assertEquals(sent.map(job => job.prompt.text.inputs.value), ["changed"]);
    assert(["started", "sent"].includes(upstreamClaims[0]?.state), JSON.stringify(upstreamClaims));
    assert(!Object.hasOwn(JSON.parse(upstreamClaims[0].request_json), "prompt"));
    assert(!Object.hasOwn(first.body, "acknowledgement"));
    assert(reads.some(([method]) => method === "variationLogTarget"));
    for (const [method, id, key] of reads) {
      assertEquals(id, runId);
      assert((method === "variationLogTarget" || method === "variationLogEffect") && key === 0 ||
        method === "variationLogRecipe" || method === "variationResource" && key === "target-0", JSON.stringify([method, id, key]));
    }

    // The durable boundary left by an abruptly lost reply. No promise or
    // memory from the first owner is shared with the reopened engine.
    store.variationLogPrepareEffect(runId, 1, "target", "target", "{}", "b".repeat(64), manifestDigest);
    const execution = store.variationLogClaimExecution(runId, 1, "target", manifestDigest);
    assert(execution);
    store.variationLogPrepareEffect(runId, 1, "job-0", "permutation", "{}", "c".repeat(64), execution);
    assert(store.variationLogClaimEffect(runId, 1, "job-0", execution));
    store.variationLogEffectSent(runId, 1, "job-0");
    await engine.close();
    engine = await buildContext({ start: false, env });
    assertEquals(engine.ctx.store.variationLogEffect(runId, 1, "job-0").state, "uncertain");
    assertEquals(engine.ctx.store.variationLease(runId, execution), undefined);
    for (const index of [0, 1, 2]) {
      const reply = await run(index);
      assertEquals(reply.status, 409, JSON.stringify(reply.body));
    }
    assertEquals((await call("POST", `${base}/prepare`)).body, capture.body);
    assertEquals((await run(2)).status, 409);
    const finished = await call("POST", `${base}/finish`, {});
    assertEquals(finished.body.effects, { sent: 2, confirmed: 1, partial: 0, unknown: 1, unsent: 1 });
    assertEquals(sent.length, 1);
  } finally {
    await engine?.close();
    await fake.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});
