import { assert, assertEquals } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { testPng } from "./helpers/png.mjs";

Deno.test("input scaling: preview and run log describe the receipt-backed prompt sent to the selected destination", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-scaling-http-" });
  const graph = {
    load: { class_type: "LoadImage", inputs: { image: "original.png" } },
    unused: { class_type: "LoadImage", inputs: { image: "original.png" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "starting", images: ["load", 0] } },
    other: { class_type: "SaveImage", inputs: { filename_prefix: "other", images: ["unused", 0] } },
  };
  const fake = installed => {
    const prompts = [], uploads = [];
    const output = testPng(64, 32, undefined, graph), input = testPng(2048, 512);
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async request => {
      const url = new URL(request.url);
      if (url.pathname === "/api/object_info") return Response.json({
        LoadImage: { input: { required: { image: [["original.png"], { image_upload: true }] } }, output: ["IMAGE", "MASK"] },
        SaveImage: { output_node: true, input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } } },
        ...(installed ? { ImageScaleToMaxDimension: { input: { required: { image: ["IMAGE"], upscale_method: [["lanczos"]], largest_size: ["INT", { min: 1 }] } }, output: ["IMAGE"] } } : {}),
      });
      if (url.pathname === "/api/view") {
        const pixels = url.searchParams.get("type") === "input" ? input : output;
        return new Response(request.method === "HEAD" ? null : pixels, { headers: { ETag: '"fixture"', "Content-Length": String(pixels.length) } });
      }
      if (url.pathname === "/api/upload/image") {
        const file = (await request.formData()).get("image");
        uploads.push(new Uint8Array(await file.arrayBuffer()));
        return Response.json({ name: `receipt-${file.name}`, subfolder: "", type: "input" });
      }
      if (url.pathname === "/api/prompt") {
        prompts.push((await request.json()).prompt);
        return Response.json({ prompt_id: `scaling-${prompts.length}`, node_errors: {} });
      }
      return new Response(null, { status: 404 });
    });
    return { server, prompts, uploads, input };
  };
  const source = fake(false), ready = fake(true), missing = fake(false);
  let engine;
  try {
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir, KOZMOZOO_CACHE: `${dir}/cache`,
      KOZMOZOO_HOSTS: [source, ready, missing].map(({ server }, i) => `${["source", "ready", "missing"][i]}=127.0.0.1:${server.addr.port}`).join(","),
      KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
    const call = async (path, body) => {
      const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }));
      const data = await response.json();
      assertEquals(response.status, 200, JSON.stringify(data));
      return data;
    };
    const filename = "starting_00001_.png";
    const probe = async host => {
      await engine.ctx.ingest.ensure(host, filename);
      return (await call(`/probe/${encodeURIComponent(`${host}:${filename}`)}`)).context;
    };
    const context = await probe("source");
    const targets = [{ id: `source:${filename}`, host: "source", filename, origin: context.origin, context }];
    for (const [host, destinationFake] of [["ready", ready], ["missing", missing]]) {
      const destination = (await probe(host)).origin;
      const recipe = makeVariationRecipe();
      recipe.seed("naming", "root", {}, { prefix: "", suffix: "" });
      const runId = crypto.randomUUID(), encoded = encodeHistoryRecipe(recipe.capture(), runId);
      const inputScaling = { down: true, up: false };
      const body = { runId, format: 1, cohortMode: "single", targets, recipe: encoded.recipe, resources: encoded.resources, destination, inputScaling };
      const preview = await call("/plan", body);
      assertEquals(destinationFake.prompts.length, 0);
      assertEquals(destinationFake.uploads.length, 0);
      assertEquals(preview[0].count, 1, JSON.stringify(preview));
      await call("/history", body);
      const prepared = await call(`/history/${runId}/prepare`, {});
      const result = await call(`/history/${runId}/targets/0/run`, { destination, manifestDigest: prepared.manifestDigest });
      assertEquals(result.state, "confirmed", JSON.stringify(result));
      assertEquals(source.prompts.length, 0);
      assertEquals(destinationFake.prompts.length, 1);
      assertEquals(destinationFake.uploads, [source.input]);
      const [prompt] = destinationFake.prompts;
      assertEquals(prompt.load.inputs.image, "receipt-original.png");
      assert(!Object.hasOwn(prompt, "other"));
      const [scaler, ...extra] = Object.entries(prompt).filter(([, node]) => node.class_type === "ImageScaleToMaxDimension");
      const finished = await call(`/history/${runId}/finish`, {});
      const log = await call(`/history/${runId}`);
      const evidence = log.effects.find(effect => effect.kind === "permutation").inputScaling;
      assertEquals(log.inputScaling, inputScaling);
      if (host === "ready") {
        assert(scaler, "the destination received a prompt without the required scaling node");
        assertEquals(extra.length, 0);
        assertEquals(scaler[1].inputs, { image: ["load", 0], upscale_method: "lanczos", largest_size: 1024 });
        assertEquals(prompt.save.inputs.images, [scaler[0], 0]);
        assertEquals(evidence.scaled, [{ nodeId: "load", image: "receipt-original.png", original: { width: 2048, height: 512 }, target: { width: 1024, height: 256 } }]);
        assertEquals(preview[0].inputScaling, { skipped: {} });
        assertEquals(finished.inputScaling, { skipped: {} });
      } else {
        assertEquals(scaler, undefined);
        assertEquals(prompt.save.inputs.images, ["load", 0]);
        assertEquals(evidence.skips, [{ nodeId: "load", image: "receipt-original.png", reason: "node-unavailable" }]);
        assertEquals(preview[0].inputScaling, { skipped: { "node-unavailable": 1 } });
        assertEquals(finished.inputScaling, { skipped: { "node-unavailable": 1 } });
      }
    }
  } finally {
    await engine?.close();
    await Promise.all([source, ready, missing].map(({ server }) => server.shutdown()));
    await Deno.remove(dir, { recursive: true });
  }
});
