// Both admission and dispatch project a tuple through the same graph writers.
// A pending resource is a counting identity, never a prompt literal.
import { dependencyClosure, isGraphLink } from "../../graph.mjs";
import { formatJsonValue, paramId } from "../../parameters.mjs";
import { graphCompatibility } from "./graph-compatibility.mjs";
import { mutateGraph } from "./graph-edits.mjs";
import { findProducingOutputNode, outputNamingTargets, outputNodeIndex, outputPath, stripExtension } from "./inspection.mjs";
import { composeOutputName, parameterIndex, variationOutputName } from "./shared.mjs";
import { writeRandomSeed } from "./seed-mode.mjs";
import { problemError, variationProblem } from "./problems.mjs";

function writeOutputNames(graph, targets, pfx, sfx, { values = {}, proofs = [] } = {}) {
  return targets.map(target => {
    const nodeId = target.writeNodeId ?? target.nodeId;
    const key = target.writeKey ?? "filename_prefix";
    const node = graph[nodeId];
    if (!node?.inputs) throw problemError(variationProblem("producer-missing", { phase: "naming", node: target.nodeId }));
    const result = composeOutputName(target, values, pfx, sfx);
    node.inputs[key] = result.value;
    if (result.selected) proofs.push({ ...result, nodeId, key });
    return target.nodeId;
  });
}

function pruneOutputs(graph, producingId, outputClasses) {
  const dependencies = dependencyClosure(graph, producingId);
  let kept = 0, dropped = 0;
  for (const nid of outputNodeIndex(graph, outputClasses)) {
    if (dependencies.has(nid)) { kept++; continue; }
    delete graph[nid];
    dropped++;
  }
  return { kept, dropped };
}

// Only the producer's name changes when narrowing; dependency outputs are kept.
export function narrowToOneOutputNode(graph, producingId, basename, pfx, sfx, outputClasses, options = {}) {
  const target = options.targets?.find(target => target.nodeId === producingId) ??
    outputNamingTargets(graph, "", null, outputClasses).find(target => target.nodeId === producingId);
  const pruned = pruneOutputs(graph, producingId, outputClasses);
  if (!target) return { ...pruned, written: [] };
  const naming = options.targets ? target : { ...target, sourceStem: outputPath(basename).leaf };
  return { ...pruned, written: writeOutputNames(graph, [naming], pfx, sfx, options) };
}

export function wrapAllOutputPrefixes(graph, pfx, sfx, outputClasses, options = {}) {
  return writeOutputNames(graph, options.targets ?? outputNamingTargets(graph, "", null, outputClasses), pfx, sfx, options);
}

export function jobProjection({ graph, schema, filename, parameters, namingRequest, currentValues, labelMap, sameHost,
  provenance, baseWrites = [], randomSeeds, inputScaling, previewResources = false, preview = false, runSeed }) {
  const rangeIds = new Set(Object.keys(namingRequest.ranges)), index = parameterIndex(parameters);
  const outputClasses = schema.outputClasses ?? new Set();
  const producing = findProducingOutputNode(graph, filename, outputClasses);
  const namingTargets = outputNamingTargets(graph, filename, producing?.id, outputClasses);
  const firstNamingTarget = namingTargets.find(target => target.nodeId === producing?.id) ?? namingTargets[0];
  const writtenTargets = producing ? namingTargets.filter(target => target.nodeId === producing.id) : namingTargets;
  const basename = stripExtension(outputPath(filename).leaf);
  const project = permutation => {
    const edits = {}, unknown = new Map(), previewImages = new Map();
    if (previewResources) for (const [id, identity] of Object.entries(currentValues)) {
      const p = index.get(id);
      if (p?.kind === "image" && typeof identity !== "string") for (const nodeId of p.nodeIds) {
        unknown.set(paramId(nodeId, p.key), { nodeId, key: p.key });
        previewImages.set(nodeId, identity);
      }
    }
    let pendingName = false;
    for (const [id, value] of Object.entries(permutation)) {
      const p = index.get(id);
      if (previewResources && p?.kind === "image") for (const nodeId of p.nodeIds) {
        if (typeof value === "string") { unknown.delete(paramId(nodeId, p.key)); previewImages.delete(nodeId); }
        else {
          unknown.set(paramId(nodeId, p.key), { nodeId, key: p.key });
          previewImages.set(nodeId, value);
          pendingName = true;
        }
      }
      if (!(previewResources && p?.kind === "image" && typeof value !== "string")) edits[id] = value;
    }
    const { graph: authored, applied, writes } = mutateGraph(graph, edits, parameters, schema.dynamicCombos, { rangeIds });
    const namingProofs = [];
    let namingWrites = [], namingError;
    if (firstNamingTarget && !pendingName) try {
      for (const target of namingTargets) if (Object.hasOwn(permutation, target.parameterId)) {
        composeOutputName(target, permutation, "", "", { preliminary: !producing || target.nodeId === producing.id });
      }
      const projection = variationOutputName(firstNamingTarget, namingRequest, permutation, currentValues, labelMap, parameters, { sameHost });
      if (!projection.complete) throw problemError(projection.problems[0]);
      const { prefix, suffix } = projection;
      const options = { targets: namingTargets, values: permutation, proofs: namingProofs };
      if (producing) narrowToOneOutputNode(authored, producing.id, basename, prefix, suffix, outputClasses, options);
      else wrapAllOutputPrefixes(authored, prefix, suffix, outputClasses, options);
      namingWrites = writtenTargets;
    } catch (error) { namingError = error; }
    if (pendingName || namingError) {
      if (producing) pruneOutputs(authored, producing.id, outputClasses);
      for (const { parameterId, writeNodeId, writeKey } of writtenTargets) {
        unknown.set(parameterId, { nodeId: writeNodeId, key: writeKey });
      }
    }

    const seedWrites = randomSeeds?.resolve(authored)?.carriers ?? [];
    // Bounds describe the actual writer's domain; preview does not draw a seed.
    const seed = preview ? projectSeed(authored, randomSeeds, unknown) : writeRandomSeed(authored, randomSeeds, runSeed, schema);
    const scaled = inputScaling && mutateGraph(authored, {}, [], null, { inputScaling: { ...inputScaling, ...(previewResources ? { previewImages, projectInsertions: true } : {}) } });
    const final = scaled?.graph ?? authored;
    // Scaling rewires inputs after the authored proof. Include that write set
    // and the synthetic prompt even when the dimensions came from identities.
    const scalingWrites = scaled?.inputScaling.insertions.flatMap(({ consumers }) => consumers) ?? [];
    const checked = unknown.size ? withoutPendingInputs(final, unknown) : final;
    const facts = graphCompatibility(checked, schema, provenance, [...baseWrites, ...writes, ...seedWrites, ...scalingWrites,
      ...namingWrites.map(({ writeNodeId, writeKey }) => ({ nodeId: writeNodeId, key: writeKey }))]);
    return { authored, final, applied, writes, namingProofs, namingWrites, namingError, seed, scaling: scaled?.inputScaling, facts };
  };
  return { producing, firstNamingTarget, namingTargets, project };
}

function projectSeed(graph, resolver, unknown) {
  const resolved = resolver?.resolve(graph);
  if (!resolved) return;
  for (const { nodeId, key } of resolved.carriers) {
    if (resolved.bounds.min <= resolved.bounds.max) graph[nodeId].inputs[key] = resolved.bounds.min;
    else unknown.set(paramId(nodeId, key), { nodeId, key });
  }
}

function withoutPendingInputs(graph, unknown) {
  const result = { ...graph };
  for (const { nodeId, key } of unknown.values()) {
    if (!Object.hasOwn(graph[nodeId]?.inputs ?? {}, key) || isGraphLink(graph[nodeId].inputs[key])) continue;
    if (result[nodeId] === graph[nodeId]) result[nodeId] = { ...graph[nodeId], inputs: { ...graph[nodeId].inputs } };
    delete result[nodeId].inputs[key];
  }
  return result;
}

export function compatibilityProblem(fact, parameters, context) {
  const { code, choices: _choices, ...issue } = fact.issue;
  if (code === "missing-class") return variationProblem(code, { ...context, names: [fact.type] });
  const label = parameters.find(p => p.key === fact.key && p.nodeIds.includes(fact.nodeId))?.label;
  return variationProblem(code, { ...context, parameter: { id: fact.id, label: label ?? `${fact.nodeId} ${fact.key}` }, ...issue });
}

export function recordedNotice(recorded, context) {
  if (!recorded.length) return null;
  return variationProblem("destination-recorded", { ...context, severity: "warning", numbers: { count: recorded.length },
    names: recorded.map(({ nodeId, key, value }) => `${nodeId} ${key} ${formatJsonValue(value)}`) });
}

export function partitionCompatible(permutations, project, parameters, context) {
  const accepted = [], exclusions = [], recorded = new Map(), scalingSkips = {};
  for (const permutation of permutations) {
    let projected;
    try { projected = project(permutation); }
    catch { /* No projected graph. The existing dispatch proof owns this failure. */ }
    const conflict = projected?.facts.find(fact => fact.status === "conflict");
    if (conflict) exclusions.push({ permutation, problem: compatibilityProblem(conflict, parameters, context) });
    else {
      accepted.push(permutation);
      for (const fact of projected?.facts ?? []) if (fact.status === "recorded") recorded.set(fact.id, fact);
      for (const { reason } of projected?.scaling?.skips ?? []) scalingSkips[reason] = (scalingSkips[reason] ?? 0) + 1;
    }
  }
  return { accepted, exclusions, recorded: [...recorded.values()], scalingSkips };
}
