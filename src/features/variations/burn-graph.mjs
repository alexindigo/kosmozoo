import { basename } from "../../extractor.mjs";
import { paramId } from "../../parameters.mjs";
import { dependencyClosure } from "../../graph.mjs";

export function exactBurnSeed(value) {
  if (typeof value === "bigint" || Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" && /^[+-]?\d+$/.test(value) ? String(BigInt(value)) : null;
}

const graphNodes = graph => graph && typeof graph === "object" && !Array.isArray(graph)
  ? Object.entries(graph).filter(([, node]) => node && typeof node === "object") : [];
const samplerNodes = nodes => [
  ...nodes.filter(([, node]) => node.class_type === "KSampler"),
  ...nodes.filter(([, node]) => {
    const type = String(node.class_type ?? "").toLowerCase();
    return node.class_type === "KSamplerAdvanced" ||
      node.class_type !== "KSampler" && type.includes("sampler") && !type.includes("select") && typeof node.inputs?.steps === "number" && node.inputs?.seed != null;
  }),
];
const seedRoots = (nodes, samplers = samplerNodes(nodes)) => samplers.map(entry => [entry, entry[1].class_type === "KSamplerAdvanced" ? "noise_seed" : "seed"])
  .concat(nodes.filter(([, node]) => String(node.class_type ?? "").toLowerCase().includes("randomnoise")).map(entry => [entry, "noise_seed"]));
const followedSeed = (graph, value) => {
  const id = String(value[0]);
  return Object.hasOwn(graph, id) && graph[id] ? [id, graph[id]] : null;
};

export function samplerSeedParameters(graph, outputIds = null, acceptEdge) {
  const kept = outputIds === null ? null : dependencyClosure(graph, outputIds, acceptEdge);
  const carriers = new Map();
  for (const [entry, rootKey] of seedRoots(graphNodes(graph))) {
    if (kept && !kept.has(entry[0])) continue;
    const value = entry[1].inputs?.[rootKey];
    const linked = Array.isArray(value) && value.length;
    const carrier = linked ? followedSeed(graph, value) : entry, key = linked ? "seed" : rootKey;
    if (!carrier || exactBurnSeed(carrier[1].inputs?.[key]) === null) continue;
    const nodeId = carrier[0], id = paramId(nodeId, key);
    if (!carriers.has(id)) carriers.set(id, { id, nodeId, key, overrides: [id] });
    const rootId = paramId(entry[0], rootKey), overrides = carriers.get(id).overrides;
    if (!overrides.includes(rootId)) overrides.push(rootId);
  }
  return [...carriers.values()];
}

// Same carrier discovery as the display extractor, but never read seeds from
// its rounded projection. Discover once, then overlay admitted assignments.
export function burnGraphReader(graph, outputIds = null, acceptEdge) {
  const kept = outputIds === null ? null : dependencyClosure(graph, outputIds, acceptEdge);
  const nodes = graphNodes(graph).filter(([id]) => !kept || kept.has(id));
  const first = bit => nodes.find(([, node]) => String(node.class_type ?? "").toLowerCase().includes(bit));
  const unet = first("unetloader"), checkpoint = first("checkpointloader");
  const samplers = samplerNodes(nodes), roots = [...seedRoots(nodes, samplers), [first("seed"), "seed"]];
  const input = (entry, key, assigned) => {
    if (!entry) return null;
    const [id, node] = entry;
    const parameter = assigned && id ? paramId(id, key) : null;
    return parameter && Object.hasOwn(assigned, parameter) ? assigned[parameter] : node.inputs?.[key];
  };
  const seedInput = (entry, key, assigned) => {
    const value = input(entry, key, assigned);
    // Follow the same one-hop link as the extractor's followSeed. A link may
    // itself be a compiled choice, or the linked seed may have a numeric axis.
    if (Array.isArray(value) && value.length) {
      return exactBurnSeed(input(followedSeed(graph, value), "seed", assigned));
    }
    return exactBurnSeed(value);
  };
  const modelName = assigned => {
    const model = input(unet, "unet_name", assigned), fallback = input(checkpoint, "ckpt_name", assigned);
    return basename((typeof model === "string" || typeof model === "number") && model ||
      (typeof fallback === "string" || typeof fallback === "number") && fallback || null) || null;
  };
  const read = assigned => {
    let seed = null;
    for (const [entry, key] of roots) if ((seed = seedInput(entry, key, assigned)) !== null) break;
    return { model: modelName(assigned), seed };
  };
  // Custom sampler graphs carry the steps on a scheduler instead.
  read.stepSettings = () => {
    const steps = input(samplers[0] ?? first("scheduler"), "steps");
    return { model: modelName(), steps: Number.isSafeInteger(steps) && steps > 0 ? steps : null };
  };
  return read;
}
