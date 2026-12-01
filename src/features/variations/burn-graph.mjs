import { basename } from "../../extractor.mjs";
import { paramId } from "../../parameters.mjs";

export function exactBurnSeed(value) {
  if (typeof value === "bigint" || Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" && /^[+-]?\d+$/.test(value) ? String(BigInt(value)) : null;
}

// Same carrier discovery as the display extractor, but never read seeds from
// its rounded projection. Discover once, then overlay admitted assignments.
export function burnGraphReader(graph) {
  const nodes = graph && typeof graph === "object" && !Array.isArray(graph)
    ? Object.entries(graph).filter(([, node]) => node && typeof node === "object") : [];
  const first = bit => nodes.find(([, node]) => String(node.class_type ?? "").toLowerCase().includes(bit));
  const sampler = nodes.find(([, node]) => node.class_type === "KSampler") ?? nodes.find(([, node]) => {
    const type = String(node.class_type ?? "").toLowerCase();
    return type.includes("sampler") && !type.includes("select") && typeof node.inputs?.steps === "number" && node.inputs?.seed != null;
  });
  const unet = first("unetloader"), checkpoint = first("checkpointloader");
  const noise = first("randomnoise"), seedNode = first("seed");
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
      const id = String(value[0]);
      return graph && Object.hasOwn(graph, id) && graph[id] ? exactBurnSeed(input([id, graph[id]], "seed", assigned)) : null;
    }
    return exactBurnSeed(value);
  };
  return assigned => {
    const model = input(unet, "unet_name", assigned), fallback = input(checkpoint, "ckpt_name", assigned);
    return {
      model: basename((typeof model === "string" || typeof model === "number") && model ||
        (typeof fallback === "string" || typeof fallback === "number") && fallback || null) || null,
      seed: seedInput(sampler, "seed", assigned) ?? seedInput(noise, "noise_seed", assigned) ?? seedInput(seedNode, "seed", assigned),
    };
  };
}
