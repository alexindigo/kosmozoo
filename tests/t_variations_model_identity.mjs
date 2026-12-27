import { assertEquals } from "jsr:@std/assert";
import { areModelCounterparts, isModelFile, modelIdentity, modelVariant } from "../src/features/variations/model-identity.mjs";

Deno.test("model identity: removes precision and format, not model variants", () => {
  const pairs = [
    ["models/QWEN_image_2.1_int8_convrot.safetensors", "qwen-image-2.1-bf16.safetensors"],
    ["qwen3vl_8b_int8_convrot.safetensors", "qwen3vl 8b bf16.sft"],
    ["qwen3.5_9b_qwen_image_2.1_pe_i2i.int8_convrot.safetensors", "qwen3.5_9b_qwen_image_2.1_pe_i2i_bf16.safetensors"],
    ["loader\\synthetic-v2-Q4_K_M.gguf", "synthetic.v2.Q8_0.gguf"],
    ["synthetic_fp8_e4m3fn.safetensors", "synthetic-fp8-e5m2.safetensors"],
    ["synthetic-8step-fp32.bin", "synthetic_8_steps_nf4.pth"],
  ];
  for (const [a, b] of pairs) assertEquals(areModelCounterparts(a, b), true, `${a} / ${b}`);
  for (const variant of ["turbo", "lightning", "schnell", "distill", "distilled", "hyper", "lcm", "8-step"]) {
    assertEquals(areModelCounterparts("qwen-image-2.1-bf16.safetensors", `qwen-image-2.1-${variant}-bf16.safetensors`), false);
  }
  assertEquals(areModelCounterparts("synthetic-4-step.ckpt", "synthetic-8step.ckpt"), false);
  assertEquals(areModelCounterparts("fp16.safetensors", "int8.gguf"), false);
  assertEquals(modelIdentity("synthetic-fp8ish_v2.1.pt"), "synthetic fp8ish v2 1");
  assertEquals(modelIdentity("synthetic_v2.1"), "synthetic v2 1", "version is not an extension");
});

Deno.test("model identity: declares files by extension and only documented steps", () => {
  for (const ext of ["safetensors", "ckpt", "pt", "pth", "bin", "gguf", "sft"]) assertEquals(isModelFile(`model.${ext.toUpperCase()}`), true);
  for (const name of [null, "model", "model.safetensors.png", "model.pt/"]) assertEquals(isModelFile(name), false);
  assertEquals(modelVariant("qwen_image_2.1_turbo_bf16.safetensors"), { fast: true, intendedSteps: 8 });
  assertEquals(modelVariant("qwen_image_2.2_turbo_bf16.safetensors"), { fast: true, intendedSteps: null });
  assertEquals(modelVariant("flux1-schnell-fp16.safetensors"), { fast: true, intendedSteps: 4 });
  for (const name of ["12step", "12-step", "12_steps"]) assertEquals(modelVariant(`synthetic-${name}.ckpt`), { fast: true, intendedSteps: 12 });
  assertEquals(modelVariant("synthetic-lightning.ckpt"), { fast: true, intendedSteps: null });
  assertEquals(modelVariant("synthetic-fp16.ckpt"), { fast: false, intendedSteps: null });
});
