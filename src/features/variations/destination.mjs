// The Run destination is a ComfyUI source chosen independently of where the
// target image came from. Its own object_info is the authority for what can run
// there; the workflow and images come from the target (or its saved archive).
import { sameOrigin, validOrigin } from "../../source-origin.mjs";
import { parameterContract, stringifyExactJson } from "../../parameters.mjs";
import { inspectSource, projectInspection } from "./inspection.mjs";
import { isModelFile, modelIdentity } from "./model-identity.mjs";
import { variationProblem } from "./problems.mjs";
import { graphCompatibility } from "./graph-compatibility.mjs";
import { recordedNotice } from "./job-projection.mjs";

const CHANNELS = ["params", "stringParams", "enumParams", "textParams", "parameters"];
const text = value => typeof value === "string" ? value : stringifyExactJson(value);

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const kept = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[b.length];
}

// Up to `limit` destination choices that read most like the missing value.
// Folders and extensions are noise for model files; weak matches are omitted.
export function closestChoices(current, values, limit = 3) {
  return rankedChoices(current, values, false, limit).map(entry => entry.value);
}

function rankedChoices(current, values, model, limit = 3) {
  const key = value => text(value).toLowerCase().split(/[\\/]/).at(-1).replace(/\.[a-z0-9]{2,12}$/, "").slice(0, 160);
  const wanted = key(current);
  if (!wanted) return [];
  const identity = model ? modelIdentity(current) : "";
  return values.map(value => {
    const candidate = key(value);
    const counterpart = !!identity && identity === modelIdentity(value);
    return { value, counterpart, score: 1 - distance(wanted, candidate) / Math.max(wanted.length, candidate.length, 1) };
  }).filter(entry => entry.counterpart || entry.score >= 0.4)
    .sort((a, b) => Number(b.counterpart) - Number(a.counterpart) || b.score - a.score || text(a.value).localeCompare(text(b.value)))
    .slice(0, limit);
}

// Conflicts are evidence-based: a class the host does not list, or a value
// outside a closed list the host declares. Unknown/custom inputs stay unflagged.
export function destinationConflicts(parameters, facts) {
  const blocked = facts.filter(fact => fact.status === "conflict"), conflicts = {};
  for (const parameter of parameters) {
    const matches = blocked.filter(fact => parameter.nodeIds.includes(fact.nodeId));
    const missing = matches.find(fact => fact.issue.code === "missing-class");
    if (missing) { conflicts[parameter.id] = { kind: "node", type: missing.type }; continue; }
    const choice = matches.find(fact => fact.key === parameter.key && fact.issue.code === "value-choice");
    if (!choice) continue; // Non-choice conflicts are reported by tuple admission, not as picker suggestions.
    const { value: current, choices } = choice.issue;
    const model = choices.length > 0 && choices.every(isModelFile);
    const suggestions = model ? rankedChoices(current, choices, true).map(({ value, counterpart }) => ({ value, counterpart }))
      : closestChoices(current, choices);
    conflicts[parameter.id] = { kind: "value", current, choices, ...(model ? { model } : {}), suggestions };
  }
  return conflicts;
}

// A recorded input without a usable declaration is unchecked, not incompatible.
// Keep that evidence separate from known conflicts and never make it a Run gate.
export function destinationUnchecked(parameters, conflicts = {}) {
  return parameters.filter(parameter => !Object.hasOwn(conflicts, parameter.id) && parameterContract(parameter).knowledge !== "known")
    .map(parameter => parameter.id);
}

// Classes the destination lacks that the image's own source has. When the
// source cannot be inspected, everything the destination lacks counts.
export async function destinationMissing(app, { graph, hash, name, originContext, inspected }) {
  const missing = inspected.missing ?? [];
  if (!missing.length || !originContext) return missing;
  const origin = await inspectSource(app, originContext.origin.source, name, originContext, { graph, hash });
  return origin.error || !origin.installed ? missing : missing.filter(type => origin.installed.has(type));
}

// Catalogue of the target's workflow as the destination sees it. Nodes the
// destination lacks keep the original descriptors, so editing stays stable and
// the conflict (not a guessed domain) is what blocks the Run.
export async function inspectDestination(app, { graph, hash, name, original, originContext, destination }) {
  const result = await inspectDestinationGraph(app, { graph, hash, name, original, originContext, destination });
  return result.catalogue ?? result;
}

// Only the engine planner receives the non-transport schema used for graph edits.
export async function inspectDestinationGraph(app, { graph, hash, name, original, originContext, destination, checkInstalled }) {
  const failure = (code, error, status, context = {}) => ({ error, status, problem: variationProblem(code, { phase: "destination", target: { name, source: originContext?.origin?.source }, source: originContext?.origin?.source, destination: destination?.source, ...context }) });
  const local = !destination || originContext && sameOrigin(destination, originContext.origin);
  let inspected;
  if (local) {
    if (!originContext) return failure("origin-unavailable", "The original source is unavailable; choose where to run", 409);
    inspected = await inspectSource(app, originContext.origin.source, name, originContext, { graph, hash }, checkInstalled);
  } else {
    if (!validOrigin(destination) || destination.kind !== "comfy") return failure("destination-invalid", "Run on requires a ComfyUI source", 400);
    inspected = await inspectSource(app, destination.source, name, { origin: destination }, { graph, hash }, checkInstalled);
  }
  if (inspected.error) return inspected;
  if (!inspected.outputClasses) return failure(inspected.schemaIssue?.code ?? "declarations-unavailable", `${inspected.context.origin.source}: node information unavailable: ${inspected.schemaError ?? "unknown error"}`, 502, { destination: inspected.context.origin.source, detail: inspected.schemaError, ...inspected.schemaIssue });
  const catalogue = projectInspection(inspected, name);
  const missing = local ? inspected.missing ?? [] : await destinationMissing(app, { graph, hash, name, originContext, inspected });
  if (missing.length && original) {
    const absent = new Set(missing), keep = parameter => parameter.nodeIds.some(nodeId => absent.has(String(graph[nodeId]?.class_type ?? "")));
    for (const channel of CHANNELS) {
      const before = new Map((original[channel] ?? []).map(parameter => [parameter.id, parameter]));
      catalogue[channel] = catalogue[channel].map(parameter => keep(parameter) && before.has(parameter.id) ? before.get(parameter.id) : parameter);
    }
    const nodes = new Map((original.nodes ?? []).map(node => [node.id, node]));
    catalogue.nodes = catalogue.nodes.map(node => absent.has(node.type) && nodes.has(node.id) ? nodes.get(node.id) : node);
    catalogue.outputNaming ??= original.outputNaming ?? null;
    if (!catalogue.outputNamingTargets?.length) catalogue.outputNamingTargets = original.outputNamingTargets ?? [];
  }
  const { outputClasses, declarations, dynamicCombos, installed, outputs } = inspected;
  const schema = { outputClasses, declarations, dynamicCombos, installed, outputs, missing };
  const facts = graphCompatibility(graph, schema, { recordedGraph: graph, origin: originContext?.origin, destination: inspected.context.origin });
  const conflicts = destinationConflicts(catalogue.parameters, facts);
  const recorded = recordedNotice(facts.filter(fact => fact.status === "recorded"), { phase: "destination", destination: inspected.context.origin.source });
  return { schema, catalogue: { ...catalogue, context: originContext ?? null,
    destination: { origin: inspected.context.origin, missing, conflicts, ...(recorded ? { recorded } : {}), unchecked: local ? [] : destinationUnchecked(catalogue.parameters, conflicts) } } };
}
