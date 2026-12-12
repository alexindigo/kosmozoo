// Framework-free typed assignment boundary. Editor adapters and Run share data
// semantics; graph.mjs alone owns connection/wrapper interpretation.
import { cloneJsonValue, sameJsonValue, stringifyExactJson, parameterIndex, parameterContract } from "../../parameters.mjs";
import { assignmentValue, inputDeclaration, validateGraphLinks } from "../../graph.mjs";
import { variationProblem, problemError } from "./problems.mjs";
import { graphCompatibility, literalIssue } from "./graph-compatibility.mjs";
const invalid = (code, parameter, context = {}) => problemError(variationProblem(code, { phase: "compile", parameter: { id: parameter.id, label: parameter.label ?? parameter.id }, ...context }));
function graphProblem(error) {
  if (!error.issue) throw error;
  const { id, key, ...context } = error.issue;
  throw invalid("graph-link", { id: `${id}.${key}` }, { ...context, detail: error.message });
}

export function compileValue(parameter, value) {
  const exact = cloneJsonValue(value);
  // Reject already rounded numbers before they can become proof or tokens.
  stringifyExactJson(exact);
  return cloneJsonValue(assignmentValue(parameter, exact));
}

export function compileDiscreteAxes(imageParams, parameters, nodes = null, { deferValidation = false } = {}) {
  const index = parameterIndex(parameters);
  return Object.fromEntries(Object.entries(imageParams).map(([id, axis]) => {
    if (!axis.enabled) return [id, axis];
    const parameter = index.get(id);
    if (!parameter) throw invalid("parameter-missing", { id });
    const values = [];
    // Normalize the whole assignment first, then preserve its first occurrence.
    // The generic tuple kernel consumes this sequence without changing multiplicity.
    for (const candidate of cloneJsonValue(axis.values)) {
      let value;
      if (deferValidation) {
        try { value = compileValue(parameter, candidate); }
        catch { value = candidate; } // Preserve the original index for per-job diagnosis.
      } else value = validateEditorValue(parameter, candidate, nodes);
      if (!values.some(prior => sameJsonValue(prior, value))) values.push(value);
    }
    return [id, { ...axis, values }];
  }));
}

// The editor checks only facts supplied by the shared catalogue/port schema.
// Final graph validation remains authoritative; unknown Python rules stay unknown.
export function validateEditorValue(parameter, candidate, nodes = null) {
  let value;
  try { value = compileValue(parameter, candidate); }
  catch (error) { throw invalid("value-encoding", parameter, { value: candidate, expected: parameterContract(parameter).type, detail: error.message }); }
  const nodeId = parameter.nodeIds[0];
  const schema = { declarations: new Map(parameter.schema?.status === "known" ? [[`${parameter.type}.${parameter.key}`, parameter.schema]] : []),
    outputs: new Map((nodes ?? []).filter(node => node.outputs !== null).map(node => [node.type, node.outputs])) };
  const graph = Object.fromEntries((nodes ?? []).map(node => [node.id, { class_type: node.type, inputs: {} }]));
  graph[nodeId] = { class_type: parameter.type, inputs: { [parameter.key]: value } };
  validateParameterValue(graph, parameter, schema);
   if (nodes && parameter.valueKind === "connection") { try { validateGraphLinks(graph, schema); } catch (error) { graphProblem(error); } }
  return value;
}

export function validateParameterValue(graph, parameter, schema = {}) {
  const node = graph[parameter.nodeIds[0]], raw = node?.inputs?.[parameter.key];
  const issue = literalIssue(raw, inputDeclaration(node, parameter.key, schema));
  if (issue) {
    const { code, choices: _choices, ...context } = issue;
    throw invalid(code, parameter, context);
  }
}

// A planned transfer is a resource intent, never a literal candidate: its target
// name exists only after an actual receipt. Known non-resource inputs and
// listing-only pickers reject before any read or write; unknown stays backend-owned.
export function admitResourceTransfer(parameter) {
  const contract = parameterContract(parameter);
  if (contract.knowledge !== "known") return contract;
  if (contract.role !== "resource") throw invalid("transfer-unsupported", parameter, { detail: "accepts only its declared values, not uploaded files" });
  if (!contract.resource.upload) throw invalid("transfer-unsupported", parameter, { detail: "does not accept uploaded files" });
  return contract;
}

export function validateFinalLinks(graph, schema, link) {
  try { validateGraphLinks(graph, schema, link); } catch (error) { graphProblem(error); }
}

export function validateFinalGraph(graph, parameters, schema = {}) {
  validateFinalLinks(graph, schema);
  const conflict = graphCompatibility(graph, schema).find(fact => fact.status === "conflict");
  if (conflict) {
    const { code, choices: _choices, ...context } = conflict.issue;
    if (code === "missing-class") throw problemError(variationProblem(code, { names: [conflict.type] }));
    const parameter = parameterIndex(parameters).get(conflict.id) ?? { id: conflict.id };
    throw invalid(code, parameter, context);
  }
}
