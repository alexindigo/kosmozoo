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
import { register as registerVariations } from "../src/features/variations/server.mjs";
import { makeVariationEditor, validateHistoryOpening } from "../client-solid/features/variations/editor.js";
import { Database } from "@db/sqlite";
import { makeTargetStream } from "../src/features/variations/target-stream.mjs";
import { makeTargetPool } from "../src/features/variations/target-pool.mjs";
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function admissionClock(idleMs) {
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout, timers = new Map();
  let now = 0, serial = 0;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== idleMs) return set(callback, delay, ...args);
    const id = --serial;
    timers.set(id, { at: now + delay, callback: () => callback(...args) });
    return id;
  };
  globalThis.clearTimeout = id => {
    if (!timers.delete(id)) clear(id);
  };
  return {
    advance(ms) {
      now += ms;
      for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.callback(); }
    },
    restore() { globalThis.setTimeout = set; globalThis.clearTimeout = clear; },
  };
}

Deno.test("target stream: proof progress renews the unchanged idle window without reviving expired admission", async () => {
  const clock = admissionClock(60_000), expired = [], drained = [];
  const stream = makeTargetStream([0, 1, 2], makeTargetPool(), null, () => new Error("refused"),
    error => drained.push(error), { idleMs: 60_000, onExpire: (_next, remaining) => {
      expired.push(remaining); return new Error("expired");
    } });
  try {
    await stream.run(0, () => "first");
    clock.advance(59_999);
    stream.proofProgress();
    clock.advance(59_999);
    assertEquals(expired, []);
    assertEquals(await stream.run(1, () => "second"), "second");
    clock.advance(60_000);
    assertEquals(expired, [[2]], "abandoned work expires after the same idle interval");
    assertEquals(drained.length, 1);
    stream.proofProgress();
    clock.advance(60_000);
    assertEquals(expired, [[2]], "progress cannot revive an expired stream");
  } finally { await stream.drain(); clock.restore(); }
});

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
    if (url.pathname === "/api/object_info") return Response.json({ Text: {}, SaveImage: { output_node: true, input: {} } });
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

Deno.test("history Seed mode: exact linked seeds reach prompts and are recorded at the selected scope", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-seed-" }), jobs = [];
  const min = 18446744073709551610n, max = 18446744073709551615n;
  const graph = { source: { class_type: "Seed", inputs: { seed: 7 } },
    sampler: { class_type: "KSampler", inputs: { seed: ["source", 0], steps: 20 } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["sampler", 0] } } };
  const png = testPng(10, 10, undefined, graph);
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const path = new URL(req.url).pathname;
    if (path === "/api/object_info") return new Response(stringifyExactJson({ KSampler: {}, Seed: { input: { required: { seed: ["INT", { min, max }] } }, output: ["INT"] }, SaveImage: { output_node: true, input: {} } }));
    if (path === "/api/view") return new Response(req.method === "HEAD" ? null : png, { headers: { ETag: '"fixture"', "Content-Length": String(png.length) } });
    if (path === "/api/prompt") {
      jobs.push(parseExactJson(await req.text()));
      return Response.json({ prompt_id: `seed-${jobs.length}`, node_errors: {} });
    }
    return new Response(null, { status: 404 });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  const call = async (path, body) => {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body),
    }));
    const data = parseExactJson(await response.text());
    assertEquals(response.status, 200, stringifyExactJson(data));
    return data;
  };
  try {
    const filenames = ["source_00001_.png", "source_00002_.png"];
    const targets = [];
    for (const filename of filenames) {
      await engine.ctx.ingest.ensure("fake", filename);
      const probe = await call(`/probe/fake%3A${filename}`);
      targets.push({ id: `fake:${filename}`, host: "fake", filename, origin: probe.context.origin, context: probe.context });
    }
    for (const mode of ["per-run", "per-job"]) {
      const start = jobs.length, recipe = makeVariationRecipe();
      recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
      recipe.seed("seed", "root", {}, { mode: "keep" });
      recipe.write("seed", "root", "mode", mode);
      const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
      await call("/history", { runId, format: 1, cohortMode: "bulk", targets, recipe: encoded.recipe, resources: encoded.resources });
      const prepared = await call(`/history/${runId}/prepare`, {});
      for (const [index, target] of targets.entries()) {
        const result = await call(`/history/${runId}/targets/${index}/run`, { destination: target.origin, manifestDigest: prepared.manifestDigest });
        assertEquals(result.state, "confirmed", stringifyExactJson(result));
      }
      const log = await call(`/history/${runId}`), queued = jobs.slice(start).map(job => job.prompt);
      assertEquals(log.recipe.seed.root.values.mode, mode);
      assertEquals(queued.length, 2);
      for (const job of queued) {
        assertEquals(job.sampler.inputs.seed, ["source", 0]);
        assert(typeof job.source.inputs.seed === "bigint" && job.source.inputs.seed >= min && job.source.inputs.seed <= max);
      }
      if (mode === "per-run") {
        assertEquals(queued.map(job => String(job.source.inputs.seed)), [log.randomSeed, log.randomSeed]);
        assert(log.effects.filter(effect => effect.kind === "permutation").every(effect => !Object.hasOwn(effect, "randomSeed")));
      } else {
        assert(!Object.hasOwn(log, "randomSeed"));
        assertEquals(log.effects.filter(effect => effect.kind === "permutation").map(effect => effect.randomSeed), queued.map(job => String(job.source.inputs.seed)));
      }
    }
  } finally { await engine.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true }); }
});

Deno.test("history Seed mode follows the edited output path and leaves detached samplers untouched", async t => {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-pruned-seed-" }), jobs = [];
  const graph = {
    live: { class_type: "KSampler", inputs: { seed: 9, steps: 20 } },
    spare: { class_type: "SpareSampler", inputs: { seed: 4, steps: 20 } },
    narrow: { class_type: "NarrowSampler", inputs: { seed: 7, steps: 20 } },
    dead: { class_type: "IndependentSampler", inputs: { seed: 5, steps: 20 } },
    text: { class_type: "Text", inputs: { value: "no seed" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "live", images: ["live", 0] } },
    other: { class_type: "SaveImage", inputs: { filename_prefix: "dead", images: ["dead", 0] } },
  };
  const png = testPng(10, 10, undefined, graph);
  const seedless = testPng(10, 10, undefined, { ...graph,
    save: { ...graph.save, inputs: { ...graph.save.inputs, images: ["text", 0] } },
  });
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const path = new URL(req.url).pathname;
    if (path === "/api/object_info") return Response.json({
      KSampler: { input: { required: { seed: ["INT", { min: 9, max: 9 }] } } },
      SpareSampler: { input: { required: { seed: ["INT", { min: 4, max: 8 }] } } },
      NarrowSampler: { input: { required: { seed: ["INT", { min: 7, max: 7 }] } } },
      IndependentSampler: {}, Text: {},
      SaveImage: { output_node: true, input: {} },
    });
    if (path === "/api/view") {
      const bytes = new URL(req.url).searchParams.get("filename") === "live_00002_.png" ? seedless : png;
      return new Response(req.method === "HEAD" ? null : bytes, { headers: { ETag: '"fixture"', "Content-Length": String(bytes.length) } });
    }
    if (path === "/api/prompt") { jobs.push(await req.json()); return Response.json({ prompt_id: `pruned-${jobs.length}`, node_errors: {} }); }
    return new Response(null, { status: 404 });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  const call = async (path, body, status = 200) => {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body),
    }));
    const data = parseExactJson(await response.text());
    assertEquals(response.status, status, stringifyExactJson(data));
    return data;
  };
  try {
    const filename = "live_00001_.png";
    await engine.ctx.ingest.ensure("fake", filename);
    const { context, parameters } = await call(`/probe/fake%3A${filename}`);
    const target = { id: `fake:${filename}`, host: "fake", filename, origin: context.origin, context };
    const recipe = makeVariationRecipe();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("seed", "root", {}, { mode: "per-job" });
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    await call("/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources });
    const prepared = await call(`/history/${runId}/prepare`, {});
    const result = await call(`/history/${runId}/targets/0/run`, { destination: target.origin, manifestDigest: prepared.manifestDigest });
    assertEquals(result.state, "confirmed", stringifyExactJson(result));
    assertEquals(jobs.length, 1);
    assertEquals(jobs[0].prompt.live.inputs.seed, 9);
    assertEquals(jobs[0].prompt.dead?.inputs.seed ?? 5, 5, "disconnected sampler must not receive a write");
    assert(!Object.hasOwn(jobs[0].prompt, "other"));
    const log = await call(`/history/${runId}`);
    assertEquals(log.effects.filter(effect => effect.kind === "permutation").map(effect => effect.randomSeed), ["9"]);
    assertEquals(jobs[0].prompt.spare.inputs.seed, 4);

    const seedlessName = "live_00002_.png";
    await engine.ctx.ingest.ensure("fake", seedlessName);
    const seedlessProbe = await call(`/probe/fake%3A${seedlessName}`);
    assertEquals(seedlessProbe.seedParameters, []);
    const seedlessTarget = { id: `fake:${seedlessName}`, host: "fake", filename: seedlessName,
      origin: seedlessProbe.context.origin, context: seedlessProbe.context };
    const rewire = async (mode, subject, images, nodes) => {
      const draft = makeVariationRecipe();
      draft.seed("naming", "root", {}, { prefix: "", suffix: "" });
      draft.seed("seed", "root", {}, { mode });
      draft.seed("candidates", images.id, { ...images, candidateKind: "connection" }, {
        enabled: true, candidates: nodes.map(node => JSON.stringify({ node, slot: "0" })),
      });
      const id = crypto.randomUUID(), encoded = encodeHistoryRecipe(draft.capture(), id);
      await call("/history", { runId: id, format: 1, cohortMode: "single", targets: [subject], recipe: encoded.recipe, resources: encoded.resources });
      return id;
    };
    for (const [label, subject, rows] of [["original sampler", target, parameters], ["no original seed", seedlessTarget, seedlessProbe.parameters]]) {
      const images = rows.find(p => p.id === "save.images");
      for (const mode of ["per-job", "per-run"]) await t.step(`${label}, ${mode}`, async () => {
        // Per job can use disjoint ranges. Per run must intersect both edited jobs.
        const nodes = mode === "per-job" ? ["spare", "live"] : ["spare", "narrow"];
        const start = jobs.length, id = await rewire(mode, subject, images, nodes);
        const prepared = await call(`/history/${id}/prepare`, {});
        const result = await call(`/history/${id}/targets/0/run`, { destination: subject.origin, manifestDigest: prepared.manifestDigest });
        assertEquals(result.state, "confirmed", stringifyExactJson(result));
        const queued = jobs.slice(start).map(job => job.prompt), log = await call(`/history/${id}`);
        assertEquals(queued.map(p => p.save.inputs.images), nodes.map(node => [node, 0]));
        const values = queued.map((prompt, i) => {
          assertEquals(prompt.live.inputs.seed, 9);
          assertEquals(prompt.dead.inputs.seed, 5);
          if (nodes[i] !== "spare") assertEquals(prompt.spare.inputs.seed, 4, "detached sampler stays untouched");
          const seed = prompt[nodes[i]].inputs.seed;
          if (nodes[i] === "spare") assert(seed >= 4 && seed <= 8, "use the final carrier's declared bounds");
          return String(seed);
        });
        const effects = log.effects.filter(effect => effect.kind === "permutation");
        if (mode === "per-run") {
          assertEquals(log.randomSeed, "7");
          assertEquals(values, ["7", "7"]);
          assert(effects.every(effect => !Object.hasOwn(effect, "randomSeed")));
        } else {
          assert(!Object.hasOwn(log, "randomSeed"));
          assertEquals(effects.map(effect => effect.randomSeed), values);
        }
      });
    }
    await t.step("Per run rejects disjoint final ranges during capture", async () => {
      const start = jobs.length, id = await rewire("per-run", target, parameters.find(p => p.id === "save.images"), ["spare", "live"]);
      const rejected = await call(`/history/${id}/prepare`, {}, 500);
      assert(stringifyExactJson(rejected).includes("no common integer range"));
      assertEquals(jobs.length, start);
    });
  } finally { await engine.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true }); }
});

Deno.test("history job streaming: invalid middle job has durable unsent evidence and no accepted proof", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-job-stream-" }), jobs = [];
  const graph = { text: { class_type: "Text", inputs: { value: "original" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["text", 0] } } };
  const png = testPng(10, 10, undefined, graph);
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const path = new URL(req.url).pathname;
    if (path === "/api/object_info") return Response.json({ Text: {}, SaveImage: { output_node: true, input: {} } });
    if (path === "/api/view") return new Response(req.method === "HEAD" ? null : png, { headers: { ETag: '"fixture"', "Content-Length": String(png.length) } });
    if (path === "/api/prompt") {
      jobs.push(await req.json());
      return Response.json({ prompt_id: `stream-${jobs.length}`, node_errors: {} });
    }
    return new Response(null, { status: 404 });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  const call = (path, body) => engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body),
  }));
  try {
    const filename = "source_00001_.png";
    await engine.ctx.ingest.ensure("fake", filename);
    const probe = parseExactJson(await (await call(`/probe/fake%3A${filename}`)).text());
    const recipe = makeVariationRecipe(), oversized = "x".repeat(450);
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "{text.value}".repeat(12) });
    recipe.seed("texts", "text.value", probe.parameters.find(p => p.id === "text.value"),
      { enabled: true, text: "{{choice}}", tpl: { choice: `short;${oversized};last` } });
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    const target = { id: `fake:${filename}`, host: "fake", filename, origin: probe.context.origin, context: probe.context };
    const saved = await call("/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources });
    assertEquals(saved.status, 200, await saved.text());
    const prepared = await call(`/history/${runId}/prepare`, {}), prep = await prepared.json();
    assertEquals(prepared.status, 200, stringifyExactJson(prep));
    const runPath = `/history/${runId}/targets/0`;
    const response = await call(`${runPath}/run`, { destination: target.origin, manifestDigest: prep.manifestDigest }), result = await response.json();
    assertEquals(jobs.map(job => job.prompt.text.inputs.value), ["short", "last"], stringifyExactJson(result));
    assertEquals(result.state, "partial");
    assertEquals(result.effectCounts, { sent: 2, confirmed: 2, partial: 0, unknown: 0, unsent: 1 });
    const effect = engine.ctx.store.variationLogEffect(runId, 0, "job-1");
    assertEquals(effect.state, "rejected");
    const terminal = parseExactJson(effect.result_json);
    assertEquals(terminal.sent, false);
    assert(terminal.problem.message.includes("Shorten Prefix or Suffix"));
    assertEquals(parseExactJson(effect.request_json).changes, { "text.value": oversized });
    for (const [job, status, promptId] of [[0, 200, "stream-1"], [1, 410], [2, 200, "stream-2"]]) {
      const proof = await call(`${runPath}/proof?${new URLSearchParams({ manifestDigest: prep.manifestDigest, handle: result.proofHandle, job })}`);
      const body = await proof.json();
      assertEquals(proof.status, status, stringifyExactJson(body));
      if (promptId) assertEquals([body.index, body.promptId], [job, promptId]);
    }
  } finally { await engine.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true }); }
});

async function recallFixture(work) {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-recovery-" }), jobs = [];
  const graph = { text: { class_type: "Text", inputs: { value: "original" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["text", 0] } } };
  const png = testPng(10, 10, undefined, graph), filename = "source_00001_.png";
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/api/object_info") return Response.json({
      SaveImage: { output_node: true, input: {} },
      Text: { input: { required: { value: ["STRING", { multiline: true }] } } },
    });
    if (url.pathname === "/api/view" && url.searchParams.get("filename") === filename)
      return new Response(req.method === "HEAD" ? null : png, { headers: { ETag: '"fixture"', "Content-Length": String(png.length) } });
    if (url.pathname === "/api/prompt") { jobs.push(await req.json()); return Response.json({ prompt_id: "accepted", node_errors: {} }); }
    return new Response(null, { status: 404 });
  });
  let engine;
  const reopen = async () => {
    await engine?.close();
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
    return engine.ctx;
  };
  const call = async (method, path, body) => {
    const r = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
      method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: stringifyExactJson(body) }),
    }));
    return { status: r.status, data: parseExactJson(await r.text()) };
  };
  try {
    const ctx = await reopen();
    await ctx.ingest.ensure("fake", filename);
    const { data: probe } = await call("GET", `/probe/fake%3A${filename}`);
    const recipe = makeVariationRecipe();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("texts", "text.value", probe.parameters.find(p => p.id === "text.value"), { enabled: true, text: "edited", tpl: {} });
    const target = { id: `fake:${filename}`, host: "fake", filename, origin: probe.context.origin, context: probe.context };
    const capture = async (targets, activeDestination = target.origin) => {
      const id = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), id);
      const start = await call("POST", "/history", { runId: id, format: encoded.format, recipe: encoded.recipe, resources: encoded.resources,
        cohortMode: "bulk", targets, destination: activeDestination });
      assertEquals(start.status, 200, stringifyExactJson(start));
      const prepared = await call("POST", `/history/${id}/prepare`, {});
      assertEquals(prepared.status, 200, stringifyExactJson(prepared));
      return prepared.data;
    };
    const catalogue = (record, index, destination) => call("GET", `/history/${record.id}/catalogue?${new URLSearchParams({ lease: record.leaseId, target: index, destination: JSON.stringify(destination) })}`);
    const run = (prepared, index, destination) => call("POST", `/history/${prepared.id}/targets/${index}/run`, { manifestDigest: prepared.manifestDigest, destination });
    const editorFor = (record, destination) => makeVariationEditor({ targets: record.targets, cohortMode: record.cohortMode,
      destination, services: {}, currentOrigin: () => destination });
    await work({ ctx, dir, graph, png, target, recipe, call, capture, run, catalogue, editorFor, reopen, jobs });
  } finally { await engine?.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true }); }
}

Deno.test("history Run records a naming-proof failure as unsent, not excluded", () => recallFixture(async f => {
  f.recipe.write("naming", "root", "suffix", "{text.value}".repeat(12));
  f.recipe.write("texts", "text.value", "text", "x".repeat(450));
  const prepared = await f.capture([f.target]);
  assertEquals(prepared.admittedTotal, 1, stringifyExactJson(prepared));
  const result = await f.run(prepared, 0, f.target.origin);
  assertEquals(result.data.effectCounts, { sent: 0, confirmed: 0, partial: 0, unknown: 0, unsent: 1 }, stringifyExactJson(result));
  assertEquals(f.jobs, []);
  const effect = f.ctx.store.variationLogEffect(prepared.id, 0, "job-0");
  assertEquals(effect.state, "rejected");
  assert(parseExactJson(effect.result_json).problem.message.includes("Shorten Prefix or Suffix"));
}));

Deno.test("recall: archive failure at ordinal zero does not hide confirmed later targets or recipe-only runs", () => recallFixture(async f => {
  const { target, call, jobs } = f, missing = { ...target, id: "fake:missing.png", filename: "missing.png" };
  for (const targets of [[missing, target], [missing]]) {
    const sealed = await f.capture(targets);
    assertEquals(sealed.admittedTotal, targets.length - 1);
    if (targets.length > 1) assertEquals((await f.run(sealed, 1, target.origin)).data.effectCounts.confirmed, 1);
    assertEquals((await call("POST", `/history/${sealed.id}/finish`, {})).status, 200);
    const { status, data: opened } = await call("POST", `/history/${sealed.id}/open`);
    assertEquals(status, 200, stringifyExactJson(opened));
    assertEquals(opened.catalogueAnchor, targets.length > 1 ? 1 : null);
    assertEquals(opened.targets.map(t => [t.id, t.historyRef.targetIndex]), targets.map((t, i) => [t.id, i]));
    assert(opened.targets[0].unavailable.includes("missing.png"), stringifyExactJson(opened.targets[0]));
    assertEquals(opened.summary.effects.confirmed, targets.length - 1);
    validateHistoryOpening(opened);
    const editor = f.editorFor(opened, target.origin);
    try {
      editor.restoreHistory(opened);
      assertEquals(editor.catalogue().find(row => row.id === "text.value").text, "edited");
      if (targets.length > 1) {
        const inspected = await f.catalogue(opened, opened.catalogueAnchor, target.origin);
        assertEquals(inspected.status, 200, stringifyExactJson(inspected.data));
        editor.installCatalogue(inspected.data, true);
        assertEquals(editor.catalogue().find(row => row.id === "text.value").text, "edited");
      } else {
        assertEquals(editor.canRun(), false);
        await editor.run();
      }
    } finally { editor.dispose(); }
  }
  assertEquals(jobs.map(job => job.prompt.text.inputs.value), ["edited"]);
}));

Deno.test("recall: converted snapshot fallback is digest checked and cannot supply Run bytes", () => recallFixture(async f => {
  const { call, target, ctx, graph, png, recipe } = f;
  const archive = new ContentArchive(`${f.dir}/archives`);
  const mismatchPng = testPng(10, 10, undefined, { ...graph, text: { ...graph.text, inputs: { value: "different" } } });
  // The converted log hashes the raw graph span in the original canonical snapshot.
  const sort = value => Array.isArray(value) ? value.map(sort) : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
  const ids = {};
  for (const mode of ["missing", "corrupt", "mismatch", "bad-snapshot"]) {
    const id = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), id), bytes = mode === "mismatch" ? mismatchPng : png;
    const retained = mode !== "missing" && mode !== "bad-snapshot";
    const hash = retained ? await sha256(bytes) : await sha256(new Uint8Array([...bytes, mode === "missing" ? 1 : 2]));
    const doc = { format: 1, cohortMode: "single", recipe: encoded.recipe, resources: [] };
    ctx.store.variationBegin({ id, format: 1, recipeJson: stringifyExactJson(doc),
      targetsJson: stringifyExactJson([{ ...target, context: { ...target.context, graphHash: hash } }]), summaryJson: "{}", resources: [] });
    const descriptor = { id: "target-0", kind: "target", name: target.filename, host: target.host, root: "output" };
    ctx.store.variationReserve(id, descriptor.id, stringifyExactJson(descriptor));
    const attach = record => ctx.store.variationAttach(id, descriptor.id, record);
    if (retained) await archive.retain(bytes, attach);
    else attach({ hash, bytes: bytes.length, mime: "image/png" });
    const snapshot = stringifyExactJson(sort({ ...doc, resources: [{ ...descriptor, hash }], targets: [{ id: target.id, host: target.host,
      filename: target.filename, hash, source: { address: target.origin.address, kind: target.origin.kind }, graph,
      catalogue: { parameters: [] }, graphResources: {} }] }));
    ctx.store.variationSeal(id, snapshot, await sha256(new TextEncoder().encode(snapshot)), "{}");
    ids[mode] = { id, hash };
  }
  const converted = await f.reopen();
  const corruptHash = ids.corrupt.hash;
  await Deno.writeFile(`${f.dir}/archives/${corruptHash.slice(0, 2)}/${corruptHash}`, new Uint8Array([1, 2, 3]));
  const db = new Database(`${f.dir}/metadata.db`);
  try { db.prepare("UPDATE variation_run SET snapshot_json = snapshot_json || ' ' WHERE id = ?").run(ids["bad-snapshot"].id); }
  finally { db.close(); }
  for (const [mode, { id }] of Object.entries(ids)) {
    const log = converted.store.variationLogGet(id);
    assertEquals(log.legacy, 1, mode);
    // Reopening the app changes the source incarnation. Probe the actual current origin.
    const { data: probe } = await call("GET", `/probe/${encodeURIComponent(target.id)}`), destination = probe.context.origin;
    const opened = await call("POST", `/history/${id}/open`);
    assertEquals(opened.status, 200, `${mode}: ${stringifyExactJson(opened.data)}`);
    const record = opened.data; validateHistoryOpening(record);
    const validRecovery = mode !== "bad-snapshot";
    assertEquals(record.catalogueAnchor, validRecovery ? 0 : null, `${mode}: ${record.targets[0].unavailable}`);
    const text = record.targets[0].catalogue?.parameters.find(p => p.id === "text.value");
    assertEquals(text && parameterCurrent(text), validRecovery ? "original" : undefined);
    const inspected = await f.catalogue(record, 0, destination);
    assertEquals(inspected.status, validRecovery ? 200 : 409, stringifyExactJson(inspected.data));
    if (validRecovery) assert(inspected.data.recallUnavailable);
    const editor = f.editorFor(record, destination);
    try {
      editor.restoreHistory(record);
      if (validRecovery) editor.installCatalogue(inspected.data, true);
      assertEquals(editor.canRun(), false);
    } finally { editor.dispose(); }
    assertEquals((await f.run({ id, manifestDigest: log.manifest_digest }, 0, destination)).status, 410);
    const { historyRef } = record.targets[0];
    const prepared = await f.capture([{ ...target, origin: destination, context: probe.context, historyRef }], destination);
    assertEquals(prepared.admittedTotal, 0, mode);
    const rejected = await f.run(prepared, 0, destination);
    assertEquals([rejected.status, rejected.data.problem?.code, rejected.data.problem?.state],
      [409, "history-admission", "not-admitted"], `${mode}: ${stringifyExactJson(rejected.data)}`);
    const finished = await call("POST", `/history/${prepared.id}/finish`, {});
    assertEquals(finished.status, 200, mode);
    assertEquals(finished.data.effects.sent, 0, mode);
    assertEquals(finished.data.leftovers.map(target => target.index), [0], mode);
    const independent = "Another target's response was lost";
    const aggregate = `${finished.data.leftovers[0].problem.message}\n${independent}`;
    const updated = await call("POST", `/history/${prepared.id}/finish`, { error: aggregate });
    assertEquals(updated.data.error, independent);
    const detail = await call("GET", `/history/${prepared.id}`);
    assertEquals(detail.data.summary.error, independent);
    assert(detail.data.summary.problems.some(problem => problem.message.includes(independent)));
  }
  assertEquals(f.jobs.length, 0);
}));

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

Deno.test("history HTTP: immutable raw capture/archive barrier, engine plan and idempotent exact final effects", async t => {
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
    if (url.pathname === "/api/object_info") return Response.json({ LoadImage: {}, Test: {}, KSampler: {}, Text: {}, SaveImage: { output_node: true, input: {} } });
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
    const resourceUrl = `http://localhost/api/features/variations/history/${id}/resources/target-0/bytes?lease=${opened.data.leaseId}`;
    const retained = await engine.router.handle(new Request(resourceUrl));
    assertEquals(retained.status, 200);
    const head = await engine.router.handle(new Request(resourceUrl, { method: "HEAD" }));
    assertEquals(head.status, 200);
    assertEquals(head.headers.get("content-length"), String((await retained.arrayBuffer()).byteLength));
    assertEquals(head.body, null);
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
    assertEquals(overDetail.admission, preview.data.map(({ seedOverridden: _seedOverridden, ...admission }) => admission));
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
      const sampler = hasSeed ? "n" : "alternate";
      const siblingGraph = { text: { class_type: "Text", inputs: { value: { __value__: "original" } } },
        [sampler]: { class_type: "KSampler", inputs: { seed: 42, positive: ["text", 0] } },
        save: { class_type: "SaveImage", inputs: { images: [sampler, 0], filename_prefix: "source" } } };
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
      relativeRecipe.seed("seed", "root", {}, { mode: "per-job" });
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
    const mixedEffect = index => parseExactJson(engine.ctx.store.variationLogEffect(relativeId, index, "job-0").request_json);
    const randomSeed = mixedEffect(0).randomSeed;
    assert(typeof randomSeed === "string" && /^\d+$/.test(randomSeed));
    assertEquals(String(parseExactJson(jobs[relativeStart]).prompt.alternate.inputs.seed), randomSeed);
    assertEquals(mixedEffect(1).randomSeed, undefined, "applicable override wins");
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
    await engine.close();
    engine = await buildContext({ env, start: false, fakes: { features: [{ name: "variations",
      register: app => registerVariations(app, { streamIdleMs: 200 }),
    }] } });
    const http = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, req => engine.router.handle(req));
    const sendHttp = async ({ id, prepared }, index, signal = AbortSignal.timeout(1500)) => {
      const response = await fetch(`http://127.0.0.1:${http.addr.port}/api/features/variations/history/${id}/targets/${index}/run`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal,
        body: stringifyExactJson({ destination: nextTarget.origin, manifestDigest: prepared.manifestDigest }),
      });
      return { status: response.status, data: await response.json() };
    };
    const waitForOutcome = async (id, outcome) => {
      const stop = AbortSignal.timeout(1500);
      for (;;) {
        const detail = (await call("GET", `/history/${id}`)).data;
        if (detail.outcome === outcome) return detail;
        assert(!stop.aborted, `stream did not settle as ${outcome}: ${detail.outcome}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    const timeoutEffects = ({ id }, indices) => {
      for (const index of indices) {
        const effect = engine.ctx.store.variationLogEffect(id, index, "target");
        assertEquals(effect.state, "rejected");
        const receipt = parseExactJson(effect.result_json);
        assertEquals(receipt.effectCounts, { sent: 0, confirmed: 0, partial: 0, unknown: 0, unsent: 1 });
        assertEquals(receipt.problem.state, "idle-expired");
      }
    };
    try {
      await t.step("valid proof pages renew admission; rejected pages and abandoned verification do not", async () => {
        const clock = admissionClock(200);
        try {
          const a = await start([nextTarget, nextTarget, nextTarget]), first = await sendHttp(a, 0);
          assertEquals(first.status, 200);
          const proof = query => call("GET", `/history/${a.id}/targets/0/proof?${new URLSearchParams({
            manifestDigest: a.prepared.manifestDigest, handle: first.data.proofHandle, ...query,
          })}`);
          for (const query of [{}, { job: 0 }, {}]) {
            clock.advance(199);
            assertEquals((await proof(query)).status, 200);
          }
          assertEquals((await sendHttp(a, 1)).status, 200, "next target still admits beyond the original deadline");
          clock.advance(199);
          assertEquals((await proof({ handle: "invalid" })).status, 400);
          assertEquals((await proof({ handle: crypto.randomUUID() })).status, 409);
          assertEquals((await proof({ manifestDigest: "0".repeat(64) })).status, 409);
          assertEquals((await proof({ offset: 1_000_000 })).status, 410);
          clock.advance(1);
          timeoutEffects(a, [2]);
          assertEquals((await sendHttp(a, 2)).status, 409, "invalid reads do not extend admission");
          assertEquals((await proof({})).status, 200, "expired runs retain readable proofs");
          assertEquals((await sendHttp(a, 2)).status, 409, "late proof cannot revive admission");
        } finally { clock.restore(); }
      });
      await t.step("prepared Run expires durably without a browser request or finish", async () => {
        const a = await start([nextTarget, nextTarget]), before = jobs.length;
        const detail = await waitForOutcome(a.id, "rejected");
        assertEquals(detail.summary.effects.unsent, 2);
        timeoutEffects(a, [0, 1]);
        assertEquals((await sendHttp(a, 0)).status, 409);
        assertEquals(jobs.length, before);
      });
      await t.step("parked HTTP reply releases; browser abort does not stop admitted target", async () => {
        const a = await start([nextTarget, nextTarget, nextTarget]), before = jobs.length;
        const gate = { entered: deferred(), release: deferred() }, browser = new AbortController();
        promptGates.push(gate);
        const first = sendHttp(a, 0, AbortSignal.any([browser.signal, AbortSignal.timeout(1500)])).catch(error => error.name);
        try {
          await Promise.race([gate.entered.promise, first.then(result => { throw new Error(`target never entered fake: ${stringifyExactJson(result)}`); })]);
          browser.abort();
          assertEquals(await first, "AbortError");
          const parked = await sendHttp(a, 2).catch(error => { throw new Error("parked HTTP handler did not release", { cause: error }); });
          assertEquals(parked.status, 409);
          assertEquals(parked.data.problem.state, "idle-expired");
          timeoutEffects(a, [1, 2]);
          assertEquals((await sendHttp(a, 1)).status, 409);
        } finally { gate.release.resolve(); browser.abort(); await first; }
        const detail = await waitForOutcome(a.id, "partial");
        assertEquals(detail.summary.effects, { sent: 1, confirmed: 1, partial: 0, unknown: 0, unsent: 2 });
        assertEquals(jobs.slice(before).map(body => parseExactJson(body).extra_data.extra_pnginfo.kz.source), [bulkTargets[0].id]);
        const finished = await call("POST", `/history/${a.id}/finish`, { error: "Browser disconnected" });
        assertEquals(finished.data.leftovers.map(({ problem }) => problem.state), ["idle-expired", "idle-expired"]);
        assertEquals((await call("POST", `/history/${a.id}/prepare`)).data, a.prepared);
        assertEquals((await sendHttp(a, 2)).status, 409);
        assertEquals(jobs.length, before + 1);
      });
    } finally { await engine.close({ drainHttp: () => http.shutdown() }); }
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
