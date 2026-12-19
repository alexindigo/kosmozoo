// The compatibility policy is pure: current declarations describe the projected
// prompt; only untouched inputs can rely on evidence from the recorded prompt.
import { inputContract, paramId, resourceReferenceProblem, sameJsonValue } from "../../parameters.mjs";
import { inputDeclaration, inputEncoding, isGraphLink } from "../../graph.mjs";
import { sameOrigin } from "../../source-origin.mjs";

// Editor admission and graph compatibility use the same literal rules. Link
// interpretation/validation remains with graph.mjs.
export function literalIssue(raw, declaration) {
  if (!declaration || isGraphLink(raw)) return null;
  const encoding = inputEncoding(raw);
  const value = encoding === "comfy-array-wrapper" || encoding === "comfy-curve-wrapper" ? raw.__value__ : raw;
  const contract = inputContract(declaration), type = contract.type;
  if (type === "INT" && !(typeof value === "bigint" || typeof value === "number" && Number.isSafeInteger(value)) ||
      type === "FLOAT" && !(typeof value === "number" && Number.isFinite(value)) ||
      type === "BOOLEAN" && typeof value !== "boolean" || type === "STRING" && typeof value !== "string") {
    return { code: "value-type", value, expected: type, actual: value === null ? "null" : typeof value };
  }
  const candidates = contract.choices?.multiselect && Array.isArray(value) ? value : [value];
  if (contract.role === "resource") {
    // A picker listing is evidence of what existed, not the accepted domain.
    for (const candidate of candidates) {
      const detail = resourceReferenceProblem(contract, candidate);
      if (detail) return { code: "resource-reference", value: candidate, detail };
    }
  } else if (contract.choices?.evidence === "closed") {
    for (const candidate of candidates) if (!contract.choices.values.some(option => sameJsonValue(option, candidate))) {
      return { code: "value-choice", value: candidate, choices: contract.choices.values, numbers: { options: contract.choices.values.length } };
    }
  }
  if (typeof value === "number" || typeof value === "bigint") for (const side of ["min", "max"]) {
    if (declaration[side] !== undefined && (side === "min" ? value < declaration.min : value > declaration.max)) {
      return { code: "value-bound", value, side, numbers: { bound: declaration[side], min: declaration.min, max: declaration.max } };
    }
  }
  return null;
}

function unchangedBranch(key, node, original, schema, declaration) {
  if (inputDeclaration(original, key, schema) !== declaration) return false;
  for (let dot = key.indexOf("."); dot !== -1; dot = key.indexOf(".", dot + 1)) {
    const selector = key.slice(0, dot);
    if (![node, original].some(candidate => inputDeclaration(candidate, selector, schema)?.type === "COMFY_DYNAMICCOMBO_V3")) continue;
    const present = Object.hasOwn(node.inputs, selector), wasPresent = Object.hasOwn(original.inputs, selector);
    if (present !== wasPresent || present && !sameJsonValue(node.inputs[selector], original.inputs[selector])) return false;
  }
  return true;
}

// Class availability belongs to the inspected destination, independent of input
// declarations and recorded provenance. Project it again for each final graph.
export function missingGraphClasses(graph, schema = {}) {
  const installed = schema.installed instanceof Set ? schema.installed : null;
  const missing = new Set(schema.missing ?? []);
  return [...new Set(Object.values(graph).map(node => String(node?.class_type ?? "")))]
    .filter(type => installed ? !installed.has(type) : missing.has(type)).sort();
}

export function allowsSameOriginRecorded(issue) {
  return !!issue && issue.code !== "value-choice";
}

export function graphCompatibility(graph, destinationSchema, provenance = {}, writes = []) {
  const { recordedGraph, origin, destination } = provenance;
  const local = sameOrigin(origin, destination), touched = new Set(writes.map(({ nodeId, key }) => paramId(nodeId, key)));
  const missing = new Set(missingGraphClasses(graph, destinationSchema));
  const facts = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    const type = String(node.class_type ?? ""), original = local && Object.hasOwn(recordedGraph ?? {}, nodeId) ? recordedGraph[nodeId] : null;
    if (missing.has(type)) {
      facts.push({ status: "conflict", nodeId, key: null, type, issue: { code: "missing-class" } });
    }
    for (const [key, value] of Object.entries(node.inputs ?? {})) {
      if (isGraphLink(value)) continue;
      const id = paramId(nodeId, key);
      const declaration = inputDeclaration(node, key, destinationSchema), issue = literalIssue(value, declaration);
      const recorded = allowsSameOriginRecorded(issue) && original && original.class_type === node.class_type && !touched.has(id) &&
        Object.hasOwn(original.inputs ?? {}, key) && sameJsonValue(value, original.inputs[key]) &&
        unchangedBranch(key, node, original, destinationSchema, declaration);
      facts.push({ status: !issue ? "ok" : recorded ? "recorded" : "conflict", nodeId, key, id, type, value, issue });
    }
  }
  return facts;
}
