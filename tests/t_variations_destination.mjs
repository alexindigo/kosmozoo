import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { testPng } from "./helpers/png.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { numericDefaults, editorDomain } from "../client-solid/features/variations/graph.mjs";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { parameterCurrent, parseExactJson, stringifyExactJson } from "../src/parameters.mjs";
import { closestChoices, defaultChoiceSuggestion, destinationConflicts, destinationUnchecked, inspectDestinationGraph } from "../src/features/variations/destination.mjs";
import { sourceOrigin } from "../src/source-origin.mjs";
import { graphCompatibility } from "../src/features/variations/graph-compatibility.mjs";
import { objectInfoView } from "../src/backings/comfy.mjs";
import { projectInspection } from "../src/features/variations/inspection.mjs";
import { planCohort } from "../src/features/variations/cohort-plan.mjs";
import { selectedImageChanges, validateImageAssignments } from "../src/features/variations/target-execution.mjs";
import { sourceImage } from "../src/features/variations/recipe-model.mjs";

Deno.test("destination: image journal bindings reject missing assignments with parameter context", () => {
  const binding = { resourceId: "first", hash: "a".repeat(64) };
  const bindings = new Map([["load.image", new Map([["original.png [input]", binding]])]]);
  const integrity = facts => Object.assign(new Error(facts.detail), { code: "history-integrity", ...facts });
  assertEquals(selectedImageChanges(bindings, { "load.image": "original.png [input]" }, integrity), { "load.image": binding });
  assertEquals(selectedImageChanges(bindings, { "n.seed": 6 }, integrity), {});
  const error = assertThrows(() => selectedImageChanges(bindings, { "load.image": "missing.png" }, integrity),
    Error, "Selected image assignment has no resource binding");
  assertEquals([error.code, error.parameter], ["history-integrity", { id: "load.image" }]);
  validateImageAssignments(bindings, { "load.image": { enabled: true, values: ["original.png [input]"] } }, integrity);
  const preparation = assertThrows(() => validateImageAssignments(bindings,
    { "load.image": { enabled: true, values: ["original.png [input]", "missing.png"] } }, integrity), Error,
    "Selected image assignment has no resource binding");
  assertEquals([preparation.code, preparation.parameter], ["history-integrity", { id: "load.image" }]);
});

Deno.test("destination: closest choices rank similar model names and omit weak matches", () => {
  assertEquals(closestChoices("models/flux1-dev.safetensors", ["flux1-dev-fp8.safetensors", "sdxl.safetensors", "flux1-schnell.safetensors"]),
    ["flux1-dev-fp8.safetensors", "flux1-schnell.safetensors"]);
  assertEquals(closestChoices("abc", ["zzzzzzzz"]), []);
  const huge = 10n ** 20n;
  assertEquals(closestChoices(huge, [huge + 1n, "x"]), [huge + 1n], "exact integers never throw");
});

Deno.test("destination: defaults must be members of the closed list", () => {
  assertEquals(defaultChoiceSuggestion({ schema: { default: "cpu" } }, ["default", "cpu"]), ["cpu"]);
  assertEquals(defaultChoiceSuggestion({ schema: { default: { mode: "cpu" } } }, [{ mode: "cpu" }]), [{ mode: "cpu" }]);
  assertEquals(defaultChoiceSuggestion({}, ["default", "cpu"]), ["default"]);
  assertEquals(defaultChoiceSuggestion({ schema: { default: "absent" } }, ["default", "cpu"]), ["default"]);
  assertEquals(defaultChoiceSuggestion({ schema: { default: "absent" } }, ["cpu"]), []);
});

Deno.test("destination: conflicts are only missing classes and values outside a declared closed list", () => {
  const graph = { a: { class_type: "Ckpt", inputs: { ckpt: "x.safetensors", ok: "y.safetensors" } },
    b: { class_type: "Fancy", inputs: { value: 1 } }, c: { class_type: "Free", inputs: { text: "anything" } } };
  const parameters = [
    { id: "a.ckpt", key: "ckpt", nodeIds: ["a"], valueKind: "string", schema: { status: "known", type: "COMBO", options: ["y.safetensors"], default: "y.safetensors" } },
    { id: "a.ok", key: "ok", nodeIds: ["a"], valueKind: "string", schema: { status: "known", type: "COMBO", options: ["y.safetensors"] } },
    { id: "b.value", nodeIds: ["b"], valueKind: "number", currentValue: 1, schema: { status: "unavailable" } },
    { id: "c.text", nodeIds: ["c"], valueKind: "string", currentValue: "anything", schema: { status: "unavailable" } },
  ];
  const conflicts = destinationConflicts(parameters, graphCompatibility(graph, { missing: ["Fancy"],
    declarations: new Map(parameters.slice(0, 2).map(p => [`Ckpt.${p.key}`, p.schema])) }));
  assertEquals(Object.keys(conflicts).sort(), ["a.ckpt", "b.value"]);
  assertEquals(conflicts["a.ckpt"].kind, "value");
  assertEquals(conflicts["a.ckpt"].model, true);
  assertEquals(conflicts["a.ckpt"].suggestions, [], "a model with no similar name does not fall back to its declared default");
  assertEquals(conflicts["a.ckpt"].choices, ["y.safetensors"]);
  assertEquals(conflicts["b.value"], { kind: "node", type: "Fancy" });
  assertEquals(destinationUnchecked(parameters, conflicts), ["c.text"], "unknown declarations are separate from known conflicts");
});

Deno.test("destination: model counterpart evidence outranks similarity without changing non-model choices", () => {
  const current = "qwen_image_2.1_int8_convrot.safetensors";
  const counterpart = "qwen_image_2.1_bf16.safetensors";
  const turbo = "qwen_image_2.1_turbo_int8_convrot.safetensors";
  const otherwise = "qwen_image_2.1_4step_bf16.sft";
  const choices = [turbo, otherwise, counterpart, "unrelated.ckpt"];
  const parameters = [
    ["model", current, choices],
    ["no-equivalent", current, [turbo, otherwise]],
    ["mixed", current, [turbo, counterpart, "automatic"]],
    ["mode", "automatic-old", ["automatic", "manual"]],
    ["weak", "x-e4m3fn-fp8-convrot-int8.safetensors", ["x.pt", "unrelated.ckpt"]],
  ].map(([id, currentValue, options]) => ({ id, key: id, nodeIds: ["a"], valueKind: "string", currentValue, schema: { status: "known", type: "COMBO", options } }));
  assertEquals(closestChoices(current, choices)[0], turbo, "would have picked Turbo by similarity alone");
  const graph = { a: { class_type: "SyntheticLoader", inputs: Object.fromEntries(parameters.map(p => [p.key, p.currentValue])) } };
  const conflicts = destinationConflicts(parameters, graphCompatibility(graph, {
    declarations: new Map(parameters.map(p => [`SyntheticLoader.${p.key}`, p.schema])) }));
  assertEquals(conflicts.model.suggestions, [
    { value: counterpart, counterpart: true }, { value: turbo, counterpart: false }, { value: otherwise, counterpart: false },
  ]);
  assertEquals(conflicts["no-equivalent"].suggestions, [
    { value: turbo, counterpart: false }, { value: otherwise, counterpart: false },
  ]);
  assertEquals(conflicts.mixed.model, undefined);
  assertEquals(conflicts.mixed.suggestions, [turbo, counterpart]);
  assertEquals(conflicts.mode.suggestions, ["automatic"]);
  assertEquals(conflicts.weak.suggestions[0], { value: "x.pt", counterpart: true }, "counterparts bypass the similarity cutoff");
});

function recipeFor(catalogue) {
  const r = makeVariationRecipe();
  r.seed("naming", "root", {}, { prefix: "", suffix: "" });
  for (const p of catalogue.parameters) {
    const domain = editorDomain(p), numeric = domain === "numeric" ? numericDefaults(p, false) : null;
    r.seed(domain, p.id, { ...p, label: p.id, ...numeric?.metadata }, numeric?.defaults ?? (domain === "images" ? { enabled: false, items: [{ kind: "reference", value: parameterCurrent(p) }] }
      : domain === "texts" ? { enabled: false, text: parameterCurrent(p), tpl: {} } : domain === "enums" ? { enabled: false, picks: [parameterCurrent(p)] }
      : { enabled: false, candidates: [stringifyExactJson(parameterCurrent(p))] }));
  }
  return r;
}

Deno.test("destination: cross-source inspection retains missing classes without original source authority", async () => {
  const graph = { custom: { class_type: "Custom", inputs: { value: 1 } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["custom", 0] } } };
  const destination = { source: "destination", address: "destination:8188", kind: "comfy", incarnation: "1" };
  const token = { address: destination.address }, requested = [];
  const app = { backings: {
    accepting: () => true,
    capture: source => { requested.push(source); return token; },
    isCurrent: captured => captured === token,
    source: () => ({ ...destination, sourceVersion: { incarnation: destination.incarnation } }),
    comfy: () => ({ objectInfo: async () => objectInfoView({ SaveImage: { output_node: true } }) }),
  } };
  const result = await inspectDestinationGraph(app, { graph, hash: "a".repeat(64), name: "source_00001_.png", originContext: null, destination });
  assertEquals(result.catalogue.context, null, "offline review does not invent source authority");
  assertEquals(result.catalogue.destination.missing, ["Custom"]);
  assertEquals(result.catalogue.destination.conflicts["custom.value"], { kind: "node", type: "Custom" });
  assertEquals(requested, ["destination"], "destination inspection needs no original source");
});

Deno.test("destination: cohort admission checks required classes after output narrowing", () => {
  const graph = { text: { class_type: "Text", inputs: { value: "old" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["text", 0] } },
    retired: { class_type: "RetiredOutput", inputs: { filename_prefix: "other", images: ["text", 0] } } };
  // Known output topology and current installation evidence are separate facts.
  const schema = { ...objectInfoView({ Text: { input: { required: { value: ["STRING", {}] } } }, SaveImage: { output_node: true } }),
    outputClasses: new Set(["SaveImage", "RetiredOutput"]), missing: ["RetiredOutput"] };
  const origin = { source: "a", address: "a:8188", kind: "comfy", incarnation: "a" };
  const destination = { ...origin, source: "b", address: "b:8188", incarnation: "b" };
  const catalogue = projectInspection({ graph, ...schema, context: { origin } }, "source_00001_.png");
  const target = { host: "a", filename: "source_00001_.png", origin, graph, schema, catalogue };
  const recipe = recipeFor(catalogue).capture();
  const [narrowed] = planCohort({ targets: [target], cohortMode: "single", recipe, destination });
  assertEquals([narrowed.count, narrowed.problem], [1, null], stringifyExactJson(narrowed));
  const [required] = planCohort({ targets: [{ ...target, filename: "other_00001_.png" }], cohortMode: "single", recipe, destination });
  assertEquals([required.count, required.problem.code], [0, "missing-class"], stringifyExactJson(required));
});

Deno.test("destination: same-host closed-list conflicts block HTTP Run while recorded bounds do not", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-recorded-values-" });
  const filename = "source_00001_.png", id = `a:${filename}`;
  const graph = { "459:453": { class_type: "CLIPLoader", inputs: { device: "cuda" } },
    "459:477": { class_type: "CLIPLoader", inputs: { device: "cuda" } },
    n: { class_type: "Sampler", inputs: { cfg: 3, strength: 12, clip1: ["459:453", 0], clip2: ["459:477", 0] } },
    save: { class_type: "SaveImage", inputs: { images: ["n", 0], filename_prefix: "source" } } };
  const bytes = testPng(8, 9, undefined, graph);
  const info = { SaveImage: { output_node: true, input: { required: { filename_prefix: ["STRING", {}] } } },
    Sampler: { input: { required: { cfg: ["FLOAT", { min: 0, max: 10, step: 1 }], strength: ["FLOAT", { max: 10 }] } } },
    CLIPLoader: { input: { optional: { device: [["default", "cpu"], { advanced: true }] } } } };
  const jobs = { a: [], b: [] };
  const servers = Object.keys(jobs).map(source => Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json(info);
    if (source === "a" && url.pathname === "/api/view" && url.searchParams.get("filename") === filename) {
      return new Response(req.method === "HEAD" ? null : bytes, { headers: { ETag: '"recorded"', "Content-Length": String(bytes.length) } });
    }
    if (url.pathname === "/api/prompt") {
      jobs[source].push(await req.json());
      return Response.json({ prompt_id: `${source}-${jobs[source].length}`, node_errors: {} });
    }
    return new Response(null, { status: 404 });
  }));
  let engine;
  try {
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_PLUGINS: `${dir}/no-plugins`, KOZMOZOO_HOSTS: servers.map((server, i) => `${i ? "b" : "a"}=127.0.0.1:${server.addr.port}`).join(",") } });
    const call = async (path, body) => {
      const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body),
      }));
      return { status: response.status, data: parseExactJson(await response.text()) };
    };
    await engine.ctx.ingest.ensure("a", filename);
    const { data: probe } = await call(`/probe/${encodeURIComponent(id)}`);
    const collections = await (await engine.router.handle(new Request("http://localhost/api/collections"))).json();
    const a = probe.context.origin, b = sourceOrigin("b", collections.b);
    const target = { id, host: "a", filename, origin: a, context: probe.context };
    const reviewed = await call(`/probe/${encodeURIComponent(id)}?destination=${encodeURIComponent(JSON.stringify(a))}`);
    const remote = await call(`/probe/${encodeURIComponent(id)}?destination=${encodeURIComponent(JSON.stringify(b))}`);
    assertEquals(reviewed.status, 200);
    assertEquals(remote.status, 200);
    const deviceIds = ["459:453.device", "459:477.device"];
    const { conflicts, recorded } = reviewed.data.destination;
    assertEquals(Object.keys(conflicts).sort(), deviceIds);
    for (const id of deviceIds) {
      const { kind, current, choices } = conflicts[id];
      assertEquals({ kind, current, choices }, { kind: "value", current: "cuda", choices: ["default", "cpu"] });
    }
    assertEquals([recorded.code, recorded.numbers.count], ["destination-recorded", 1]);
    assertEquals(deviceIds.map(id => conflicts[id].suggestions[0]), ["default", "default"]);
    assertEquals(remote.data.destination.conflicts, conflicts, "cross-host non-model choices get the same fallback");
    assertEquals(remote.data.destination.recorded, undefined);
    const raw = recipeFor(reviewed.data);
    for (const [field, value] of Object.entries({ enabled: true, mode: "range", min: "4", max: "5", rawIncrement: "1" })) raw.write("numeric", "n.cfg", field, value);
    const prepare = async destination => {
      const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw.capture(), runId);
      const capture = await call("/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources, destination });
      assertEquals(capture.status, 200, stringifyExactJson(capture));
      const prepared = await call(`/history/${runId}/prepare`, {});
      assertEquals(prepared.status, 200, stringifyExactJson(prepared));
      const detail = await call(`/history/${runId}`);
      assertEquals(detail.status, 200, stringifyExactJson(detail));
      return { runId, ...prepared.data, admission: detail.data.admission[0] };
    };
    const run = (plan, destination) => call(`/history/${plan.runId}/targets/0/run`, { destination, manifestDigest: plan.manifestDigest });
    const blocked = await prepare(a);
    const blockedRun = await run(blocked, a);
    assertEquals([blocked.admittedTotal, blocked.admission.problem.code, blockedRun.status, blockedRun.data.problem.code],
      [0, "value-choice", 409, "history-admission"]);
    assertEquals(jobs.a, []);
    for (const id of deviceIds) {
      raw.write("enums", id, "enabled", true);
      raw.write("enums", id, "picks", ["default"]);
    }
    const local = await prepare(a);
    assertEquals(local.admittedTotal, 2, stringifyExactJson(local));
    const submitted = await run(local, a);
    assertEquals(submitted.data.effectCounts?.confirmed, 2, stringifyExactJson(submitted));
    assertEquals(jobs.a.map(({ prompt }) => [prompt.n.inputs.cfg, prompt.n.inputs.strength,
      prompt["459:453"].inputs.device, prompt["459:477"].inputs.device]),
      [[4, 12, "default", "default"], [5, 12, "default", "default"]]);
    const cross = await prepare(b);
    assertEquals(cross.admittedTotal, 0, stringifyExactJson(cross));
    const crossRun = await run(cross, b);
    assertEquals([cross.admission.problem.code, crossRun.status, crossRun.data.problem.code],
      ["value-bound", 409, "history-admission"]);
    assertEquals(jobs.b, []);
  } finally {
    if (engine) { await engine.ctx.jobs.stop(); await engine.ctx.inventory.stop(); engine.ctx.store.close(); }
    await Promise.all(servers.map(server => server.shutdown()));
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("destination: a saved Run materializes and queues only on the chosen ComfyUI", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-destination-" });
  const graph = { load: { class_type: "LoadImage", inputs: { image: "original.png" } },
    ckpt: { class_type: "Ckpt", inputs: { ckpt_name: "flux1-dev.safetensors" } },
    n: { class_type: "Test", inputs: { seed: 5, images: ["load", 0], model: ["ckpt", 0], custom: { mode: "retained" } } },
    save: { class_type: "SaveImage", inputs: { images: ["n", 0], filename_prefix: "source" } } };
  const hosts = {};
  const serve = (name, { ckpts, classes }) => {
    const state = { jobs: [], uploads: [], inputs: new Map(name === "a" ? [["original.png", testPng(10, 10, [20, 50, 80, 255])]] : []),
      outputs: new Map(name === "a" ? [["source_00001_.png", testPng(20, 20, [10, 30, 70, 255], graph)]] : []) };
    const info = { SaveImage: { output_node: true, input: { required: { filename_prefix: ["STRING", {}], images: ["IMAGE", {}] } }, output: [] },
      ImageScaleToMaxDimension: { input: { required: { image: ["IMAGE"], upscale_method: [["lanczos"]], largest_size: ["INT", { min: 1 }] } }, output: ["IMAGE"] },
      LoadImage: { input: { required: { image: [["original.png"], { image_upload: true }] } }, output: ["IMAGE"] },
      Ckpt: { input: { required: { ckpt_name: [ckpts, {}] } }, output: ["MODEL"] },
      Test: { input: { required: { seed: ["INT", {}], images: ["IMAGE", {}], model: ["MODEL", {}] } }, output: ["IMAGE"] } };
    state.server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
      const url = new URL(req.url);
      if (url.pathname === "/api/object_info") return Response.json(Object.fromEntries(Object.entries(info).filter(([type]) => classes.includes(type) || type === "ImageScaleToMaxDimension")));
      if (url.pathname === "/api/view") {
        const bytes = (url.searchParams.get("type") === "input" ? state.inputs : state.outputs).get(url.searchParams.get("filename"));
        return bytes ? new Response(bytes, { headers: { ETag: '"fixture"' } }) : new Response(null, { status: 404 });
      }
      if (url.pathname === "/api/upload/image") {
        const file = (await req.formData()).get("image"), bytes = new Uint8Array(await file.arrayBuffer());
        const stored = `${name}-${state.uploads.length}-${file.name}`; state.inputs.set(stored, bytes); state.uploads.push(stored);
        if (state.uncertainUpload) return new Response("receipt lost after write", { status: 503 });
        return Response.json({ name: stored, type: "input", subfolder: "" });
      }
      if (url.pathname === "/api/prompt") { state.jobs.push(await req.text()); return Response.json({ prompt_id: `${name}-job-${state.jobs.length}`, node_errors: {} }); }
      return new Response(null, { status: 404 });
    });
    hosts[name] = state;
  };
  serve("a", { ckpts: ["flux1-dev.safetensors"], classes: ["SaveImage", "LoadImage", "Ckpt", "Test"] });
  serve("b", { ckpts: ["flux1-dev-fp8.safetensors", "sdxl.safetensors"], classes: ["SaveImage", "LoadImage", "Ckpt", "Test"] });
  serve("c", { ckpts: ["flux1-dev.safetensors"], classes: ["SaveImage", "LoadImage", "Ckpt"] });
  serve("d", { ckpts: ["flux1-dev.safetensors"], classes: ["SaveImage", "LoadImage", "Ckpt", "Test"] });
  serve("e", { ckpts: ["flux1-dev.safetensors"], classes: ["SaveImage", "LoadImage", "Ckpt"] });
  serve("f", { ckpts: ["flux1-dev.safetensors"], classes: ["SaveImage", "LoadImage", "Ckpt", "Test"] });
  hosts.f.inputs.set("original.png", testPng(10, 10, [200, 50, 80, 255]));
  const env = { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_PLUGINS: `${dir}/no-plugins`,
    KOZMOZOO_HOSTS: Object.keys(hosts).map(name => `${name}=127.0.0.1:${hosts[name].server.addr.port}`).join(",") };
  const engine = await buildContext({ env, start: false });
  const call = async (method, path, body) => {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
      method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: stringifyExactJson(body) }) }));
    return { status: response.status, data: parseExactJson(await response.text()) };
  };
  try {
    await engine.ctx.ingest.ensure("a", "source_00001_.png");
    const probe = (await call("GET", "/probe/a%3Asource_00001_.png")).data;
    const collections = await (await engine.router.handle(new Request("http://localhost/api/collections"))).json();
    const originOf = name => sourceOrigin(name, collections[name]);
    const b = originOf("b"), c = originOf("c");
    const onB = await call("GET", `/probe/a%3Asource_00001_.png?destination=${encodeURIComponent(JSON.stringify(b))}`);
    assertEquals(onB.status, 200, stringifyExactJson(onB));
    assertEquals(onB.data.context, probe.context, "target context stays the image's own");
    assertEquals(onB.data.destination.origin, b);
    assertEquals(Object.keys(onB.data.destination.conflicts), ["ckpt.ckpt_name"]);
    assertEquals(onB.data.destination.unchecked, ["n.custom"]);
    assertEquals(onB.data.destination.conflicts["ckpt.ckpt_name"].suggestions, [{ value: "flux1-dev-fp8.safetensors", counterpart: true }]);
    const onA = (await call("GET", `/probe/a%3Asource_00001_.png?destination=${encodeURIComponent(JSON.stringify(probe.context.origin))}`)).data;
    assertEquals([onA.destination.conflicts, onA.destination.missing], [{}, []], "own source keeps today's behaviour");
    assertEquals(onA.destination.unchecked, []);
    const onC = (await call("GET", `/probe/a%3Asource_00001_.png?destination=${encodeURIComponent(JSON.stringify(c))}`)).data;
    assertEquals(onC.destination.missing, ["Test"]);
    assert(Object.values(onC.destination.conflicts).every(conflict => conflict.kind === "node"));
    assertEquals(onC.parameters.find(p => p.id === "n.seed").schema.status, "known", "missing classes keep original descriptors");

    // Resolve the model to B's closest choice and run there.
    const raw = recipeFor(onB.data);
    raw.write("enums", "ckpt.ckpt_name", "enabled", true); raw.write("enums", "ckpt.ckpt_name", "picks", ["flux1-dev-fp8.safetensors"]);
    const target = { id: "a:source_00001_.png", host: "a", filename: "source_00001_.png", origin: probe.context.origin, context: probe.context };
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw.capture(), runId);
    assertEquals((await call("POST", "/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources, destination: b })).status, 200);
    const prepared = await call("POST", `/history/${runId}/prepare`);
    assertEquals(prepared.status, 200, stringifyExactJson(prepared));
    const run = (id, prepared, destination, index = 0) => call("POST", `/history/${id}/targets/${index}/run`, { destination, manifestDigest: prepared.manifestDigest });
    const proof = async (result, job = null) => {
      const { id, targetIndex, manifestDigest, proofHandle } = result;
      const path = `/history/${id}/targets/${targetIndex}/proof?manifestDigest=${manifestDigest}&handle=${proofHandle}${job === null ? "" : `&job=${job}`}`;
      const page = await call("GET", path);
      assertEquals(page.status, 200, stringifyExactJson(page));
      return page.data;
    };
    assertEquals((await run(runId, prepared.data, probe.context.origin)).status, 409,
      "the image's own source is not this Run's destination");
    assertEquals([hosts.a.jobs.length, hosts.a.uploads.length, hosts.b.jobs.length, hosts.b.uploads.length], [0, 0, 0, 0]);
    const submitted = await run(runId, prepared.data, b);
    assertEquals(submitted.status, 200, stringifyExactJson(submitted));
    assertEquals(submitted.data.effectCounts.confirmed, 1);
    assertEquals((await proof(submitted.data)).acknowledgement.context.origin, b);
    assertEquals([hosts.a.jobs.length, hosts.a.uploads.length, hosts.b.jobs.length, hosts.b.uploads.length], [0, 0, 1, 1]);
    const job = parseExactJson(hosts.b.jobs[0]).prompt;
    assertEquals(job.ckpt.inputs.ckpt_name, "flux1-dev-fp8.safetensors");
    assertEquals(hosts.b.inputs.get(job.load.inputs.image), hosts.a.inputs.get("original.png"));
    assertEquals(parseExactJson(engine.ctx.store.variationLogRecipe(runId)).destination, b);

    // Two targets sharing input bytes upload them to the destination once.
    const twinId = crypto.randomUUID(), twin = encodeHistoryRecipe(raw.capture(), twinId);
    assertEquals((await call("POST", "/history", { runId: twinId, format: 1, cohortMode: "bulk", targets: [target, target], recipe: twin.recipe, resources: twin.resources, destination: b })).status, 200);
    const twinPrepared = await call("POST", `/history/${twinId}/prepare`);
    assertEquals(twinPrepared.status, 200, stringifyExactJson(twinPrepared));
    const uploadsBefore = hosts.b.uploads.length;
    const twins = await Promise.all([1, 0].map(index => run(twinId, twinPrepared.data, b, index)));
    for (const result of twins) assertEquals(result.data.effectCounts.confirmed, 1, stringifyExactJson(result));
    const twinEffects = (await call("GET", `/history/${twinId}`)).data.effects.filter(effect => effect.kind === "upload");
    assertEquals(twinEffects.map(effect => effect.result.reused).sort(), [false, true]);
    assertEquals(hosts.b.uploads.length, uploadsBefore + 1);

    const uncertainId = crypto.randomUUID(), uncertain = encodeHistoryRecipe(raw.capture(), uncertainId);
    assertEquals((await call("POST", "/history", { runId: uncertainId, format: 1, cohortMode: "bulk", targets: [target, target], recipe: uncertain.recipe, resources: uncertain.resources, destination: b })).status, 200);
    const uncertainPrepared = await call("POST", `/history/${uncertainId}/prepare`);
    const beforeUncertain = [hosts.b.uploads.length, hosts.b.jobs.length];
    hosts.b.uncertainUpload = true;
    try {
      const outcomes = await Promise.all([1, 0].map(index => run(uncertainId, uncertainPrepared.data, b, index)));
      assertEquals(outcomes.map(result => result.status), [200, 200]);
      assertEquals(outcomes.map(result => result.data.state).sort(), ["rejected", "uncertain"]);
      assertEquals(outcomes.find(result => result.data.state === "rejected").data.problem.code, "history-effect");
      assertEquals([hosts.b.uploads.length, hosts.b.jobs.length], [beforeUncertain[0] + 1, beforeUncertain[1]], "an unresolved same-byte delivery prevents a second write");
    } finally { hosts.b.uncertainUpload = false; }

    // Destination alone is a parameter: all graph parameters remain off, with
    // an existing graph input still materialized through actual receipts.
    const unchanged = destination => {
      const raw = recipeFor(probe);
      const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw.capture(), runId);
      return { runId, body: { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources, destination } };
    };
    const dOrigin = originOf("d"), onD = unchanged(dOrigin);
    assertEquals((await call("POST", "/history", onD.body)).status, 200);
    const dPrepared = (await call("POST", `/history/${onD.runId}/prepare`)).data;
    const dRun = await run(onD.runId, dPrepared, dOrigin);
    assertEquals([dRun.status, dRun.data.effectCounts.confirmed, dPrepared.admittedTotal], [200, 1, 1], stringifyExactJson(dRun));
    const unchangedJob = parseExactJson(hosts.d.jobs[0]);
    assertEquals(unchangedJob.prompt.n, graph.n, "recorded numeric values and connections are unchanged");
    assertEquals(unchangedJob.prompt.ckpt, graph.ckpt, "no model replacement is invented");
    assertEquals(hosts.d.inputs.get(unchangedJob.prompt.load.inputs.image), hosts.a.inputs.get("original.png"));
    assertEquals(hosts.d.uploads.length, 1);
    assertEquals(unchangedJob.extra_data.extra_pnginfo.kz, { v: 1, source: target.id, params: {} }, "lineage retains original workflow identity without fabricated assignments");
    const header = await proof(dRun.data), accepted = await proof(dRun.data, 0);
    assertEquals(accepted.applied, { ranges: [], imageParams: [] });
    assertEquals(header.operations.filter(op => op.disposition === "apply").map(op => op.id), ["naming:prefix", "naming:suffix"]);
    assertEquals(accepted.naming, ["prefix", "suffix"]);
    assertEquals(accepted.promptId, "d-job-1");
    assertEquals([header.acknowledgement.version, header.acknowledgement.requestId, accepted.index], [2, dRun.data.requestId, 0]);
    assertEquals(header.acknowledgement.target, { id: target.id, host: target.host, filename: target.filename });
    assertEquals(engine.ctx.store.variationLogTarget(onD.runId, 0, dPrepared.manifestDigest).content_hash, probe.context.graphHash, "saved workflow identity stays original");
    const own = unchanged(probe.context.origin);
    assertEquals((await call("POST", "/history", own.body)).status, 200);
    const aPreparation = await call("POST", `/history/${own.runId}/prepare`);
    assertEquals(aPreparation.status, 200, "the archive retains rejected targets and their problems");
    assertEquals((await call("POST", `/history/${own.runId}/finish`, {})).status, 200);
    const aPrepared = (await call("GET", `/history/${own.runId}`)).data;
    assertEquals(aPrepared.admission[0].problem.code, "no-work");
    assertEquals(aPrepared.outcome, "rejected");
    // If upload were admitted it would have to write: the original name no
    // longer exists. No-op admission must happen before trying that effect.
    const original = hosts.a.inputs.get("original.png"); hosts.a.inputs.delete("original.png");
    assertEquals((await run(own.runId, aPreparation.data, probe.context.origin)).status, 409);
    assertEquals((await run(own.runId, prepared.data, b)).status, 409, "foreign manifest cannot bypass admission");
    hosts.a.inputs.set("original.png", original);
    assertEquals([hosts.a.jobs.length, hosts.a.uploads.length], [0, 0]);

    // Early capture preflight stays cohort-aware: a no-op target cannot reject
    // a productive target in the same bulk capture. The target-specific gate
    // must still reject that no-op before reading or uploading its resources.
    hosts.d.outputs.set("source_00001_.png", hosts.a.outputs.get("source_00001_.png"));
    hosts.d.inputs.set("original.png", original);
    await engine.ctx.ingest.ensure("d", "source_00001_.png");
    const dProbe = (await call("GET", "/probe/d%3Asource_00001_.png")).data;
    const mixedId = crypto.randomUUID(), mixed = encodeHistoryRecipe(recipeFor(probe).capture(), mixedId);
    const dTarget = { ...target, id: "d:source_00001_.png", host: "d", origin: dOrigin, context: dProbe.context };
    const beforePreview = { history: engine.ctx.store.variationList(100).length, uploads: hosts.a.uploads.length, jobs: hosts.a.jobs.length };
    const preview = await call("POST", "/plan", { cohortMode: "bulk", targets: [target, dTarget], recipe: mixed.recipe, resources: mixed.resources, destination: probe.context.origin });
    assertEquals(preview.status, 200, stringifyExactJson(preview));
    assertEquals(preview.data.map(target => [target.count, target.problem?.code ?? null]), [[0, "no-work"], [1, null]]);
    assertEquals({ history: engine.ctx.store.variationList(100).length, uploads: hosts.a.uploads.length, jobs: hosts.a.jobs.length }, beforePreview, "preview creates no history row or upstream effects");
    assertEquals((await call("POST", "/history", { runId: mixedId, format: 1, cohortMode: "bulk", targets: [target, dTarget], recipe: mixed.recipe, resources: mixed.resources, destination: probe.context.origin })).status, 200);
    const mixedPrepared = await call("POST", `/history/${mixedId}/prepare`);
    assertEquals(mixedPrepared.status, 200, stringifyExactJson(mixedPrepared));
    assertEquals((await call("GET", `/history/${mixedId}`)).data.admission.map(target => [target.count, target.problem?.code ?? null]), [[0, "no-work"], [1, null]]);
    hosts.a.inputs.delete("original.png");
    assertEquals((await run(mixedId, mixedPrepared.data, probe.context.origin)).status, 409);
    assertEquals(hosts.a.uploads.length, 0);
    const productive = await run(mixedId, mixedPrepared.data, probe.context.origin, 1);
    assertEquals(productive.status, 200, stringifyExactJson(productive));
    assertEquals(productive.data.effectCounts.confirmed, 1);
    assertEquals((await call("POST", `/history/${mixedId}/finish`, {})).status, 200);
    const mixedResult = (await call("GET", `/history/${mixedId}`)).data;
    assertEquals([mixedResult.outcome, mixedResult.summary.total, mixedResult.summary.submitted], ["submitted", 1, 1]);
    assertEquals(mixedResult.summary.leftovers.map(target => target.index), [0]);
    assertEquals(mixedResult.effects.filter(effect => effect.kind === "upload").length, 1);
    const binding = parseExactJson(engine.ctx.store.variationLogTarget(mixedId, 1, mixedPrepared.data.manifestDigest).bindings_json)[0];
    assertEquals(engine.ctx.store.variationLogEffect(mixedId, 1, `upload-${binding.resourceId}`).state, "confirmed", "only admitted target resources reach materialization");
    hosts.a.inputs.set("original.png", original);

    // A host lacking a node class rejects before any upload or job.
    const blockedId = crypto.randomUUID(), blocked = encodeHistoryRecipe(recipeFor(onC).capture(), blockedId);
    const seeded = recipeFor(onC); seeded.write("numeric", "n.seed", "enabled", true); seeded.write("numeric", "n.seed", "mode", "value"); seeded.write("numeric", "n.seed", "value", "6");
    const blockedRecipe = encodeHistoryRecipe(seeded.capture(), blockedId);
    assertEquals((await call("POST", "/history", { runId: blockedId, format: 1, cohortMode: "single", targets: [target], recipe: blockedRecipe.recipe, resources: blocked.resources, destination: c })).status, 200);
    const blockedPrepared = await call("POST", `/history/${blockedId}/prepare`);
    assertEquals(blockedPrepared.status, 200, stringifyExactJson(blockedPrepared));
    const blockedDetail = (await call("GET", `/history/${blockedId}`)).data;
    assertEquals(blockedDetail.admission[0].problem.code, "missing-class");
    const blockedUpload = await run(blockedId, blockedPrepared.data, c);
    assertEquals(blockedUpload.status, 409, stringifyExactJson(blockedUpload));
    assert(blockedUpload.data.error.includes("c is missing 1 required node classes: Test"));
    assertEquals([hosts.c.jobs.length, hosts.c.uploads.length], [0, 0]);

    // The same recorded graph can outlive a class on its original source.
    // Destination absence must not be intersected with that source's catalogue.
    hosts.c.outputs.set(target.filename, hosts.a.outputs.get(target.filename));
    hosts.c.inputs.set("original.png", original);
    await engine.ctx.ingest.ensure("c", target.filename);
    const fromC = (await call("GET", `/probe/${encodeURIComponent(`c:${target.filename}`)}`)).data;
    const cTarget = { ...target, id: `c:${target.filename}`, host: "c", origin: c, context: fromC.context };
    const e = originOf("e");
    const prepareDestinationCase = async (subject, destination) => {
      const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipeFor(probe).capture(), runId);
      const body = { runId, format: 1, cohortMode: "single", targets: [subject], recipe: encoded.recipe, resources: encoded.resources, destination };
      const preview = await call("POST", "/plan", body);
      assertEquals(preview.status, 200, stringifyExactJson(preview));
      assertEquals((await call("POST", "/history", body)).status, 200);
      const prepared = await call("POST", `/history/${runId}/prepare`);
      assertEquals(prepared.status, 200, stringifyExactJson(prepared));
      const detail = (await call("GET", `/history/${runId}`)).data;
      return { runId, prepared: prepared.data, preview: preview.data[0], admission: detail.admission[0] };
    };
    const bothMissing = await call("GET", `/probe/${encodeURIComponent(cTarget.id)}?destination=${encodeURIComponent(JSON.stringify(e))}`);
    assertEquals(bothMissing.status, 200, stringifyExactJson(bothMissing));
    assertEquals(bothMissing.data.destination.missing, ["Test"]);
    assertEquals(bothMissing.data.destination.conflicts["n.seed"], { kind: "node", type: "Test" });
    const bothPlan = await prepareDestinationCase(cTarget, e);
    assertEquals([bothPlan.preview.problem.code, bothPlan.admission.problem.code], ["missing-class", "missing-class"]);
    assertEquals(bothPlan.prepared.admittedTotal, 0);
    assertEquals((await run(bothPlan.runId, bothPlan.prepared, e)).status, 409);
    assertEquals([hosts.e.jobs.length, hosts.e.uploads.length], [0, 0]);

    // Unavailable origin declarations are not a retired source: keep all normal
    // incarnation fences while the supported cross-source inspection uses E.
    const cBacking = engine.ctx.comfy("c"), cObjectInfo = cBacking.objectInfo;
    cBacking.objectInfo = async () => ({ installed: null, outputClasses: null, declarations: null, schemaError: "fixture offline" });
    try {
      const unavailable = await call("GET", `/probe/${encodeURIComponent(cTarget.id)}?destination=${encodeURIComponent(JSON.stringify(e))}`);
      assertEquals(unavailable.status, 200, stringifyExactJson(unavailable));
      assertEquals(unavailable.data.destination.missing, ["Test"]);
      const unavailablePlan = await prepareDestinationCase(cTarget, e);
      assertEquals([unavailablePlan.preview.problem.code, unavailablePlan.admission.problem.code], ["missing-class", "missing-class"]);
      assertEquals((await run(unavailablePlan.runId, unavailablePlan.prepared, e)).status, 409);
      assertEquals([hosts.e.jobs.length, hosts.e.uploads.length], [0, 0]);
    } finally { cBacking.objectInfo = cObjectInfo; }

    const installedPlan = await prepareDestinationCase(cTarget, dOrigin);
    assertEquals([installedPlan.preview.problem, installedPlan.admission.problem], [null, null]);
    assertEquals(installedPlan.prepared.admittedTotal, 1);
    const beforeInstalled = hosts.d.jobs.length;
    const installedRun = await run(installedPlan.runId, installedPlan.prepared, dOrigin);
    assertEquals(installedRun.data.effectCounts.confirmed, 1, stringifyExactJson(installedRun));
    assertEquals(hosts.d.jobs.length, beforeInstalled + 1, "origin absence does not reject an installed destination class");

    // Catalogue/admission sees Test installed, but it disappears while the
    // archived input is delivered. Receipt-backed inspection must govern dispatch.
    const refreshedPlan = await prepareDestinationCase(target, dOrigin);
    assertEquals(refreshedPlan.prepared.admittedTotal, 1);
    const dBacking = engine.ctx.comfy("d"), dObjectInfo = dBacking.objectInfo;
    const beforeRefresh = [hosts.d.uploads.length, hosts.d.jobs.length];
    dBacking.objectInfo = async options => {
      const schema = await dObjectInfo(options);
      return hosts.d.uploads.length === beforeRefresh[0] ? schema
        : { ...schema, installed: new Set([...schema.installed].filter(type => type !== "Test")) };
    };
    try {
      const refreshed = await run(refreshedPlan.runId, refreshedPlan.prepared, dOrigin);
      assertEquals(refreshed.status, 200, stringifyExactJson(refreshed));
      assertEquals([refreshed.data.state, refreshed.data.problem.code], ["rejected", "missing-class"]);
      assertEquals([hosts.d.uploads.length, hosts.d.jobs.length], [beforeRefresh[0] + 1, beforeRefresh[1]], "fresh absence prevents a prompt after the already completed upload");
    } finally { dBacking.objectInfo = dObjectInfo; }

    // The same local resource may have a distinct exact spelling in each input.
    const annotatedGraph = structuredClone(graph);
    annotatedGraph.load.inputs.image = "original.png [input]";
    annotatedGraph.second = { class_type: "LoadImage", inputs: { image: "original.png" } };
    annotatedGraph.n.inputs.second = ["second", 0];
    hosts.a.outputs.set("annotated_00001_.png", testPng(20, 20, [10, 30, 70, 255], annotatedGraph));
    await engine.ctx.ingest.ensure("a", "annotated_00001_.png");
    const annotated = (await call("GET", "/probe/a%3Aannotated_00001_.png")).data;
    const annotatedTarget = { ...target, id: "a:annotated_00001_.png", filename: "annotated_00001_.png", context: annotated.context };
    for (const [varied, destination, aliased = false] of [[false, annotated.context.origin], [true, annotated.context.origin], [false, originOf("f")], [false, dOrigin, true]]) {
      const foreign = destination.source !== "a";
      if (aliased) hosts.a.inputs.set("alias.png", hosts.a.inputs.get("original.png"));
      const raw = recipeFor(annotated);
      for (const id of ["load.image", "second.image"]) {
        raw.write("images", id, "enabled", true);
        raw.write("images", id, "items", (aliased ? ["original.png", "alias.png"] : ["original.png"]).map(value =>
          foreign ? sourceImage(aliased ? annotated.context.origin : destination, value, "input") : { kind: "reference", value }));
      }
      if (varied) {
        raw.write("numeric", "n.seed", "enabled", true);
        raw.write("numeric", "n.seed", "mode", "value");
        raw.write("numeric", "n.seed", "value", "6");
      }
      const id = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw.capture(), id);
      const body = { runId: id, format: 1, cohortMode: "single", targets: [annotatedTarget],
        recipe: encoded.recipe, resources: encoded.resources, destination, inputScaling: { down: false, up: true } };
      const host = hosts[destination.source], before = [host.jobs.length, host.uploads.length];
      const preview = await call("POST", "/plan", body);
      assertEquals(preview.status, 200, stringifyExactJson(preview));
      assertEquals(preview.data[0].count, aliased ? 4 : varied || foreign ? 1 : 0, stringifyExactJson(preview));
      if (varied) assertEquals(preview.data[0].burn.groups[0].bindings,
        Object.values(encoded.recipe.images).filter(entry => entry.values.enabled).map(entry => entry.values.items[0].resourceId).sort(),
        "burn evidence retains both selected resources after current-spelling normalization");
      if (varied) assertEquals(preview.data[0].inputScaling, { skipped: {} }, "preview finds dimensions under each current spelling");
      assertEquals((await call("POST", "/history", body)).status, 200);
      const prepared = await call("POST", `/history/${id}/prepare`);
      assertEquals(prepared.status, 200, stringifyExactJson(prepared));
      assertEquals(prepared.data.admittedTotal, varied || foreign ? 1 : 0);
      const result = await run(id, prepared.data, destination);
      if (!varied && !foreign) {
        assertEquals(result.status, 409);
        assertEquals([host.jobs.length, host.uploads.length], before, "current-only reselection sends nothing");
      } else {
        assertEquals(result.data.effectCounts.confirmed, 1, stringifyExactJson(result));
        assertEquals([host.jobs.length, host.uploads.length], [before[0] + 1, before[1] + (foreign ? 1 : 0)]);
        const prompt = parseExactJson(host.jobs.at(-1)).prompt;
        const firstValue = aliased ? host.uploads.at(-1) : foreign ? "original.png" : "original.png [input]";
        const secondValue = aliased ? firstValue : "original.png";
        assertEquals([prompt.load.inputs.image, prompt.second.inputs.image, prompt.n.inputs.seed],
          [firstValue, secondValue, varied ? 6 : 5]);
        const log = (await call("GET", `/history/${id}`)).data;
        const effect = log.effects.find(effect => effect.kind === "permutation");
        const journal = parseExactJson(engine.ctx.store.variationLogEffect(id, 0, "job-0").request_json);
        for (const pid of ["load.image", "second.image"]) {
          const resourceId = encoded.recipe.images[pid].values.items[0].resourceId;
          assertEquals(journal.imageChanges[pid].resourceId, resourceId, "aliases retain the first selected resource in the journal");
          assertEquals(journal.imageChanges[pid].hash, engine.ctx.store.variationResource(id, resourceId).hash);
        }
        assertEquals(effect.inputScaling.scaled.map(item => [item.nodeId, item.image, item.original, item.target]), [
          ["load", firstValue, { width: 10, height: 10 }, { width: 1024, height: 1024 }],
          ["second", secondValue, { width: 10, height: 10 }, { width: 1024, height: 1024 }],
        ], "normalized image assignments retain dimensions for both graph inputs");
        assertEquals(Object.values(prompt).filter(node => node.class_type === "ImageScaleToMaxDimension").length, 2);
        if (foreign && !aliased) assertEquals(host.inputs.get(prompt.load.inputs.image), testPng(10, 10, [200, 50, 80, 255]),
          "destination-local selection is not the different same-named source image");
      }
    }
  } finally {
    await engine.close();
    for (const host of Object.values(hosts)) await host.server.shutdown();
  }
});
