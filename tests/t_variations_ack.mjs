import { assert, assertEquals } from "jsr:@std/assert";
import { register, mutateGraph } from "../src/features/variations/server.mjs";
import { makeCollectionLifecycle } from "../src/backings/index.mjs";
import { acknowledgedFields, textName } from "../src/features/variations/shared.mjs";
import { editorRig } from "./helpers/variation-editor.mjs";
import { enqueue, write } from "../src/backings/comfy.mjs";

const graph = {
  sampler: { class_type: "Sampler", inputs: { denoise: 1 } },
  text: { class_type: "Text", inputs: { text: "original" } },
  output: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["sampler", 0] } },
};
const request = () => ({ id: "fake:source_00001_.png", host: "fake", filename: "source_00001_.png",
  ranges: { "sampler.denoise": { enabled: true, min: .5, max: .5, increment: .1 } },
  imageParams: { "text.text": { enabled: true, values: ["  first\n\nsecond\n"] } },
  prefix: "v_", suffix: "_{sampler.denoise}",
  acknowledgement: { version: 2, runId: crypto.randomUUID(), requestId: crypto.randomUUID() } });
function rig({ source = graph, enqueue, inspect } = {}) {
  const hosts = { fake: "old:8188" }, lifecycle = makeCollectionLifecycle(hosts), jobs = [], routes = new Map();
  const backing = { objectInfo: async () => {
    await inspect?.();
    return { types: new Map([["Sampler.denoise", "FLOAT"]]), enums: new Map(), outputClasses: new Set(["SaveImage"]) };
  }, enqueue: async (job) => {
    jobs.push(job);
    return enqueue ? enqueue(job, jobs.length) : { ok: true, status: 200, acceptance: "confirmed", promptId: "prompt-" + jobs.length, nodeErrors: {} };
  } };
  register({ hosts, store: { hashFor: () => "a".repeat(64) }, ingest: { graph: async () => structuredClone(source) },
    backings: { capture: lifecycle.capture, isCurrent: lifecycle.isCurrent, comfy: () => backing, accepting: () => true,
      source: id => { const token = lifecycle.capture(id); return { address: token.address, kind: "comfy", incarnation: token.incarnation,
        sourceVersion: { epoch: "rig-epoch", incarnation: token.incarnation } }; } },
    route: (method, path, handler) => routes.set(method + path, handler) });
  return { hosts, lifecycle, jobs, request: async () => {
    const body = request();
    const probe = await routes.get("GET/probe/<id>")(new Request("http://x/probe/" + encodeURIComponent(body.id)), { id: body.id });
    assertEquals(probe.status, 200);
    return { ...body, context: (await probe.json()).context };
  }, run: (body) => routes.get("POST/run")(new Request("http://x/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })) };
}

Deno.test("plan preflight: long text tokens are bounded, while graph text remains whole", async () => {
  const r = rig(), body = await r.request();
  body.imageParams["text.text"].values = ["short", "x".repeat(450)];
  body.suffix = "_{text.text}";
  const response = await r.run(body), data = await response.json();
  assertEquals(response.status, 200); assertEquals(data.submitted, 2); assertEquals(r.jobs.length, 2);
  assertEquals(r.jobs[1].prompt.text.inputs.text, "x".repeat(450));
  assert(r.jobs[1].prompt.output.inputs.filename_prefix.endsWith("_" + textName("x".repeat(450))));
});

Deno.test("plan preflight: literal affixes alone over budget reject with lengths and zero enqueues", async () => {
  const r = rig(), body = await r.request();
  body.prefix = "x".repeat(210); body.suffix = "";
  const response = await r.run(body), data = await response.json();
  assertEquals(response.status, 400); assertEquals(r.jobs.length, 0);
  assert(data.error.includes("Prefix and suffix are 210 bytes; the limit is 200 bytes"));
});

Deno.test("job streaming: a later expanded affix overflow is unsent and valid siblings continue", async () => {
  const r = rig(), body = await r.request();
  const oversized = "x".repeat(450);
  body.imageParams["text.text"].values = ["short", oversized, "last"];
  body.prefix = ""; body.suffix = "{text.text}".repeat(12);
  const response = await r.run(body), data = await response.json();
  assertEquals(r.jobs.map(job => job.prompt.text.inputs.text), ["short", "last"]);
  assertEquals(response.status, 200);
  assertEquals(data.outcome, "partial-effects");
  assertEquals(data.effectCounts, { sent: null, confirmed: 2, partial: 0, unknown: 0, unsent: 1 });
  assertEquals(data.acknowledgement.accepted.map(job => job.index), [0, 2]);
  assertEquals(data.errors.length, 1);
  assertEquals(data.errors[0].index, 1);
  assertEquals(data.errors[0].permutation["text.text"], oversized);
  assert(data.errors[0].error.includes("Prefix and suffix are 204 bytes; the limit is 200 bytes"));
});

Deno.test("job streaming: another task turn runs between jobs even for an immediate backing", async () => {
  const turn = Promise.withResolvers();
  const r = rig({ enqueue: (_job, count) => {
    if (count === 1) setTimeout(() => turn.resolve(r.jobs.length), 0);
    return { ok: true, status: 200, acceptance: "confirmed", promptId: `prompt-${count}`, nodeErrors: {} };
  } }), body = await r.request();
  body.imageParams["text.text"].values = ["first", "second", "third"];
  const response = await r.run(body);
  assertEquals(await turn.promise, 1);
  assertEquals((await response.json()).submitted, 3);
});

Deno.test("ack: mutation reports actual assignments, not absent descriptors/carriers", () => {
  const result = mutateGraph(graph, { "gone.value": 1 }, [{ id: "gone.value", key: "value", nodeIds: ["gone"] }]);
  assertEquals(result.applied, []);
});

Deno.test("ack: real accepted final graph certifies numeric, literal text and output naming", async () => {
  const r = rig(), body = await r.request(), response = await r.run(body), data = await response.json();
  assertEquals(response.status, 200); assertEquals(data.submitted, 1); assertEquals(r.jobs.length, 1);
  assertEquals(r.jobs[0].prompt.text.inputs.text, "  first\n\nsecond\n");
  assertEquals(r.jobs[0].prompt.sampler.inputs.denoise, .5);
  assertEquals(r.jobs[0].prompt.output.inputs.filename_prefix, "v_source_00001__0.5");
  assertEquals(data.acknowledgement, { ...body.acknowledgement,
    target: { id: body.id, host: body.host, filename: body.filename },
    context: body.context,
    accepted: [{ index: 0, promptId: "prompt-1", applied: { ranges: ["sampler.denoise"], imageParams: ["text.text"] },
      selections: { ranges: ["sampler.denoise"], imageParams: ["text.text"] }, naming: ["prefix", "suffix"] }] });
  assertEquals(r.jobs[0].extra_data.extra_pnginfo.kz.source, body.id);
});

Deno.test("ack: invalid correlation, wrong target and ambiguous channels reject before enqueue", async () => {
  for (const change of [body => body.acknowledgement.version = 1, body => delete body.acknowledgement,
    body => delete body.context, body => body.context.origin.source = "another", body => body.acknowledgement.runId = "old",
    body => body.id = "different:source.png", body => body.imageParams["sampler.denoise"] = { enabled: true, values: [.6] }]) {
    const r = rig(), body = await r.request(); change(body);
    assertEquals((await r.run(body)).status, 400); assertEquals(r.jobs.length, 0);
  }
});

Deno.test("ack: removed carriers cannot be certified; surviving quality and images certify per node", async () => {
  const source = structuredClone(graph);
  source.other = { class_type: "SaveImage", inputs: { filename_prefix: "other", quality: 1, images: ["sampler", 0] } };
  source.output.inputs.quality = 1;
  source.first = { class_type: "LoadImage", inputs: { image: "first.png" } };
  source.second = { class_type: "LoadImage", inputs: { image: "second.png" } };
  const r = rig({ source }), body = await r.request();
  body.ranges["other.quality"] = { enabled: true, min: .5, max: .5, increment: .1 };
  body.ranges["output.quality"] = { enabled: true, min: .5, max: .5, increment: .1 };
  body.imageParams["first.image"] = { enabled: true, values: ["new-first.png"] };
  body.imageParams["second.image"] = { enabled: true, values: ["new-second.png"] };
  const rejected = await r.run(body);
  assertEquals(rejected.status, 400); assertEquals(r.jobs.length, 0);
  assert((await rejected.json()).error.includes("pruned"));
  delete body.ranges["other.quality"];
  const data = await (await r.run(body)).json();
  assertEquals(r.jobs.length, 1); assert(!Object.hasOwn(r.jobs[0].prompt, "other"));
  assertEquals(r.jobs[0].prompt.first.inputs.image, "new-first.png");
  assertEquals(r.jobs[0].prompt.second.inputs.image, "new-second.png");
  assertEquals(data.acknowledgement.accepted[0].applied, { ranges: ["sampler.denoise", "output.quality"], imageParams: ["text.text", "first.image", "second.image"] });
});

Deno.test("ack: unsupported output-prefix types never receive compositional proof", async () => {
  const source = structuredClone(graph);
  // Numeric discovery historically includes every numeric input. The final
  // output naming writer replaces this atypical carrier after the sweep write.
  source.output.inputs.filename_prefix = 1;
  const r = rig({ source }), body = await r.request();
  body.ranges['output.filename_prefix'] = { enabled: true, min: .5, max: .5, increment: .1 };
  const response = await r.run(body), data = await response.json();
  assertEquals(response.status, 400); assertEquals(r.jobs.length, 0);
  assert(data.error.includes("filename_prefix requires text"));
  assertEquals(data.acknowledgement.accepted, []);
});

Deno.test("ack: unknown naming tokens reject before dispatch; recognized directory prefixes survive", async () => {
  const r = rig(), body = await r.request(); body.prefix = "v_{unknown}_";
  const response = await r.run(body), data = await response.json();
  assertEquals(response.status, 400); assertEquals(r.jobs.length, 0);
  assert(data.error.includes("naming token"));
  body.prefix = "variants/v_";
  const nested = await (await r.run(body)).json();
  assertEquals(nested.acknowledgement.accepted[0].naming, ["prefix", "suffix"]);
  assert(r.jobs[0].prompt.output.inputs.filename_prefix.startsWith("variants/v_"));
});

Deno.test("ack: source replacement during inspection or accepted enqueue fences old ownership", async () => {
  let replaceDuringInspect = false;
  let r = rig({ inspect: () => {
    if (replaceDuringInspect) { delete r.hosts.fake; r.lifecycle.reconcile(); r.hosts.fake = "replacement:8188"; }
  } });
  const captured = await r.request(); replaceDuringInspect = true;
  assertEquals((await r.run(captured)).status, 409); assertEquals(r.jobs.length, 0);
  r = rig({ enqueue: () => {
    delete r.hosts.fake; r.lifecycle.reconcile(); r.hosts.fake = "replacement:8188";
    return { ok: true, acceptance: "confirmed", promptId: "old-accepted", nodeErrors: {} };
  } });
  const body = await r.request(); body.ranges["sampler.denoise"].max = .6;
  const data = await (await r.run(body)).json();
  assertEquals(r.jobs.length, 1); assertEquals(data.submitted, 1); assertEquals(data.total, 2);
  assertEquals(data.acknowledgement.accepted, []); assert(data.errors.length > 0);
});

Deno.test("ack: partial or uncertain upstream acceptance provides no footprint and is not retried", async () => {
  for (const acceptance of ["partial", "uncertain"]) {
    const r = rig({ enqueue: () => ({ ok: true, acceptance, error: "unconfirmed" }) });
    const data = await (await r.run(await r.request())).json();
    assertEquals(r.jobs.length, 1); assertEquals(data.acknowledgement.accepted, []); assertEquals(data.errors.length, 1);
  }
});

Deno.test("ack: consumer rejects incomplete, foreign, duplicate and forged proof before baseline writes", async () => {
  const r = rig(), body = await r.request(), valid = await (await r.run(body)).json();
  assertEquals(acknowledgedFields(body, valid), { ranges: ["sampler.denoise"], imageParams: ["text.text"], naming: ["prefix", "suffix"],
    rangeSelections: ["sampler.denoise"], imageSelections: ["text.text"] });
  for (const change of [data => delete data.acknowledgement, data => data.acknowledgement.version = 1,
    data => delete data.acknowledgement.context, data => data.acknowledgement.context.graphHash = "b".repeat(64),
    data => data.acknowledgement.context.origin.source = "another",
    data => data.acknowledgement.runId = crypto.randomUUID(), data => data.acknowledgement.requestId = crypto.randomUUID(),
    data => data.acknowledgement.target.host = "another", data => delete data.errors,
    data => data.errors = ["failed"], data => data.submitted = 0, data => data.total = Number.MAX_SAFE_INTEGER + 1,
    data => data.acknowledgement.accepted[0].index = 1, data => data.acknowledgement.accepted[0].promptId = "",
    data => data.acknowledgement.accepted[0].applied.ranges.push("disabled"),
    data => data.acknowledgement.accepted[0].applied.imageParams.push("text.text"),
    data => data.acknowledgement.accepted[0].naming.push("filter"), data => data.acknowledgement.accepted = [],
    data => delete data.acknowledgement.accepted[0].selections,
    data => data.acknowledgement.accepted[0].selections.ranges.push("unrequested"),
    data => data.acknowledgement.accepted[0].applied.ranges = [],
    data => data.acknowledgement.accepted[0].naming = ["prefix"],
    data => data.acknowledgement.accepted[0].selections.imageParams = []]) {
    const data = structuredClone(valid); change(data); assertEquals(acknowledgedFields(body, data), null);
  }
  const multi = structuredClone(valid); multi.submitted = multi.total = 2;
  multi.acknowledgement.accepted.push(structuredClone(multi.acknowledgement.accepted[0]));
  assertEquals(acknowledgedFields(body, multi), null);
  multi.acknowledgement.accepted[1].index = 1;
  assertEquals(acknowledgedFields(body, multi), null);
  multi.acknowledgement.accepted[1].promptId = "different";
  multi.acknowledgement.accepted[1].applied.ranges = [];
  multi.acknowledgement.accepted[1].selections.ranges = [];
  assertEquals(acknowledgedFields(body, multi), null);
});

Deno.test("ack: successful Run leaves disabled/dormant/inactive raw values and native File identity unchanged until close", async () => {
  const a = new File(["a"], "a.png"), b = new File(["b"], "b.png");
  const { editor, requests } = editorRig();
  editor.setEnabled("n.denoise", true);
  editor.edit("numeric", "n.denoise", "rawIncrement", "1e-1");
  editor.edit("numeric", "n.steps", "rawIncrement", "1e");
  editor.edit("images", "image.image", "enabled", true);
  editor.addImages("image.image", [a, b].map(file => ({ kind: "upload", name: file.name, file })));
  editor.edit("enums", "choice.value", "enabled", true); editor.edit("enums", "choice.value", "picks", ["second", "first"]);
  editor.edit("texts", "text.text", "enabled", true); editor.edit("texts", "text.text", "text", "one {{used}}\n\ntwo");
  editor.template("text.text", "used", "a; b"); editor.template("text.text", "dormant", "kept");
  editor.edit("naming", "root", "prefix", "v_");
  assertEquals((await editor.run()).status, "submitted");
  assert(!editor.dirty());
  assertEquals(editor.rows("numeric")["n.steps"].rawIncrement, "1e");
  assertEquals(editor.rows("texts")["text.text"].tpl.dormant, "kept");
  assertEquals(requests[0].ranges["n.denoise"].increment, .1);
  assertEquals(requests[0].imageParams["text.text"].values, ["one a\n\ntwo", "one b\n\ntwo"]);
  assert(editor.rows("images")["image.image"].items[1].file === a && editor.rows("images")["image.image"].items[2].file === b);
  assertEquals(editor.rows("numeric")["n.denoise"].rawIncrement, "1e-1");
  editor.dispose();
});

Deno.test("ack: backing parses confirmed/partial/uncertain replies once and validates returned upload names", async () => {
  let body = { prompt_id: "queued", number: 1, node_errors: {} }, calls = 0;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0 }, async req => {
    calls++; await req.arrayBuffer(); return typeof body === "string" ? new Response(body) : Response.json(body);
  });
  const addr = `127.0.0.1:${server.addr.port}`;
  try {
    assertEquals((await enqueue(addr, { prompt: graph })).acceptance, "confirmed");
    body = { prompt_id: "partial", node_errors: { dropped: { errors: ["invalid"] } } };
    assertEquals((await enqueue(addr, { prompt: graph })).acceptance, "partial");
    for (const invalid of ["broken-json", {}, { prompt_id: "queued" }, { prompt_id: "", node_errors: {} }]) {
      body = invalid; assertEquals((await enqueue(addr, { prompt: graph })).acceptance, "uncertain");
    }
    assertEquals(calls, 6);
    body = { name: "renamed (1).png", type: "input", subfolder: "" };
    assertEquals(await write(addr, "requested.png", new Uint8Array([1])), { ok: true, name: "renamed (1).png" });
    for (const invalid of [{}, { name: "../unsafe.png" }, { name: "out.png", type: "output" }]) {
      body = invalid; assertEquals((await write(addr, "requested.png", new Uint8Array([1]))).ok, false);
    }
    assertEquals(calls, 10);
  } finally { await server.shutdown(); }
});

Deno.test("ack: off selections are certified without applying or blessing their dormant values", async () => {
  const source = structuredClone(graph); source.other = { class_type: "Text", inputs: { text: "another" } };
  const r = rig({ source }), body = await r.request();
  body.ranges["sampler.denoise"] = { enabled: false, min: 8, max: 9, increment: null };
  body.imageParams["text.text"] = { enabled: false, values: [] };
  body.ranges["OtherTarget.value"] = { enabled: false, min: 1, max: 2, increment: 1 };
  body.imageParams["other.text"] = { enabled: true, values: ["submitted"] };
  const data = await (await r.run(body)).json();
  const fields = acknowledgedFields(body, data);
  assertEquals(fields.ranges, []); assertEquals(fields.rangeSelections, ["sampler.denoise", "OtherTarget.value"]);
  assertEquals(r.jobs[0].prompt.sampler.inputs.denoise, 1); assertEquals(data.submitted, 1);
  assertEquals(r.jobs[0].prompt.text.inputs.text, "original"); assertEquals(r.jobs[0].prompt.other.inputs.text, "submitted");
  assertEquals(data.acknowledgement.accepted[0].applied.ranges, []);
});

Deno.test("ack: off selection proof rejects a conflicting on carrier and never invents inert true proof", async () => {
  const r = rig(), body = await r.request();
  body.imageParams["unknown-inert"] = { enabled: true, values: [] };
  body.imageParams["unknown-off"] = { enabled: false, values: [] };
  const invalid = await r.run(body);
  assertEquals(invalid.status, 400); assertEquals(r.jobs.length, 0);
  delete body.imageParams["unknown-inert"];
  const data = await (await r.run(body)).json(), fields = acknowledgedFields(body, data);
  assert(fields.imageSelections.includes("unknown-off"));
  const forged = structuredClone(data); forged.acknowledgement.accepted[0].selections.imageParams.push("unknown-inert");
  assertEquals(acknowledgedFields(body, forged), null);
  const collision = await r.request(); collision.ranges["sampler.denoise"].enabled = false;
  collision.imageParams["sampler.denoise"] = { enabled: true, values: [.5] };
  const count = r.jobs.length, rejected = await r.run(collision);
  assertEquals(rejected.status, 400); assertEquals(r.jobs.length, count);
  assertEquals(acknowledgedFields(collision, await rejected.json()), null);
});
