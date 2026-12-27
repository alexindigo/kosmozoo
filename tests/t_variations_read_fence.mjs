import { assertEquals } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { testPng } from "./helpers/png.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";

Deno.test("history HTTP: a relist during the original read submits each job exactly once", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-history-read-fence-" }), jobs = [];
  const graph = { text: { class_type: "Text", inputs: { value: "original" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["text", 0] } } };
  const png = testPng(10, 10, undefined, graph);
  let hold = false;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const fake = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async req => {
    const path = new URL(req.url).pathname;
    if (path === "/api/object_info") return Response.json({ Text: {}, SaveImage: { output_node: true, input: {} } });
    if (path === "/internal/files/output") return Response.json(["source.png"]);
    if (path === "/api/view") {
      if (hold && req.method !== "HEAD") { hold = false; started.resolve(); await release.promise; }
      return new Response(req.method === "HEAD" ? null : png, { headers: {
        ETag: '"fixture"', "Content-Length": String(png.length), "Last-Modified": "Wed, 18 May 2033 03:33:20 GMT",
      } });
    }
    if (path === "/api/prompt") {
      jobs.push(await req.json()); return Response.json({ prompt_id: `fence-${jobs.length}`, node_errors: {} });
    }
    return new Response(null, { status: 404 });
  });
  const engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
    KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${fake.addr.port}`, KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  async function call(method, path, body) {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
      method, headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const data = await response.json();
    assertEquals(response.status, 200, JSON.stringify(data));
    return data;
  }
  try {
    await engine.ctx.inventory("fake");
    await engine.ctx.ingest.ensure("fake", "source.png");
    const probe = await call("GET", "/probe/fake%3Asource.png"), recipe = makeVariationRecipe();
    recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
    recipe.seed("texts", "text.value", probe.parameters.find(p => p.id === "text.value"),
      { enabled: true, text: "{{place}}", tpl: { place: "first;second" } });
    const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
    const target = { id: "fake:source.png", host: "fake", filename: "source.png", origin: probe.context.origin, context: probe.context };
    await call("POST", "/history", { runId, format: 1, cohortMode: "single", targets: [target], recipe: encoded.recipe, resources: encoded.resources });
    hold = true;
    const preparing = call("POST", `/history/${runId}/prepare`);
    await started.promise;
    const old = engine.ctx.inventory.peek("fake");
    await engine.ctx.inventory("fake");
    assertEquals(old === engine.ctx.inventory.peek("fake"), false);
    release.resolve();
    const prepared = await preparing;
    assertEquals(prepared.admittedTotal, 2);
    const result = await call("POST", `/history/${runId}/targets/0/run`, { destination: target.origin, manifestDigest: prepared.manifestDigest });
    assertEquals(result.effectCounts, { sent: 2, confirmed: 2, partial: 0, unknown: 0, unsent: 0 });
    assertEquals(jobs.map(job => job.prompt.text.inputs.value), ["first", "second"]);
    const finished = await call("POST", `/history/${runId}/finish`, {});
    assertEquals(finished.submitted, 2); assertEquals(jobs.length, 2);
  } finally {
    release.resolve(); await engine.close(); await fake.shutdown(); await Deno.remove(dir, { recursive: true });
  }
});
