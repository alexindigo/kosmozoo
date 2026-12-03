// Pure filename evidence shared by destination matching and step warnings.
const MODEL_EXTENSION = /\.(?:safetensors|ckpt|pt|pth|bin|gguf|sft)$/i;
const PRECISION = /^(?:int8|convrot|bf16|fp16|fp32|fp8|e4m3fn|e5m2|nf4)$/;
// Remove multi-part GGUF quant tags as units; a bare "k" or "m" is not a tag.
const GGUF_QUANT = /(^|[_.\s-])(?:q\d{1,2}(?:[_.\s-]+(?:k(?:[_.\s-]+[smlx])?|[01]))?|iq\d{1,2}[_.\s-]+(?:xxs|xs|s|m|nl)|tq[12][_.\s-]+0)(?=$|[_.\s-])/g;
const STEP_TAG = /\b(\d+)\s*steps?\b/g;
const FAST_TAG = /\b(?:turbo|lightning|schnell|distill|distilled|hyper|lcm)\b/;

export function isModelFile(value) {
  return typeof value === "string" && MODEL_EXTENSION.test(value);
}

export function modelIdentity(value) {
  if (typeof value !== "string") return "";
  return value.split(/[\\/]/).at(-1).replace(MODEL_EXTENSION, "").toLowerCase()
    .replace(GGUF_QUANT, " ").split(/[_.\s-]+/).filter(token => token && !PRECISION.test(token))
    .join(" ").replace(STEP_TAG, "$1step");
}

export function areModelCounterparts(a, b) {
  const identity = modelIdentity(a);
  return !!identity && identity === modelIdentity(b);
}

export function modelVariant(value) {
  const identity = modelIdentity(value);
  // An explicit Nstep/N-step/N_steps tag declares the count in the filename.
  const stepTag = /\b(\d+)step\b/.exec(identity);
  const explicit = Number(stepTag?.[1]);
  let intendedSteps = null;
  if (Number.isSafeInteger(explicit) && explicit > 0) intendedSteps = explicit;
  // Official Qwen-Image-2.1-Turbo model card: 8 inference steps.
  else if (/^qwen image 2 1 turbo\b/.test(identity)) intendedSteps = 8;
  // Black Forest Labs' FLUX.1-schnell model card: 4 inference steps.
  else if (/\bschnell\b/.test(identity)) intendedSteps = 4;
  return { fast: intendedSteps !== null || FAST_TAG.test(identity), intendedSteps };
}
