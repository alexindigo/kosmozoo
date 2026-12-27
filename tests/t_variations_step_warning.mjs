import { assert, assertEquals } from "jsr:@std/assert";
import { editorRig } from "./helpers/variation-editor.mjs";
import { objectInfoView } from "../src/backings/comfy.mjs";
import { planCohort } from "../src/features/variations/cohort-plan.mjs";
import { parameterCatalogue } from "../src/features/variations/server.mjs";
import { runStatus } from "../client-solid/features/variations/run-status.js";

const full = "qwen_image_2.1_bf16.safetensors", turbo = "qwen_image_2.1_turbo_bf16.safetensors";
const quantized = "qwen_image_2.1_turbo_int8_convrot.safetensors", tagged = "synthetic_5_steps.safetensors";
const schnell = "flux1-schnell.safetensors", unknown = "synthetic_lightning.safetensors";
const modelId = "loader.ckpt_name";
const schema = objectInfoView({
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [[full, turbo, quantized, tagged, schnell, unknown], {}] } }, output: ["MODEL"] },
  KSampler: { input: { required: { model: ["MODEL", {}], steps: ["INT", {}], seed: ["INT", {}] } }, output: ["LATENT"] },
  BasicScheduler: { input: { required: { model: ["MODEL", {}], steps: ["INT", {}] } }, output: ["SIGMAS"] },
  SamplerCustomAdvanced: { input: { required: { sigmas: ["SIGMAS", {}] } }, output: ["LATENT"] },
  SaveLatent: { output_node: true, input: { required: { samples: ["LATENT", {}], filename_prefix: ["STRING", {}] } } },
}, null);

async function previewSteps(source, steps, job, range, { custom = false } = {}) {
  const graph = {
    unusedLoader: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: unknown } },
    unusedSampler: { class_type: "KSampler", inputs: { model: ["unusedLoader", 0], steps: 40, seed: 5 } },
    loader: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: source } },
    ...(custom ? {
      scheduler: { class_type: "BasicScheduler", inputs: { model: ["loader", 0], steps } },
      sample: { class_type: "SamplerCustomAdvanced", inputs: { sigmas: ["scheduler", 0] } },
    } : { sample: { class_type: "KSampler", inputs: { model: ["loader", 0], steps, seed: 1 } } }),
    output: { class_type: "SaveLatent", inputs: { samples: ["sample", 0], filename_prefix: "image" } },
    unusedOutput: { class_type: "SaveLatent", inputs: { samples: ["unusedSampler", 0], filename_prefix: "unused" } },
  };
  let target, plan;
  const { editor, context, timers } = editorRig({ plan: input => {
    plan = planCohort({ ...input, targets: [target], includeBurn: true });
    return Promise.resolve(plan);
  } });
  try {
    const catalogue = { context, ...parameterCatalogue(graph, schema),
      nodes: Object.entries(graph).map(([id, node]) => ({ id, type: node.class_type, outputs: schema.outputs.get(node.class_type) ?? null })),
      outputNamingTargets: ["output", "unusedOutput"].map(nodeId => ({ nodeId })),
    };
    target = { filename: "image.png", host: "fake", graph, catalogue, schema };
    editor.installCatalogue(catalogue);
    editor.setEnabled(modelId, true);
    editor.edit("enums", modelId, "picks", [job]);
    if (range) {
      const id = custom ? "scheduler.steps" : "sample.steps";
      editor.setEnabled(id, true);
      editor.edit("numeric", id, "mode", "range");
      editor.range(id, { min: String(range[0]), max: String(range[1]) });
      editor.edit("numeric", id, "rawIncrement", "1");
    }
    const timer = timers.findLast(timer => timer.active && timer.ms === 150);
    assert(timer, "the edited recipe schedules a plan");
    timer.active = false;
    await timer.callback();
    const preview = editor.preview();
    assertEquals(plan.map(p => p.problem?.message ?? null), [null]);
    assert(editor.canRun(), "step evidence must never change Run admission");
    return { preview, status: runStatus({ preview }) };
  } finally { editor.dispose(); }
}

Deno.test("step warning: reads each final model and sampler steps in the producing branch", async () => {
  const { preview, status } = await previewSteps(full, 8, turbo, [12, 13]);
  const text = `${turbo} is intended for 8 steps; this job runs 13 steps.`;
  assertEquals(preview.n, 2);
  assertEquals(preview.stepWarning, { count: 1, text });
  assertEquals(status.warnings, [{ text, red: false }]);
  assert(status.fullText.includes(text));
  assertEquals(runStatus({ preview: { ...preview, burn: { text: "Results may come out burnt.", red: 1 } } }).warnings,
    [{ text: "Results may come out burnt.", red: true }, { text, red: false }]);
});

Deno.test("step warning: full model at a fast source's cutoff warns, higher steps clear it", async () => {
  const { preview } = await previewSteps(schnell, 6, full, null, { custom: true });
  assertEquals(preview.stepWarning, { count: 1,
    text: `${full} replaces the 4-step checkpoint ${schnell}; this job still runs 6 steps.` });
  assertEquals((await previewSteps(schnell, 6, full, [7, 7], { custom: true })).preview.stepWarning, undefined);
});

Deno.test("step warning: precision alone and unsourced fast models stay silent; a step edit still warns", async () => {
  assertEquals((await previewSteps(quantized, 25, turbo)).preview.stepWarning, undefined);
  assertEquals((await previewSteps(full, 25, unknown)).preview.stepWarning, undefined);
  assertEquals((await previewSteps(quantized, 8, turbo, [25, 25])).preview.stepWarning?.count, 1);
  assertEquals((await previewSteps(full, 7, tagged, [8, 8])).preview.stepWarning?.text,
    `${tagged} is intended for 5 steps; this job runs 8 steps.`);
});
