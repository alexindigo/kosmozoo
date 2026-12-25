import { assert, assertEquals } from "jsr:@std/assert";
import { Agent, request } from "node:http";
import process from "node:process";
import { metaFromBytes } from "../src/extractor.mjs";
import { objectInfo } from "../src/backings/comfy.mjs";
import { fixtureGraphs } from "./helpers/fixture-graphs.mjs";
import { publicationGraphError } from "./helpers/publication-graph.mjs";

// Historical ComfyUI frontend prompts retain this widget input, absent from backend INPUT_TYPES.
const RECORDED_UNDECLARED_INPUTS = new Set(["LoadImage.upload"]);

function graphDeclarationProblems(info, graph, label, exceptionsSeen = new Set()) {
  const problems = [];
  for (const node of Object.values(graph)) {
    const declaration = info[node.class_type];
    if (!declaration) { problems.push(`${label}: ${node.class_type}`); continue; }
    const inputs = { ...declaration.input?.required, ...declaration.input?.optional };
    for (const [name, value] of Object.entries(node.inputs ?? {})) {
      const input = `${node.class_type}.${name}`;
      if (!Object.hasOwn(inputs, name)) {
        if (RECORDED_UNDECLARED_INPUTS.has(input)) exceptionsSeen.add(input);
        else problems.push(`${label}: ${input}`);
      }
      if (!Array.isArray(value) || value.length !== 2 || !Object.hasOwn(graph, value[0]) || !Number.isInteger(value[1])) continue;
      const output = info[graph[value[0]].class_type]?.output?.[value[1]];
      if (!output) problems.push(`${label}: ${graph[value[0]].class_type} output ${value[1]}`);
      else if (typeof inputs[name]?.[0] === "string" && inputs[name][0] !== output)
        problems.push(`${label}: ${node.class_type}.${name} expects ${inputs[name][0]}, got ${output}`);
    }
  }
  return problems;
}

Deno.test("fixture declaration audit rejects missing sockets and incompatible links", () => {
  const graph = { a: { class_type: "Source", inputs: {} }, b: { class_type: "Sink", inputs: { images: ["a", 0] } } };
  assertEquals(graphDeclarationProblems({ Source: { output: ["IMAGE"] }, Sink: { input: { required: { images: ["IMAGE", {}] } } } }, graph, "saved"), []);
  assertEquals(graphDeclarationProblems({ Source: {}, Sink: {} }, graph, "saved"),
    ["saved: Sink.images", "saved: Source output 0"]);
  assertEquals(graphDeclarationProblems({ Source: { output: ["MASK"] }, Sink: { input: { required: { images: ["IMAGE", {}] } } } }, graph, "saved"),
    ["saved: Sink.images expects IMAGE, got MASK"]);
  const seen = new Set();
  assertEquals(graphDeclarationProblems({ LoadImage: {} }, {
    a: { class_type: "LoadImage", inputs: { upload: "image", other: "unexpected" } },
  }, "recorded", seen), ["recorded: LoadImage.other"]);
  assertEquals([...seen], ["LoadImage.upload"]);
});

function getObjectInfo(client, base) {
  return new Promise((resolve, reject) => {
    const req = request(base + "/api/object_info", { agent: client }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        try {
          assertEquals(response.statusCode, 200);
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("object_info probe timed out")));
    req.end();
  });
}

Deno.test("default fake object_info declares every stock fixture graph class", async () => {
  const previous = process.argv.slice(2);
  process.argv.splice(2, process.argv.length - 2, "--port", "0");
  const client = new Agent();
  let servers = [];
  try {
    ({ servers } = await import("./fake-comfy.mjs"));
    const info = await getObjectInfo(client, `http://127.0.0.1:${servers[0].addr.port}`);
    const fixtureProblems = [];
    for (const directory of ["e2e", "helpers"]) {
      for await (const entry of Deno.readDir(new URL(`./${directory}/`, import.meta.url))) {
        if (!entry.isFile || !/\.(cjs|mjs)$/.test(entry.name)) continue;
        const source = await Deno.readTextFile(new URL(`./${directory}/${entry.name}`, import.meta.url));
        for (const fixture of fixtureGraphs(source)) {
          const problem = publicationGraphError(fixture, info);
          if (problem) fixtureProblems.push(`${directory}/${entry.name}:${fixture.line}: ${problem}`);
        }
      }
    }
    assertEquals(fixtureProblems, [], "browser scenario and helper fixture links match publication declarations");
    for (const [name, inputs, output] of [
      ["FluxGuidance", ["conditioning", "guidance"], ["CONDITIONING"]],
      ["RandomNoise", ["noise_seed"], ["NOISE"]],
      ["BasicScheduler", ["model", "scheduler", "steps", "denoise"], ["SIGMAS"]],
      ["EmptyLatentImage", ["width", "height", "batch_size"], ["LATENT"]],
      ["UNETLoader", ["unet_name", "weight_dtype"], ["MODEL"]],
      ["CLIPLoader", ["clip_name", "type", "device"], ["CLIP"]],
      ["VAELoader", ["vae_name"], ["VAE"]],
      ["LoraLoader", ["model", "clip", "lora_name", "strength_model", "strength_clip"], ["MODEL", "CLIP"]],
      ["LoraLoaderModelOnly", ["model", "lora_name", "strength_model"], ["MODEL"]],
      ["KSamplerSelect", ["sampler_name"], ["SAMPLER"]],
      ["KSampler", ["model", "seed", "steps", "cfg", "sampler_name", "scheduler", "positive", "negative", "latent_image", "denoise"], ["LATENT"]],
      ["SaveImage", ["images", "filename_prefix"], ["IMAGE"]],
      ["SaveAudio", ["audio", "filename_prefix"], ["AUDIO"]],
      ["SaveVideo", ["video", "filename_prefix", "format", "codec"], ["VIDEO"]],
    ]) {
      assertEquals(Object.keys({ ...info[name].input.required, ...info[name].input.optional }).sort(), inputs.sort(), name);
      assertEquals(info[name].output, output, name);
    }
    const video = await objectInfo("fixture", new Map(), {
      fetcher: () => Response.json(info),
      graph: { save: { class_type: "SaveVideo", inputs: {
        video: ["source", 0], filename_prefix: "video", format: "mp4",
        "format.codec": "h264", "format.codec.encoding": "re-encode", "format.codec.encoding.crf": 18,
      } } },
    });
    assert(video.outputClasses?.has("SaveVideo"), video.schemaError);
    assertEquals(video.types.get("SaveVideo.format.codec.encoding.crf"), "FLOAT");
    const missing = [], classes = new Set(), exceptionsSeen = new Set();
    let graphs = 0;
    for await (const entry of Deno.readDir(new URL("./fixtures/", import.meta.url))) {
      if (!entry.isFile || !entry.name.endsWith(".png")) continue;
      const bytes = await Deno.readFile(new URL("./fixtures/" + entry.name, import.meta.url));
      const [, , graph] = await metaFromBytes(bytes, entry.name);
      if (!graph) continue;
      assertEquals(publicationGraphError({ graph }, info), null, entry.name);
      graphs++;
      for (const node of Object.values(graph)) {
        classes.add(node.class_type);
      }
      missing.push(...graphDeclarationProblems(info, graph, entry.name, exceptionsSeen));
    }
    assert(graphs > 0);
    assert(classes.has("CLIPTextEncode"));
    assertEquals(missing, []);
    assertEquals([...exceptionsSeen].sort(), [...RECORDED_UNDECLARED_INPUTS].sort(), "recorded-input exceptions must occur in fixtures");
    for (const name of ["SummaryNumbers", "FilterFixture", "LateFilterFixture", "NegativeMetadataToken"]) {
      assert(Object.hasOwn(info, name), `default-source browser graph: ${name}`);
    }
  } finally {
    client.destroy();
    try { await Promise.all(servers.map(server => server.shutdown())); }
    finally { process.argv.splice(2, process.argv.length - 2, ...previous); }
  }
});
