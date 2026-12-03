import { isGraphLink } from "../../graph.mjs";
import { cloneJsonValue, paramId, parameterIndex } from "../../parameters.mjs";
import { compileValue } from "./compile.mjs";
import { parameterCatalogue } from "./inspection.mjs";
import { problemError, variationProblem } from "./problems.mjs";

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

export function mutateGraph(graph, permutation, params, dynamicCombos = null, { rangeIds = null } = {}) {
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
  return { graph: clone, applied, writes };
}
