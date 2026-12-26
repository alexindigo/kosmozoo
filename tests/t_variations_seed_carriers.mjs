import { assert, assertEquals } from "jsr:@std/assert";
import { burnGraphReader, samplerSeedParameters } from "../src/features/variations/burn-graph.mjs";
import { seedResolver, writeRandomSeed } from "../src/features/variations/seed-mode.mjs";
import { parameterCatalogue } from "../src/features/variations/server.mjs";
import { objectInfoView } from "../src/backings/comfy.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";

function advancedFixture(linked = false) {
  const graph = {
    model: { class_type: "UNETLoader", inputs: { unet_name: "model.safetensors" } },
    advanced: { class_type: "KSamplerAdvanced", inputs: { model: ["model", 0], steps: 20, noise_seed: linked ? ["source", 0] : 7 } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["advanced", 0] } },
    ...(linked ? { source: { class_type: "Seed", inputs: { seed: 7 } } } : {}),
  };
  const schema = objectInfoView({
    UNETLoader: {},
    KSamplerAdvanced: { input: { required: { noise_seed: ["INT", { min: 42, max: 42 }] } } },
    Seed: { input: { required: { seed: ["INT", { min: 42, max: 42 }] } } },
    SaveImage: { output_node: true, input: {} },
  }, null);
  return { graph, schema, catalogue: parameterCatalogue(graph, schema) };
}

Deno.test("advanced seed carriers: literal and linked roots share burn, steps and output-closure discovery", () => {
  for (const linked of [false, true]) {
    const { graph } = advancedFixture(linked);
    const id = linked ? "source.seed" : "advanced.noise_seed";
    assertEquals(samplerSeedParameters(graph, ["save"]), [{
      id, nodeId: linked ? "source" : "advanced", key: linked ? "seed" : "noise_seed",
      overrides: linked ? [id, "advanced.noise_seed"] : [id],
    }]);
    const read = burnGraphReader(graph, ["save"]);
    assertEquals(read(), { model: "model.safetensors", seed: "7" });
    assertEquals(read({ [id]: 42n }).seed, "42");
    assertEquals(read.stepSettings(), { model: "model.safetensors", steps: 20 });
    assertEquals(samplerSeedParameters(graph, ["model"]), []);
    graph.advanced.inputs.steps = ["step-source", 0];
    assertEquals(samplerSeedParameters(graph, ["save"])[0].id, id, "a linked step count does not hide a stock sampler's seed");
  }
});

Deno.test("advanced seed carriers: both random modes write the actual carrier; explicit overrides win", () => {
  for (const mode of ["per-run", "per-job"]) for (const linked of [false, true]) {
    const { graph, schema, catalogue } = advancedFixture(linked);
    const recipe = makeVariationRecipe();
    recipe.seed("seed", "root", {}, { mode });
    const options = { mode, graph, schema, catalogue, filename: "source_00001_.png", ranges: {}, imageParams: {}, transfers: {} };
    const resolver = seedResolver({ ...options, recipe: recipe.capture() });
    assert(resolver, "KSamplerAdvanced must participate in seed randomization");
    const final = structuredClone(graph);
    assertEquals(writeRandomSeed(final, resolver, 42n, schema), 42n);
    assertEquals(linked ? final.source.inputs.seed : final.advanced.inputs.noise_seed, 42n);
    if (linked) assertEquals(final.advanced.inputs.noise_seed, ["source", 0]);
    for (const id of linked ? ["source.seed", "advanced.noise_seed"] : ["advanced.noise_seed"]) {
      const override = makeVariationRecipe();
      override.seed("numeric", id, catalogue.parameters.find(p => p.id === id), { enabled: true });
      const overridden = seedResolver({ ...options, recipe: override.capture() });
      assertEquals(overridden, null, `explicit ${id} takes precedence over ${mode}`);
    }
  }
});
