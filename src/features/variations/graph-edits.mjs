import { dependencyClosure, isGraphLink } from "../../graph.mjs";
import { cloneJsonValue, paramId, parameterIndex } from "../../parameters.mjs";
import { compileValue } from "./compile.mjs";
import { parameterCatalogue } from "./inspection.mjs";
import { problemError, variationProblem } from "./problems.mjs";

export const INPUT_SCALE_CLASS = "ImageScaleToMaxDimension";
const INPUT_SCALE_SIZE = 1024;

export const inputScalingEnabled = settings => settings?.down === true || settings?.up === true;
export const inputScalingClasses = settings => inputScalingEnabled(settings) ? [INPUT_SCALE_CLASS] : [];

function scaledEdge(shorter, longer) {
  // Match the Comfy node's Python round(), including ties to even.
  const value = (shorter / longer) * INPUT_SCALE_SIZE, floor = Math.floor(value);
  return value - floor === 0.5 ? floor + floor % 2 : Math.round(value);
}

// Dimensions are keyed by the image value in this graph, not by a catalogue
// parameter: overrides may change the value and consumers may change edges.
export function planInputScaling(graph, inputDims, { down, up }, schema) {
  const insertions = [], skips = [];
  if (!down && !up) return { insertions, skips };
  const loads = new Map(Object.entries(graph).filter(([, node]) => node.class_type === "LoadImage")
    .map(([id]) => [id, { consumers: [], masked: false }]));
  for (const [id, node] of Object.entries(graph)) for (const [key, value] of Object.entries(node.inputs ?? {})) {
    if (!isGraphLink(value)) continue;
    const load = loads.get(String(value[0]));
    if (!load) continue;
    if (value[1] === 0) load.consumers.push({ nodeId: id, key });
    if (value[1] === 1) load.masked = true;
  }
  for (const [nodeId, { consumers, masked }] of loads) {
    if (!consumers.length && !masked) continue;
    const image = graph[nodeId].inputs?.image;
    const { width, height } = inputDims.get(image) ?? {};
    const known = Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0;
    const edge = Math.max(width, height);
    if (known && !(edge > INPUT_SCALE_SIZE && down || edge < INPUT_SCALE_SIZE && up)) continue;
    const reason = !known ? "dimensions-unknown" : masked ? "mask-consumed"
      : !schema?.installed?.has(INPUT_SCALE_CLASS) ? "node-unavailable" : null;
    if (reason) skips.push({ nodeId, image, reason });
    else insertions.push({ nodeId, image, consumers, original: { width, height },
      target: { width: scaledEdge(width, edge), height: scaledEdge(height, edge) } });
  }
  return { insertions, skips };
}

function insertInputScaling(graph, insertions) {
  let next = 1;
  for (const { nodeId, consumers } of insertions) {
    let id;
    do { id = `kz-input-scale-${next++}`; } while (Object.hasOwn(graph, id));
    graph[id] = { class_type: INPUT_SCALE_CLASS, inputs: { image: [nodeId, 0], upscale_method: "lanczos", largest_size: INPUT_SCALE_SIZE } };
    for (const consumer of consumers) graph[consumer.nodeId].inputs[consumer.key] = [id, 0];
  }
}

// Used by the validator and seed resolver to reuse facts when edits cannot
// change them. The mutation below still owns the actual assignments.
export function graphEditImpact(graph, parameters, schema, axes) {
  const changed = new Map(), dynamic = new Set();
  const combos = [...schema.dynamicCombos?.keys() ?? []];
  let canChangeEdges = false;
  for (const p of parameters) if (axes.has(p.id)) for (const id of p.nodeIds) {
    if (!changed.has(id)) changed.set(id, new Set());
    changed.get(id).add(p.key);
    if (combos.some(name => name.startsWith(`${graph[id]?.class_type}.`))) dynamic.add(id);
    canChangeEdges ||= p.valueKind === "connection" || isGraphLink(graph[id]?.inputs?.[p.key]);
  }
  return { changed, dynamic, canChangeEdges };
}

export function mutateGraph(graph, permutation, params, dynamicCombos = null, { rangeIds = null, inputScaling = null } = {}) {
  const clone = cloneJsonValue(graph);
  const byId = parameterIndex(params ?? parameterCatalogue(clone).params);
  // Prepare branch switches before explicit scalar writes, independent of axis
  // order. An inactive child cannot be reintroduced by a later assignment.
  for (const [nodeId, node] of Object.entries(clone)) {
    const type = String(node.class_type ?? ""), inputs = node.inputs;
    if (!inputs) continue;
    const selections = new Map(Object.entries(permutation).flatMap(([id, value]) => {
      const p = byId.get(id);
      return p?.nodeIds.includes(nodeId) ? [[p.key, value]] : [];
    }));
    const prepare = combos => {
      for (const [name, options] of combos ?? []) {
        if (!name.startsWith(type + ".")) continue;
        const key = name.slice(type.length + 1);
        if (!Object.hasOwn(inputs, key)) continue;
        const value = selections.has(key) ? selections.get(key) : inputs[key], branch = options.get(value);
        if (selections.has(key) && !branch) throw problemError(variationProblem("dynamic-option", { phase: "mutation", parameter: { id: paramId(nodeId, key) }, node: nodeId, value }));
        if (!branch) continue;
        if (!Object.is(inputs[key], value)) {
          for (const child of Object.keys(inputs)) if (child.startsWith(key + ".")) delete inputs[child];
          for (const [child, value] of branch.defaults) {
            if (value === undefined) throw problemError(variationProblem("dynamic-default", { phase: "mutation", parameter: { id: paramId(nodeId, key) }, child: `${nodeId}.${child.slice(type.length + 1)}`, value: selections.get(key) }));
            inputs[child.slice(type.length + 1)] = cloneJsonValue(value);
          }
        }
        prepare(branch.dynamicCombos);
      }
    };
    prepare(dynamicCombos);
  }
  const applied = [], writes = [];
  for (const [id, value] of Object.entries(permutation)) {
    const p = byId.get(id);
    if (!p) continue;
    const v = compileValue(p, p.integer && typeof value === "number" && (rangeIds === null || rangeIds.has(id)) ? Math.round(value) : value);
    for (const nodeId of p.nodeIds) {
      const node = clone[nodeId];
      if (!node?.inputs || !Object.hasOwn(node.inputs, p.key)) continue;
      node.inputs[p.key] = cloneJsonValue(v);
      writes.push({ id, nodeId, key: p.key, value: cloneJsonValue(v) });
    }
    if (writes.some(write => write.id === id)) applied.push(id);
  }
  if (!inputScaling) return { graph: clone, applied, writes };
  const { dims, toggles, schema, roots, previewImages, projectInsertions } = inputScaling;
  const live = roots && new Set(roots.flatMap(id => [...dependencyClosure(clone, id)]));
  // Preview transfer identities are only dimension-lookup keys, not writes.
  const projection = Object.fromEntries(Object.entries(clone).filter(([id]) => !live || live.has(id)).map(([id, node]) =>
    [id, previewImages?.has(id) ? { ...node, inputs: { ...node.inputs, image: previewImages.get(id) } } : node]));
  const scaling = planInputScaling(projection, dims, toggles, schema);
  if (!previewImages || projectInsertions) insertInputScaling(clone, scaling.insertions);
  return { graph: clone, applied, writes, inputScaling: scaling };
}
