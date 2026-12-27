// Effect-free, engine-owned admission. Every target supplies its own inspected
// catalogue and resource identities. No result here is a graph/upload receipt.
import { formatJsonValue, parameterCurrent, parameterContract, currentResourceValue } from "../../parameters.mjs";
import { snapshotDraft, numericText, imageIdentity, hasSeedOverride } from "./recipe-model.mjs";
import { compileRecipe, compileNumericOperation } from "./recipe-compile.mjs";
import { admitResourceTransfer } from "./compile.mjs";
import { isVariationProblem, variationProblem, problemFrom, problemError } from "./problems.mjs";
import { MAX_JOBS_PER_IMAGE } from "./limits.mjs";
import { burnGraphReader } from "./burn-graph.mjs";
import { graphEditImpact, inputScalingEnabled, mutateGraph } from "./graph-edits.mjs";
import { findProducingOutputNode, outputNodeIndex } from "./inspection.mjs";
import { intersectSeedBounds, seedResolver } from "./seed-mode.mjs";
import { jobProjection, partitionCompatible, recordedNotice } from "./job-projection.mjs";
import { targetRunPlan, parameterIndex, catalogueParams, parameterLabel, permutationPlan,
  generatePermutations, resolveRelativeRanges, relativeRangeBounds, reproducesOriginal, variationOutputName, validateNamingBase, parameterAliases } from "./shared.mjs";

export function bindCohortRecipe(recipe, catalogue) {
  const bound = snapshotDraft(recipe), parameters = parameterIndex(catalogue.parameters ?? catalogueParams(catalogue));
  for (const [domain, rows] of Object.entries(bound)) for (const [id, entry] of Object.entries(rows)) {
    const p = parameters.get(id);
    if (!p) continue; // targetRunPlan owns absent-relative-numeric applicability.
    entry.metadata = { ...entry.metadata, ...p, label: parameterLabel(p) };
    if (domain === "numeric") {
      const constraints = parameterContract(p).constraints;
      entry.metadata.clamp = [...entry.metadata.clamp];
      if (constraints.min !== undefined) entry.metadata.clamp[0] = constraints.min;
      if (constraints.max !== undefined) entry.metadata.clamp[1] = constraints.max;
    }
  }
  return bound;
}

// Materialization visits graph resources, then selected resources in recipe
// order. Local references keep their value; transfers reuse the first confirmed
// same-byte identity. Never substitute a guessed collision filename.
export function countingTarget(target, recipe, resources, destination, index) {
  const byId = new Map(resources.map(resource => [resource.id, resource]));
  const resolved = new Map(), byHash = new Map(), inputDims = new Map();
  const identity = (resource, parameter, resourceId) => {
    if (!resource) throw problemError(variationProblem("history-resource", { phase: "counting", target: { index, name: target.filename, source: target.host }, parameter, resource: resourceId, detail: "Image resource identity unavailable; re-add/check this image and Retry; counting cannot guess whether it is new or unchanged" }));
    if (resolved.has(resource.id)) return resolved.get(resource.id);
    const local = resource.host === (destination?.source ?? target.host) && resource.root;
    const value = local ? resource.value ?? `${resource.name} [${resource.root}]`
      : resource.hash && byHash.has(resource.hash) ? byHash.get(resource.hash) : { resource: resource.hash ?? resource.id };
    resolved.set(resource.id, value);
    if (resource.dims) inputDims.set(value, resource.dims);
    if (resource.hash && !byHash.has(resource.hash)) byHash.set(resource.hash, value);
    return value;
  };
  const currentIdentities = Object.fromEntries(Object.entries(target.graphResources ?? {}).map(([id, rid]) => [id, identity(byId.get(rid), { id }, rid)]));
  for (const rid of Object.values(target.graphResources ?? {})) {
    const { value, dims } = byId.get(rid);
    if (dims) inputDims.set(value, dims);
  }
  const resourceIdentities = new Map();
  for (const [id, entry] of Object.entries(recipe.images)) if (entry.values.enabled) for (const item of entry.values.items) {
    const rid = item.kind === "target" ? `target-${index}` : item.resourceId;
    resourceIdentities.set(imageIdentity(item), identity(byId.get(rid), { id, label: entry.metadata.label ?? id }, item.name ?? rid));
  }
  const parameters = parameterIndex(target.catalogue.parameters ?? catalogueParams(target.catalogue));
  for (const [id, value] of Object.entries(currentIdentities)) if (typeof value !== "string") {
    const parameter = parameters.get(id);
    if (!parameter) throw new Error(`${id}: image carrier is missing from this target`);
    admitResourceTransfer(parameter);
  }
  return { ...target, resourceIdentities, currentIdentities, inputDims };
}

function stepEvidence(target, parameters, axes, rangeIds, permutations) {
  const { graph, schema = {}, filename, catalogue } = target;
  if (!graph) return null;
  const producer = findProducingOutputNode(graph, filename, schema.outputClasses ?? new Set());
  const allOutputs = catalogue.outputNamingTargets?.map(({ nodeId }) => nodeId);
  const outputs = producer ? [producer.id] : allOutputs?.length ? allOutputs : null;
  const discover = final => {
    // Output naming writes filename_prefix as text, never as a dependency.
    const named = new Set(outputs?.map(id => final[id]));
    return burnGraphReader(final, outputs, (node, key) => key !== "filename_prefix" || !named.has(node)).stepSettings();
  };
  const source = discover(graph), jobs = new Map();
  const impact = graphEditImpact(graph, parameters, schema, new Set(axes.map(axis => axis.id)));
  const varies = impact.canChangeEdges || impact.dynamic.size > 0 || [...impact.changed.values()].some(keys =>
    ["steps", "seed", "unet_name", "ckpt_name"].some(key => keys.has(key)));
  for (const permutation of permutations) {
    let settings = source;
    if (varies) {
      try { settings = discover(mutateGraph(graph, permutation, parameters, schema.dynamicCombos, { rangeIds }).graph); }
      catch { continue; } // The advisory neither predicts failed writes nor changes admission.
    }
    if (!settings.model || settings.steps === null) continue;
    const key = JSON.stringify([settings.model, settings.steps]), known = jobs.get(key);
    if (known) known.count++;
    else jobs.set(key, { ...settings, count: 1 });
  }
  return jobs.size ? { source, jobs: [...jobs.values()] } : null;
}

function burnEvidence(target, recipe, permutations, groupLimit, randomSeeds, parameters, ranges, permutationAxes) {
  const readGraph = burnGraphReader(target.graph), axes = new Map();
  for (const [id, entry] of Object.entries(recipe.images)) if (entry.values.enabled) {
    const bindings = new Map();
    for (const item of entry.values.items) {
      const identity = currentResourceValue(target.resourceIdentities?.get(imageIdentity(item)), target.currentIdentities?.[id]);
      if (identity === undefined) continue;
      const key = formatJsonValue(identity);
      // Counting/compilation keep the first choice when aliases collapse.
      if (!bindings.has(key)) bindings.set(key, item.kind === "target" ? "target" : item.resourceId);
    }
    axes.set(id, bindings);
  }
  const groups = new Map(), remainder = new Map();
  const add = (rows, key, bindings, model, seed) => {
    const existing = rows.get(key);
    if (existing) existing.count++;
    else rows.set(key, { bindings, model, seed, count: 1 });
  };
  for (const job of permutations) {
    const bound = [];
    for (const [id, bindings] of axes) if (Object.hasOwn(job, id)) {
      const binding = bindings.get(formatJsonValue(job[id]));
      if (typeof binding === "string") bound.push(binding);
    }
    const bindings = [...new Set(bound)].sort(), { model, seed: originalSeed } = readGraph(job);
    const seed = randomSeeds?.afterEdits(job) ? null : originalSeed;
    const key = JSON.stringify([bindings, model, seed]);
    if (groups.has(key) || groups.size < groupLimit) add(groups, key, bindings, model, seed);
    else add(remainder, JSON.stringify([bindings, model]), bindings, model, null);
  }
  const steps = stepEvidence(target, parameters, permutationAxes, new Set(Object.keys(ranges)), permutations);
  return { target: readGraph(), groups: [...groups.values(), ...remainder.values()], truncated: remainder.size > 0, ...(steps ? { steps } : {}) };
}

// Shared by admission and receipt-backed preparation. Traversal is checked with
// the actual kernel, after the cap, so count and generation cannot diverge.
export function planTarget({ target, cohortMode, recipe, destination, resourceValues, resourceIdentities, includeBurn, burnGroupLimit, previewNames = includeBurn, captureSeedBounds = false, inputScaling }) {
  const catalogue = target.catalogue, bound = bindCohortRecipe(recipe, catalogue);
  for (const entry of Object.values(bound.numeric)) if (entry.values.enabled && entry.values.mode === "range") {
    const step = numericText(entry.values.rawIncrement);
    if (step === null || step <= 0 || step < entry.metadata.minIncrement) compileNumericOperation(entry.values, entry.metadata, { batch: cohortMode === "bulk" });
  }
  const compiled = compileRecipe(bound, { catalogue, target, batch: cohortMode === "bulk", resourceValues, resourceIdentities, preview: !!resourceIdentities });
  const plan = targetRunPlan(resourceIdentities ? compiled.estimate : compiled.payload, catalogue);
  const values = Object.fromEntries([...parameterIndex(catalogue.parameters ?? catalogueParams(catalogue)).values()].map(p => [p.id, parameterCurrent(p)]));
  // Current graph resources have identities too, but only in the counting model.
  Object.assign(values, target.currentIdentities ?? {});
  const ranges = plan.payload.relative ? resolveRelativeRanges(plan.payload.ranges, values, parameterIndex(catalogue.parameters ?? catalogueParams(catalogue))) : plan.payload.ranges;
  for (const id of Object.keys(plan.payload.ranges)) if (plan.payload.ranges[id].enabled && !Object.hasOwn(ranges, id)) throw problemError(variationProblem("range-clamp", { phase: "plan", parameter: { id, label: recipe.numeric[id]?.metadata.label ?? id } }));
  const randomSeeds = seedResolver({ mode: compiled.seedMode, recipe: bound, graph: target.graph, schema: target.schema,
    filename: target.filename, catalogue, ranges, imageParams: plan.payload.imageParams, transfers: compiled.transfers });
  const options = { sameHost: !randomSeeds?.randomizesCurrent && reproducesOriginal(target.host, destination?.source) };
  const kernel = permutationPlan(ranges, values, plan.payload.imageParams, options);
  let count = kernel.total;
  const enabled = Object.values(recipe).flatMap(rows => Object.entries(rows)).filter(([, entry]) => entry.values.enabled);
  const absent = plan.operations.filter(op => op.channel === "ranges" && op.disposition === "absent-relative-numeric");
  const notices = absent.map(op => variationProblem("relative-absent", { severity: "warning", phase: "plan",
    parameter: { id: op.parameter, label: recipe.numeric[op.parameter]?.metadata.label ?? op.parameter },
    numbers: { jobs: count, applied: enabled.length - absent.length, selected: enabled.length } }));
  const counts = { requested: enabled.length, applicable: enabled.length - absent.length,
    distinct: kernel.axes.reduce((n, axis) => n * axis.length, 1), excluded: kernel.excluded, admitted: count };
  for (const [id, entry] of enabled) {
    const selected = entry.values.items?.length ?? entry.values.picks?.length ?? entry.values.candidates?.length;
    const distinct = kernel.axes.find(axis => axis.id === id)?.length;
    if (selected > distinct) notices.push(variationProblem("deduplicated", { severity: "warning", phase: "plan",
      parameter: { id, label: entry.metadata.label ?? id }, numbers: { selected, distinct, duplicates: selected - distinct } }));
  }
  if (!Number.isSafeInteger(count) || count > MAX_JOBS_PER_IMAGE) throw Object.assign(new Error(`${count} jobs for this image; the limit is ${MAX_JOBS_PER_IMAGE} per image. Reduce the axes or increase the increment.`), {
    code: "too-many", count: Number.isSafeInteger(count) ? count : 0, counts: { ...counts, admitted: 0 }, notices,
  });
  if (count <= 0) throw Object.assign(problemError(variationProblem("no-work", { phase: "plan", destination: destination?.source ?? target.host, names: kernel.axes.map(axis => recipe.numeric[axis.id]?.metadata.label ?? Object.values(recipe).map(rows => rows[axis.id]?.metadata.label).find(Boolean) ?? axis.id), numbers: { excluded: kernel.excluded } })), { counts, notices });
  const parameters = catalogue.parameters ?? catalogueParams(catalogue), aliases = parameterAliases(parameters);
  const naming = catalogue.outputNaming;
  const namingRequest = { ...plan.payload, ranges };
  const sealSeed = captureSeedBounds && randomSeeds?.mode === "per-run";
  const scaling = inputScalingEnabled(inputScaling) && target.graph && target.schema ? {
    toggles: inputScaling, dims: target.inputDims ?? new Map(), schema: target.schema,
    roots: [findProducingOutputNode(target.graph, target.filename, target.schema.outputClasses)?.id].filter(Boolean),
  } : null;
  if (scaling && !scaling.roots.length) scaling.roots = outputNodeIndex(target.graph, target.schema.outputClasses);
  const scalingPreview = scaling && resourceIdentities;
  const pendingNames = Object.keys(bound.images).some(id => plan.payload.imageParams[id]?.enabled && plan.payload.imageParams[id].values.some(value => typeof value !== "string"));
  let permutations = target.graph && target.schema || includeBurn || previewNames && naming && !pendingNames || sealSeed && randomSeeds.varying
    ? generatePermutations(ranges, values, plan.payload.imageParams, options) : null;
  let exclusions = [], scalingSkips = {};
  if (target.graph && target.schema) {
    const destinationOrigin = destination ?? catalogue.destination?.origin ?? catalogue.context?.origin;
    const context = { phase: "compile", destination: destinationOrigin?.source ?? target.host };
    const { project } = jobProjection({ graph: target.graph, schema: target.schema, filename: target.filename, parameters,
      namingRequest, currentValues: values, labelMap: aliases, sameHost: options.sameHost, randomSeeds, inputScaling: scaling,
      provenance: target.provenance ?? { recordedGraph: target.graph, origin: target.origin ?? catalogue.context?.origin, destination: destinationOrigin },
      baseWrites: target.baseWrites, preview: true, previewResources: !!resourceIdentities });
    const partition = partitionCompatible(permutations, project, parameters, context);
    ({ exclusions, scalingSkips } = partition);
    permutations = partition.accepted;
    counts.admitted = count = permutations.length;
    if (exclusions.length) {
      counts.excluded += exclusions.length;
      counts.compatibilityExcluded = exclusions.length;
      if (!count) throw Object.assign(problemError(exclusions[0].problem), { counts, notices, exclusions });
      notices.push(variationProblem("compatibility-exclusions", { ...context, severity: "warning", numbers: { count: exclusions.length }, detail: exclusions[0].problem.statement }));
    }
    const recorded = recordedNotice(partition.recorded, { ...context, phase: "plan" });
    if (recorded) notices.push(recorded);
    for (let i = 0; i < absent.length; i++) notices[i] = problemFrom(notices[i], { numbers: { jobs: count } });
  }
  if (plan.payload.relative) for (const [id, range] of Object.entries(ranges)) {
    const requested = plan.payload.ranges[id];
    if (!requested.enabled || requested.absolute || !requested.clamp) continue;
    const bounds = relativeRangeBounds(requested, bound.numeric[id]?.metadata);
    if (range.min === range.max && range.min == values[id]) notices.push(variationProblem("relative-clamped", { severity: "warning", phase: "plan", parameter: { id, label: recipe.numeric[id]?.metadata.label ?? id }, numbers: { from: String(requested.min), to: String(requested.max), current: String(values[id]), lo: String(range.min), hi: String(range.max), min: String(bounds[0] ?? "-infinity"), max: String(bounds[1] ?? "infinity"), jobs: count } }));
  }
  // Sealed admission counts tuples; only execution decides whether a tuple's
  // final output name is valid. Preview may still collect shortening notices.
  if (naming) try { validateNamingBase(plan.payload, values, aliases, parameters); }
  catch (error) {
    error.problem = problemFrom(error, { phase: "naming", parameter: { id: "root", label: "Prefix/Suffix" }, numbers: { jobs: count } });
    throw Object.assign(error, { counts: { ...counts, admitted: 0 }, notices, exclusions });
  }
  if (previewNames && naming && !pendingNames) for (const permutation of permutations) {
    try { notices.push(...variationOutputName(naming, { ...plan.payload, ranges }, permutation, values, aliases, parameters, options).notices); }
    catch { /* Per-job naming failures are recorded by dispatch, not admission. */ }
  }
  // Preserve an empty intersection until history folds every admitted target,
  // so an incompatible job rejects the capture rather than dropping a target.
  const seedBounds = !sealSeed ? null : randomSeeds.varying
    ? permutations.reduce((bounds, job) => intersectSeedBounds(bounds, randomSeeds.afterEdits(job)?.bounds), null)
    : randomSeeds.afterEdits()?.bounds;
  return { count, plan, compiled, notices, counts, randomSeeds, seedBounds, exclusions,
    ...(scaling ? { inputScaling: scaling } : {}),
    ...(scalingPreview ? { scalingPreview: { skipped: scalingSkips } } : {}),
    ...(includeBurn ? { burn: burnEvidence(target, bound, permutations, burnGroupLimit, randomSeeds, parameters, ranges, kernel.axes) } : {}) };
}

// Fold one target to reply/admission facts only. Neither the catalogue nor a
// compiled plan crosses this boundary.
export function foldCohortTarget(target, index, { cohortMode, recipe, destination, includeBurn = false, burnGroupLimit = MAX_JOBS_PER_IMAGE, previewNames = includeBurn, captureSeedBounds, inputScaling }) {
  const identity = { index, source: target.host, name: target.filename };
  const withTarget = problem => problemFrom({ problem }, { target: identity });
  const seedEvidence = includeBurn && target.catalogue ? { seedOverridden: hasSeedOverride(recipe, target.catalogue) } : {};
  try {
    if (target.problem) throw Object.assign(new Error(target.problem.message), { code: target.problem.code, problem: isVariationProblem(target.problem) ? target.problem : undefined });
    const missing = target.graph && target.schema ? [] : target.catalogue.destination?.missing ?? [];
    if (missing.length) throw problemError(variationProblem("missing-class", { phase: "destination", destination: destination?.source ?? "destination", names: missing }));
    const { count, counts, notices, burn, seedBounds, scalingPreview, exclusions } = planTarget({ target, cohortMode, recipe, destination, resourceIdentities: target.resourceIdentities, includeBurn, burnGroupLimit, previewNames, captureSeedBounds: !!captureSeedBounds, inputScaling });
    if (seedBounds) captureSeedBounds(seedBounds);
    return { index, count, problem: null, counts, notices: notices.map(withTarget), ...seedEvidence, ...(burn ? { burn } : {}),
      ...(exclusions.length ? { exclusions: exclusions.map(item => ({ ...item, problem: withTarget(item.problem) })) } : {}),
      ...(scalingPreview ? { inputScaling: scalingPreview } : {}) };
  } catch (error) {
    const problem = problemFrom(Object.assign(error, { code: error.problem?.code ?? error.code ?? (/work budget/.test(error.message) ? "work-budget" : "invalid-plan") }), {
      phase: "plan", destination: destination?.source ?? target.host, target: identity, ...(error.count !== undefined ? { numbers: { count: error.count } } : {}) });
    return { index, count: error.count ?? 0, problem, ...seedEvidence, ...(error.counts ? { counts: error.counts } : {}),
      ...(error.exclusions?.length ? { exclusions: error.exclusions.map(item => ({ ...item, problem: withTarget(item.problem) })) } : {}),
      ...(error.notices?.length ? { notices: error.notices.map(withTarget) } : {}) };
  }
}

export function planCohort({ targets, ...options }) {
  return targets.map((target, index) => foldCohortTarget(target, index, { previewNames: true, ...options }));
}
