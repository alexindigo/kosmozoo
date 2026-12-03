// Engine-only: exact seed bounds and unbiased CSPRNG draws. Preview uses bounds,
// never the draw. One value can be shared only across intersecting domains.
import { inputDeclaration } from "../../graph.mjs";
import { samplerSeedParameters } from "./burn-graph.mjs";
import { validateParameterValue } from "./compile.mjs";
import { graphEditImpact, mutateGraph } from "./graph-edits.mjs";
import { findProducingOutputNode } from "./inspection.mjs";
import { hasSeedOverride } from "./recipe-model.mjs";

export function intersectSeedBounds(a, b) {
  if (!a || !b) return a ?? b;
  const min = a.min > b.min ? a.min : b.min, max = a.max < b.max ? a.max : b.max;
  return { min, max };
}

export function seedResolver({ mode, recipe, graph, schema = {}, filename, catalogue, ranges, imageParams, transfers }) {
  if (mode === "keep" || !graph) return null;
  const parameters = catalogue.parameters, rangeIds = new Set(Object.keys(ranges));
  const axes = new Set([...rangeIds, ...Object.keys(imageParams).filter(id => imageParams[id].enabled)]);
  const { changed, dynamic, canChangeEdges } = graphEditImpact(graph, parameters, schema, axes);
  const varying = canChangeEdges || dynamic.size > 0 || [...changed].some(([id, keys]) =>
    keys.has("seed") || keys.has("noise_seed") || keys.has("steps") && graph[id]?.class_type !== "KSampler");
  const producing = findProducingOutputNode(graph, filename, schema.outputClasses ?? new Set());
  const outputs = producing ? [producing.id] : catalogue.outputNamingTargets?.map(({ nodeId }) => nodeId) ?? null;
  const discover = final => {
    // Naming replaces these prefixes with strings. Pruning only drops outputs
    // outside the selected closure, so this also works before naming runs.
    const named = new Set(outputs?.map(id => final[id]));
    const carriers = samplerSeedParameters(final, outputs, (node, key) => key !== "filename_prefix" || !named.has(node));
    return hasSeedOverride(recipe, { seedParameters: carriers }) ? [] : carriers;
  };
  const resolve = (final, carriers = discover(final)) => {
    if (!carriers.length) return null;
    let bounds = null;
    for (const { nodeId, key } of carriers) {
      const { min = 0n, max = (1n << 64n) - 1n } = inputDeclaration(final[nodeId], key, schema) ?? {};
      bounds = intersectSeedBounds(bounds, { min: BigInt(min), max: BigInt(max) });
    }
    return { carriers, bounds };
  };
  const original = discover(graph);
  const stable = varying ? null : resolve(graph, original);
  if (!varying && !stable) return null;
  return {
    mode, randomizesCurrent: original.length > 0, varying,
    resolve: varying ? resolve : () => stable,
    afterEdits(permutation) {
      if (!varying) return stable;
      // Unresolved uploads are counting identities, not input assignments.
      const edits = Object.fromEntries(Object.entries(permutation).filter(([id, value]) => !Object.hasOwn(transfers, id) || typeof value === "string"));
      let final;
      try { final = mutateGraph(graph, edits, parameters, schema.dynamicCombos, { rangeIds }).graph; }
      catch { return null; } // No final graph; execution owns this job's mutation failure.
      return resolve(final);
    },
  };
}

export function writeRandomSeed(graph, resolver, runSeed, schema) {
  const job = resolver?.resolve(graph);
  if (!job) return undefined;
  const { carriers, bounds } = job;
  const seed = resolver.mode === "per-job" ? drawSeed(bounds) : runSeed === undefined ? undefined : BigInt(runSeed);
  if (seed === undefined || seed < bounds.min || seed > bounds.max) throw new Error("Recorded run seed is outside the declared sampler seed range");
  for (const { id, nodeId, key } of carriers) {
    // This writer sees the actual carrier, including newly active inputs that
    // have no original descriptor. Writing an exact integer leaves links alone.
    graph[nodeId].inputs[key] = seed;
    validateParameterValue(graph, { id, nodeIds: [nodeId], key }, schema);
  }
  return seed;
}

export function drawSeed({ min, max }) {
  if (min > max) throw new Error("Sampler seed inputs have no common integer range");
  const total = max - min + 1n;
  if (total === 1n) return min;
  const bits = (total - 1n).toString(2).length;
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  const mask = 255 >>> (bytes.length * 8 - bits);
  for (;;) {
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
    bytes[0] &= mask;
    let candidate = 0n;
    for (const byte of bytes) candidate = (candidate << 8n) | BigInt(byte);
    if (candidate < total) return min + candidate;
  }
}
