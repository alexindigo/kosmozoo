import { parameterCurrent, stringifyExactJson } from "/shared/parameters.mjs";
import { validateEditorValue } from "/shared/features/variations/compile.mjs";
import { variationProblem, problemTextWithin } from "/shared/features/variations/problems.mjs";

// Presentation over the complete catalogue, never a supported-input registry.
export const parameterInputName = row => row.contract?.display?.display_name || row.input || row.key;
export const parameterNodeTitle = row => row.title ?? row.type ?? "Node";
export const parameterNodeName = row => `${parameterNodeTitle(row)} #${row.nodeIds?.[0] ?? row.id}`;
export const parameterName = row => `${parameterNodeName(row)}: ${parameterInputName(row)}`;
export const parameterContext = row => row.valueKind === "connection"
  ? `Node ${parameterCurrent(row)[0]}, output ${parameterCurrent(row)[1]}`
  : row.domain === "images" ? `${row.current} (${row.currentRoot ?? "input"})`
  : typeof parameterCurrent(row) === "string" ? parameterCurrent(row) : stringifyExactJson(parameterCurrent(row));

// One wording for a destination conflict, in catalogue cards and editor cards.
const valueText = value => typeof value === "string" ? value : stringifyExactJson(value);
export const conflictValue = valueText;
export function conflictReason(conflict, scope) {
  const alternative = conflict.model && !conflict.suggestions.some(choice => choice.counterpart)
    ? `No equivalent model on ${conflict.host}, choose one` : null;
  const problem = variationProblem(conflict.kind === "node" ? "destination-missing" : "destination-value", {
    phase: "destination", destination: conflict.host, parameter: conflict.parameter, target: conflict.target,
    names: [conflict.type], value: conflict.current, numbers: { options: conflict.choices?.length } });
  const { text, hint } = problemTextWithin(problem, scope);
  if (!alternative) return { text, hint };
  const presented = { ...problem, statement: alternative, action: "" };
  return { text: scope?.parameter?.id === conflict.parameter?.id ? problemTextWithin(presented, scope).text : alternative, hint };
}

export const rowProblemScope = (row, cohort) => ({ parameter: row, targets: cohort });

const section = row => row.conflict ? "Conflicts" : row.domain === "images" || row.contract?.resource?.media === "image" ? "Images"
  : row.domain === "texts" ? "Text" : row.domain === "numeric" || row.domain === "enums" ? "Adjustments" : "Other inputs";
const priority = row => /denoise|strength/i.test(row.input ?? row.key) ? 0
  : /steps|cfg|guidance|sampler|scheduler|seed/i.test(row.input ?? row.key) ? 1 : 2;

export function cataloguePresentation(rows) {
  return ["Conflicts", "Images", "Text", "Adjustments", "Other inputs"].map(name => {
    const nodes = new Map();
    for (const row of rows.filter(row => section(row) === name).sort((a, b) => priority(a) - priority(b))) {
      const id = row.nodeIds?.[0] ?? row.id;
      if (!nodes.has(id)) nodes.set(id, { id, label: parameterNodeName(row), ids: [] });
      nodes.get(id).ids.push(row.id);
    }
    return { name, nodes: [...nodes.values()] };
  }).filter(group => group.nodes.length);
}

export function matchesFieldFilter(row, filter) {
  const query = filter.trim().toLowerCase();
  const identity = [parameterName(row), row.displayName, row.label, row.id, row.type,
    `${row.type}.${row.input ?? row.key}`, ...(row.aliases ?? [])].join(" ").toLowerCase();
  return !query || identity.includes(query);
}

export function connectionPresentation(parameter, nodes) {
  return nodes.map(node => ({ ...node, label: `${node.title ?? node.type} #${node.id}`,
    outputs: node.outputs === null ? null : (node.outputs ?? []).flatMap((port, slot) => {
      try { validateEditorValue(parameter, [node.id, slot], nodes); }
      catch { return []; }
      return [{ slot: String(slot), label: `${port.name ?? port.type ?? "Output"} (${slot})` }];
    }) })).filter(node => node.outputs === null || node.outputs.length);
}
export function connectionProblem(parameter, nodes) {
  return connectionPresentation(parameter, nodes).length ? null : variationProblem("connection-empty", { severity: "warning", phase: "edit",
    parameter: { id: parameter.id, label: parameter.label }, expected: parameter.contract?.type ?? parameter.schema?.type,
    numbers: { nodes: nodes.length } });
}
