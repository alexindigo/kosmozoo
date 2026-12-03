import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { editorRig, removeRecordedImages } from "./helpers/variation-editor.mjs";
import { countingTarget, planCohort } from "../src/features/variations/cohort-plan.mjs";
import { parameterCatalogue } from "../src/features/variations/server.mjs";
import { objectInfoView } from "../src/backings/comfy.mjs";
import { loadImage } from "./helpers/comfy-object-info.mjs";
import { parseExactJson, stringifyExactJson } from "../src/parameters.mjs";
import { burnGraphReader } from "../src/features/variations/burn-graph.mjs";
import { makeVariationHistory } from "../src/features/variations/history.mjs";
import { burnSummary, burnTooltip, compareBurnRisk } from "../client-solid/features/variations/burn-risk.js";

const seed = 18446744073709551614n, neighbor = seed + 1n;
const flux = "flux.safetensors", otherModel = "other.safetensors";
const imageRow = "image.image";
const graph = (model, n) => ({
  loader: { class_type: "UNETLoader", inputs: { unet_name: `models/${model}` } },
  sample: { class_type: "KSampler", inputs: { seed: n } },
  steps: { class_type: "BasicScheduler", inputs: { steps: 20 } },
  image: { class_type: "LoadImage", inputs: { image: "origin.png" } },
});
const schema = objectInfoView({
  UNETLoader: { input: { required: { unet_name: [[`models/${flux}`, `models/${otherModel}`], {}] } } },
  KSampler: { input: { required: { seed: ["INT", {}] } } },
  BasicScheduler: { input: { required: { steps: ["INT", {}] } } },
  LoadImage: loadImage(["origin.png"]),
}, null);
const catalogue = (g, context) => ({ context, ...parameterCatalogue(g, schema),
  nodes: Object.entries(g).map(([id, node]) => ({ id, type: node.class_type, outputs: schema.outputs.get(node.class_type) ?? null })),
});
async function settle(rig) {
  await rig.editor.inspectImages();
  const timer = rig.timers.findLast(timer => timer.active && timer.ms === 150);
  assert(timer, "a ready image set can request a plan");
  timer.active = false;
  await timer.callback();
}
function choices(input) {
  return input.recipe.images[imageRow].values.items.map(item => item.kind === "target" ? "target" : item.resourceId);
}
const facts = (model, seed) => ({ model, seed: String(seed) });
const group = (bindings, model, seed, count = 1) => ({ bindings, model, seed: seed == null ? null : String(seed), count });
const reply = (groups, target = facts(flux, seed), truncated = false) => [{ index: 0, count: groups.reduce((n, g) => n + g.count, 0), problem: null,
  burn: { target, groups, truncated } }];

Deno.test("burn reader: UNET precedence, checkpoint basename, exact sampler and followed seed axes", () => {
  const g = parseExactJson(`{
    "checkpoint":{"class_type":"CheckpointLoaderSimple","inputs":{"ckpt_name":"models\\\\${otherModel}"}},
    "unet":{"class_type":"UNETLoader","inputs":{"unet_name":"models/${flux}"}},
    "sampler":{"class_type":"KSampler","inputs":{"seed":["seed-node",0]}},
    "seed-node":{"class_type":"rgthree Seed","inputs":{"seed":${seed}}}
  }`);
  const read = burnGraphReader(g);
  assertEquals(read(), facts(flux, seed));
  assertEquals(read({ "unet.unet_name": "", "seed-node.seed": neighbor }), facts(otherModel, neighbor));
  assertEquals(read({ "sampler.seed": 0 }), facts(flux, 0));
  assertEquals(burnGraphReader(null)(), { model: null, seed: null });
});

Deno.test("burn reader: sampler variants, RandomNoise, and unusable exact seed evidence", () => {
  const g = { ...graph(flux, seed), sample: { class_type: "KSamplerSelect", inputs: { steps: 5, seed } },
    noise: { class_type: "RandomNoise", inputs: { noise_seed: neighbor } } };
  assertEquals(burnGraphReader(g)(), facts(flux, neighbor));
  g.variant = { class_type: "OtherSampler", inputs: { steps: 8, seed: "00042" } };
  assertEquals(burnGraphReader(g)(), facts(flux, 42));
  g.variant.inputs.seed = Number(seed); g.noise.inputs.noise_seed = null;
  assertEquals(burnGraphReader(g)(), { model: flux, seed: null });
});

Deno.test("burn comparison: exact neighbours, known destination, unknown maker and missing evidence", () => {
  const job = { ...facts(flux, seed), host: "fake" }, input = { ...job };
  assertEquals(compareBurnRisk(input, job), { level: "red", sameSeed: true,
    text: `Made by ${flux} on fake with seed ${seed}; this run uses the same model and host (same seed on 1 job).` });
  assertEquals(compareBurnRisk({ ...input, seed: neighbor }, job)?.sameSeed, false);
  assertEquals(compareBurnRisk({ ...input, seed: Number(seed) }, job)?.sameSeed, false);
  assertEquals(compareBurnRisk({ ...input, host: null, seed: null }, job), { level: "yellow", sameSeed: false,
    text: `Made by ${flux} on an unknown host; running it on fake may burn if fake made it.` });
  assertEquals(compareBurnRisk({ ...input, host: "another" }, job), null);
  assertEquals(compareBurnRisk({ ...input, model: otherModel }, job), null);
  assertEquals(compareBurnRisk(null, job), null);
});

Deno.test("burn wording: summary and tooltip counts agree in singular and plural", () => {
  const outcome = ". Results may come out burnt.";
  const known = "the model and host that made", unknown = "the model of an input from an unknown host";
  for (const [red, yellow, total, text] of [
    [1, 0, 1, `1 of 1 job reuses ${known} its input`],
    [2, 0, 2, `2 of 2 jobs reuse ${known} their input`],
    [0, 1, 1, `1 of 1 job reuses ${unknown}`],
    [0, 2, 3, `2 of 3 jobs reuse ${unknown}`],
    [1, 1, 4, `1 of 4 jobs reuses ${known} its input, 1 more reuses ${unknown}`],
    [2, 2, 4, `2 of 4 jobs reuse ${known} their input, 2 more reuse ${unknown}`],
  ]) assertEquals(burnSummary(red, yellow, total)?.text, text + outcome);

  const input = { ...facts(flux, seed), host: "fake" };
  const redTooltip = `Made by ${flux} on fake with seed ${seed}; this run uses the same model and host`;
  assertEquals(burnTooltip(input, input, "red", 1), `${redTooltip} (same seed on 1 job).`);
  assertEquals(burnTooltip(input, input, "red", 2), `${redTooltip} (same seed on 2 jobs).`);
});

async function engineFixture() {
  let preview;
  const rig = removeRecordedImages(editorRig({ plan: async input => { preview = input; return [{ index: 0, count: 1, problem: null }]; } }));
  const { editor, context } = rig;
  try {
    editor.installCatalogue(catalogue(graph(flux, seed), context));
    editor.setEnabled(imageRow, true);
    editor.edit("images", imageRow, "items", [{ kind: "target" }]);
    editor.setEnabled("steps.steps", true);
    editor.edit("numeric", "steps.steps", "mode", "range");
    editor.range("steps.steps", { min: "18", max: "19" });
    editor.edit("numeric", "steps.steps", "rawIncrement", "1");
    await settle(rig);
    const base = structuredClone(preview.recipe);
    editor.setEnabled("steps.steps", false);
    editor.setEnabled("loader.unet_name", true);
    editor.edit("enums", "loader.unet_name", "picks", [`models/${flux}`, `models/${otherModel}`]);
    editor.setEnabled("sample.seed", true);
    editor.edit("numeric", "sample.seed", "mode", "range");
    editor.range("sample.seed", { min: String(seed), max: String(neighbor) });
    editor.edit("numeric", "sample.seed", "rawIncrement", "1");
    await settle(rig);
    const target = (model, n, index) => {
      const g = graph(model, n), filename = `image-${index}.png`;
      return { host: "fake", filename, graph: g, catalogue: catalogue(g, context) };
    };
    const bind = (recipe, t, index) => countingTarget(t, recipe,
      [{ id: `target-${index}`, host: t.host, root: "output", name: t.filename }], null, index);
    return { base, varied: structuredClone(preview.recipe), target, bind };
  } finally { editor.dispose(); }
}

Deno.test("burn evidence: each admitted target uses its own model and exact baseline seed", async () => {
  const { base: recipe, target, bind } = await engineFixture();
  const targets = [target(flux, seed, 0), target(otherModel, neighbor, 1)].map((t, i) => bind(recipe, t, i));
  const result = planCohort({ targets, recipe, cohortMode: "bulk", includeBurn: true });
  assertEquals(result.map(({ count, problem }) => [count, problem]), [[2, null], [2, null]]);
  assertEquals(result.map(p => p.burn), [reply([group(["target"], flux, seed, 2)])[0].burn,
    reply([group(["target"], otherModel, neighbor, 2)], facts(otherModel, neighbor))[0].burn]);
  assertEquals(result.map(p => p.seedOverridden), [false, false]);
  assertEquals(planCohort({ targets, recipe, cohortMode: "bulk" }), result.map(({ burn: _burn, seedOverridden: _seedOverridden, ...old }) => old),
    "saved admission and other callers retain their old shape");
});

Deno.test("burn evidence: varied model and adjacent 64-bit seeds stay distinct; a group cap reports seedless remainder", async () => {
  const { varied: recipe, target, bind } = await engineFixture();
  const targets = [bind(recipe, target(flux, seed, 0), 0)];
  const input = { targets, recipe, cohortMode: "single", includeBurn: true };
  const [result] = planCohort(input);
  assertEquals([result.count, result.problem], [4, null], "each of the two models uses both seeds");
  assert(result.burn, "the plan carries burn evidence");
  assertEquals(result.burn.truncated, false);
  const key = row => `${row.model}:${row.seed}`;
  assertEquals(result.burn.groups.toSorted((a, b) => key(a).localeCompare(key(b))),
    [group(["target"], flux, seed), group(["target"], flux, neighbor), group(["target"], otherModel, seed), group(["target"], otherModel, neighbor)]);
  const [limited] = planCohort({ ...input, burnGroupLimit: 1 });
  assertEquals(limited.burn.truncated, true);
  assertEquals(limited.burn.groups.filter(g => g.seed !== null).length, 1);
  assertEquals(limited.burn.groups.filter(g => g.seed === null).reduce((n, g) => n + g.count, 0), 3);
  assertEquals(limited.count, result.count, "a projection cap never caps admission");
});

Deno.test("burn evidence: randomization drops the same-seed claim, except when a seed override wins", async () => {
  const { base, varied, target, bind } = await engineFixture();
  const t = target(flux, seed, 0);
  for (const [recipe, override] of [[base, false], [varied, true]]) {
    recipe.seed.root.values.mode = "per-job";
    const [result] = planCohort({ targets: [bind(recipe, t, 0)], recipe, cohortMode: "single", includeBurn: true });
    assertEquals(result.problem, null);
    assertEquals(result.burn.target.seed, String(seed));
    const jobs = result.burn.groups.filter(job => job.model === flux);
    assert(jobs.length > 0);
    assertEquals(jobs.some(job => compareBurnRisk({ ...facts(flux, seed), host: "fake" }, { ...job, host: "fake" }).sameSeed), override);
  }
});

// All pending inspection I/O is controlled here. One task turn lets promise
// continuations reach the next gate; the fixture never waits on wall-clock I/O.
const previewTurn = () => new Promise(resolve => setTimeout(resolve, 0));
function previewFixture(recipe, size) {
  const origin = { source: "fake", address: "fake:8188", kind: "comfy", incarnation: "preview" };
  const source = { ...origin, sourceVersion: { incarnation: origin.incarnation } };
  const hash = i => i.toString(16).padStart(64, "0");
  const graphs = Array.from({ length: size }, (_, i) => {
    const g = graph(i % 2 ? otherModel : flux, seed - BigInt(i));
    g.image.inputs.image = `input-${i}.png`;
    return g;
  });
  const reads = [], inputs = [], unexpected = [];
  const gates = graphs.map(() => Promise.withResolvers());
  const unexpectedPort = name => { unexpected.push(name); throw new Error(`Unexpected preview port: ${name}`); };
  const history = makeVariationHistory({
    backings: { accepting: () => true, capture: () => source, source: () => source, isCurrent: () => true,
      comfy: () => ({ objectInfo: async () => schema }) },
    store: new Proxy({ hashFor: (_host, filename) => hash(Number(filename.match(/\d+/)[0])) },
      { get: (target, key) => target[key] ?? unexpectedPort(key) }),
    get archive() { return unexpectedPort("archive"); },
    ingest: {
      async ensure(_host, name, root) {
        const i = Number(name.match(/\d+/)[0]);
        if (root === "output") { reads.push(i); return { status: 200, hash: hash(i) }; }
        assertEquals(root, "input"); inputs.push(i);
        return { status: await gates[i].promise, hash: hash(i + size) };
      },
      graph: async digest => graphs[parseInt(digest, 16)],
    },
  });
  const body = (...indices) => ({ cohortMode: "bulk", targets: indices.map(i => ({ host: origin.source, origin, filename: `image-${i}.png` })), recipe, resources: [] });
  return { history, body, graphs, reads, inputs, unexpected, gates, release: () => gates.forEach(g => g.resolve(200)) };
}

Deno.test("preview pool: concurrent requests share three slots through graph input reads and counting", async () => {
  const { base } = await engineFixture();
  const f = previewFixture(base, 8);
  const first = f.history.plan(f.body(0, 1, 2, 3, 4)), second = f.history.plan(f.body(5, 6, 7));
  try {
    await previewTurn();
    assertEquals(f.reads, [0, 1, 2], "three output reads across both requests, not three per request");
    assertEquals(f.inputs, [0, 1, 2], "held input reads still own their graph-bearing slots");
    f.gates[0].resolve(200);
    await previewTurn();
    assertEquals(f.reads.length, 4, "one input settlement returns one slot before the cohort finishes");
    // Fixture-only poisoning after a slot is handed off: a deferred cohort fold
    // would still read this graph and expose the changed burn evidence.
    f.graphs[0].sample.inputs.seed = 0n;
  } finally {
    f.release();
    await Promise.allSettled([first, second]);
  }
  assertEquals((await first)[0].burn.target, facts(flux, seed));
  assertEquals((await second).map(p => p.count), [2, 2, 2]);
  assertEquals(f.unexpected, []);
});

Deno.test("preview pool: out-of-order completion keeps ordered counts, problems and exact burn groups", async () => {
  const { base } = await engineFixture();
  const f = previewFixture(base, 3);
  const plan = f.history.plan(f.body(0, 1, 2));
  try {
    await previewTurn();
    assertEquals(f.inputs, [0, 1, 2]);
    f.gates[2].resolve(200);
    f.gates[1].resolve(404);
    await previewTurn();
  } finally { f.release(); }
  const rows = await plan;
  assertEquals(rows.map(p => [p.index, p.count, p.problem?.code ?? null]), [[0, 2, null], [1, 0, "history-read"], [2, 2, null]]);
  assertEquals(rows[1].problem.target, { index: 1, source: "fake", name: "image-1.png" });
  assertEquals(rows[1].problem.numbers.status, 404);
  for (const i of [0, 2]) assertEquals(rows[i], {
    index: i, count: 2, problem: null, seedOverridden: false,
    counts: { requested: 2, applicable: 2, distinct: 2, excluded: 0, admitted: 2 }, notices: [],
    burn: { target: facts(flux, seed - BigInt(i)), groups: [group(["target"], flux, seed - BigInt(i), 2)], truncated: false },
  });
  assertEquals(f.unexpected, []);
});

Deno.test("preview pool: abort skips queued targets but holds the slot until an active read settles", async () => {
  const { base } = await engineFixture();
  const f = previewFixture(base, 6), controller = new AbortController();
  const plan = f.history.plan(f.body(0, 1, 2, 3, 4), { signal: controller.signal });
  const next = f.history.plan(f.body(5));
  try {
    await previewTurn();
    controller.abort();
    await previewTurn();
    assertEquals(f.reads, [0, 1, 2], "abort does not release graph-bearing targets while their I/O is unsettled");
    f.gates[0].resolve(200);
    await previewTurn();
    assertEquals(f.reads, [0, 1, 2, 5], "the next request uses the released slot, not an aborted target");
  } finally {
    f.release();
    await Promise.allSettled([plan, next]);
  }
  const [retired] = await Promise.allSettled([plan]);
  assertEquals(retired.status, "rejected");
  assertStrictEquals(retired.reason, controller.signal.reason);
  assertEquals((await next)[0].count, 2);
});

Deno.test("burn editor: exact same-seed subset, model mismatch, and live destination changes", async () => {
  const rig = removeRecordedImages(editorRig({ plan: async input => reply([
    group(choices(input), flux, seed), group(choices(input), flux, neighbor), group(choices(input), otherModel, seed),
  ]) }));
  const { editor, context } = rig;
  try {
    editor.setEnabled(imageRow, true);
    editor.toggleTargetImage(imageRow);
    await settle(rig);
    assertEquals(editor.preview().n, 3);
    assertEquals(editor.rows("images")[imageRow].items[0].burnRisk, { level: "red", count: 2, sameSeed: 1,
      text: `Made by ${flux} on fake with seed ${seed}; this run uses the same model and host (same seed on 1 job).` });
    assertEquals(editor.preview().burn, { red: 2, yellow: 0, total: 3,
      text: "2 of 3 jobs reuse the model and host that made their input. Results may come out burnt." });
    assert(editor.canRun(), "a warning cannot block Run");
    const other = { ...context.origin, source: "another", address: "another:8188" };
    assert(editor.setDestination(other));
    assert(!editor.preview().burn, "a pending destination must not show obsolete warnings");
    editor.installCatalogue({ ...rig.catalogue, destination: { origin: other, conflicts: {}, unchecked: [] } });
    await settle(rig);
    assertEquals(editor.preview().n, 3);
    assert(!editor.rows("images")[imageRow].items[0].burnRisk);
    assert(!editor.preview().burn);
  } finally { editor.dispose(); }
});

// The bytes reader skips CRCs. The real prompt tEXt chunk exercises the same
// exact pipeline as a native File without any DOM/image decoder dependency.
function promptFile(name) {
  const payload = new TextEncoder().encode(`prompt\0${stringifyExactJson(graph(flux, seed))}`);
  const bytes = new Uint8Array(20 + payload.length);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  new DataView(bytes.buffer).setUint32(8, payload.length);
  bytes.set([116, 69, 88, 116], 12);
  bytes.set(payload, 16);
  return new File([bytes], name, { type: "image/png" });
}

Deno.test("burn editor: local metadata is yellow; failed reads and Pexels are silent; each job is counted once at worst risk", async () => {
  let editor, reads = 0, photos = 0;
  const published = Promise.withResolvers();
  const rig = removeRecordedImages(editorRig({
    inspectPath: async (_host, _path, _current, _root, origin) => ({ hash: "c".repeat(64), currentHash: "a".repeat(64), origin }),
    readPath: () => { reads++; throw new Error("unreadable"); },
    readPexelsPhoto: () => { photos++; throw new Error("Pexels must not be read for metadata"); },
    plan: async input => {
      const [target, local, unreadable, pexels] = choices(input);
      return reply([group([target, local], flux, seed), group([local], flux, neighbor), group([unreadable], flux, seed), group([pexels], flux, seed)]);
    },
  }, { changed: () => { if (editor?.preview().burn?.yellow) published.resolve(); } }));
  editor = rig.editor;
  const deadline = setTimeout(() => published.reject(new Error("Editor never published the optional File warning")), 2000);
  try {
    editor.setEnabled(imageRow, true);
    editor.toggleTargetImage(imageRow);
    const file = promptFile("local.png");
    editor.addImages(imageRow, [{ kind: "upload", file, name: file.name }, { kind: "server-path", name: "unreadable.png", path: "/imports/unreadable.png" }]);
    editor.togglePexels(imageRow, "test-photos", "42", "https://example.invalid/photo.png");
    await settle(rig);
    const revision = editor.revision();
    assert(editor.canRun(), "metadata acquisition is not an admission gate");
    await published.promise;
    assertEquals(editor.revision(), revision, "metadata publication is not a recipe edit");
    const [target, local, unreadable, pexels] = editor.rows("images")[imageRow].items;
    assertEquals([target.kind, local.kind, unreadable.kind, pexels.kind], ["target", "upload", "server-path", "pexels"]);
    assertEquals(editor.preview().n, 4);
    assertEquals(local.burnRisk?.level, "yellow");
    assertEquals([local.burnRisk.count, local.burnRisk.sameSeed], [2, 1]);
    assertEquals([reads, photos], [1, 0]);
    assert(!unreadable.burnRisk && !pexels.burnRisk);
    assertEquals(editor.preview().burn, { red: 1, yellow: 1, total: 4,
      text: "1 of 4 jobs reuses the model and host that made its input, 1 more reuses the model of an input from an unknown host. Results may come out burnt." });
    assert(editor.canRun());
  } finally { clearTimeout(deadline); editor.dispose(); }
});

Deno.test("burn editor: old plan replies still admit Run without warning or extra metadata reads", async () => {
  const rig = editorRig({ plan: async () => [{ index: 0, count: 1, problem: null }] });
  try {
    await settle(rig);
    assertEquals(rig.editor.preview().n, 1);
    assert(rig.editor.canRun());
    assert(!rig.editor.preview().burn);
    assert(rig.editor.rows("images")[imageRow].items.every(item => !item.burnRisk));
  } finally { rig.editor.dispose(); }
});
