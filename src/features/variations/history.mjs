// One engine owner for captured configurations, archive membership and durable
// outbound-effect claims. SQL and byte storage remain injected capabilities.
import { sha256 } from "../../cache.mjs";
import { imageDims } from "../../extractor.mjs";
import { validEntryName } from "../../backings/index.mjs";
import { validOrigin, sameOrigin, sourceOrigin, validContext } from "../../source-origin.mjs";
import { cloneJsonValue, parseExactJson, stringifyExactJson, resourceReference, parameterCurrent } from "../../parameters.mjs";
import { historyId, decodeHistoryRecipe, compactHistoryMetadata } from "./history-codec.mjs";
import { imageIdentity, snapshotDraft, validImageSet, pexelsFileName } from "./recipe-model.mjs";
import { admitResourceTransfer } from "./compile.mjs";
import { parameterIndex } from "./shared.mjs";
import { foldCohortTarget, planTarget, countingTarget, bindCohortRecipe } from "./cohort-plan.mjs";
import { drawSeed, intersectSeedBounds } from "./seed-mode.mjs";
import { makeTargetPool } from "./target-pool.mjs";
import { makeTargetStream } from "./target-stream.mjs";
import { makeTargetExecution } from "./target-execution.mjs";
import { VARIATION_TARGET_SLOTS } from "./limits.mjs";
import { inspectSource, projectInspection, missingRecallDeclaration, projectLocalRecall } from "./inspection.mjs";
import { inspectDestination, inspectDestinationGraph } from "./destination.mjs";
import { readImage } from "./folder-images.mjs";
import { problemFrom, variationProblem, problemError, remainingRunError } from "./problems.mjs";
export { remainingRunError } from "./problems.mjs";
import { inputScalingClasses, inputScalingEnabled } from "./graph-edits.mjs";

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const reject = (code, context, status = 400) => Object.assign(problemError(variationProblem(code, { phase: "saved Run", ...context })), { status });
const targetContext = target => ({ name: target?.filename, source: target?.host });
function captureInputScaling(value) {
  if (value === undefined) return undefined; // Old clients and saved runs.
  if (!value || typeof value.down !== "boolean" || typeof value.up !== "boolean" || Object.keys(value).length !== 2) {
    throw reject("history-request", { field: "inputScaling", detail: "Expected down and up booleans" });
  }
  return { down: value.down, up: value.up };
}
const countingFailure = (target, index, error) => ({ host: target?.host, filename: target?.filename,
  problem: problemFrom(error, { target: { ...targetContext(target), index }, phase: "counting" }) });
const data = value => parseExactJson(value);
const canonical = value => stringifyExactJson(sort(value));
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  return value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
}
const digest = value => sha256(new TextEncoder().encode(canonical(value)));
const throwInspection = r => { if (r.error) throw Object.assign(fail(r.error, r.status), { problem: r.problem }); return r; };

// The Run destination: explicit at capture, else (older captures) the target's own origin.
const capturedDestination = (destination, legacyOrigin) => destination ?? legacyOrigin();
function destinationSources(row) {
  const explicit = data(row.destination_json);
  const destinations = capturedDestination(explicit == null ? explicit : [explicit], () => data(row.target_origins_json));
  return [...new Set(destinations.filter(validOrigin).map(origin => origin.source))];
}

export function historySummary(recipe, targets, resources = []) {
  const byId = new Map(resources.map(r => [r.id, r]));
  const parameters = [];
  for (const [domain, rows] of Object.entries(recipe)) for (const [id, entry] of Object.entries(rows)) {
    const v = entry.values;
    if (domain === "naming") {
      for (const field of ["prefix", "suffix"]) if (v[field] !== entry.baseline[field]) parameters.push({ id: field, label: field === "prefix" ? "Prefix" : "Suffix", kind: "value", value: v[field] });
    } else if (v.enabled) {
      const p = { id, label: entry.metadata.label ?? id, kind: domain };
      if (domain === "numeric") p.value = v.mode === "value" ? v.value : `${v.min} to ${v.max}, step ${v.rawIncrement}`;
      else if (domain === "images") {
        p.count = v.items.length;
        p.images = v.items.slice(0, 4).map(item => item.kind === "target" ? { kind: "target", name: "Current image" }
          : { resourceId: item.resourceId, name: byId.get(item.resourceId)?.name ?? item.name });
      } else p.value = domain === "texts" ? v.text : (domain === "enums" ? v.picks : v.candidates).join("; ");
      parameters.push(p);
    }
  }
  return { targets: targets.map(t => t.filename), parameters, plannedCount: null, submitted: 0, total: null, error: null };
}

export function makeVariationHistory(app, { pexels, executeTarget, streamIdleMs = 60_000 } = {}) {
  const store = app.store, pending = new Map(), streams = new Map(), closing = new Set(), targetPool = makeTargetPool();
  const current = target => {
    const token = app.backings.capture(target.host), origin = sourceOrigin(target.host, app.backings.source(target.host));
    if (!app.backings.accepting() || !token || !validOrigin(target.origin) || !sameOrigin(target.origin, origin) || !app.backings.isCurrent(token)) throw reject("source-retired", { target: targetContext(target), source: target.host }, 412);
    return { token, origin };
  };
  const currentDestination = destination => {
    const token = app.backings.capture(destination?.source), origin = sourceOrigin(destination?.source, app.backings.source(destination?.source));
    if (!app.backings.accepting() || !token || !sameOrigin(destination, origin) || !app.backings.isCurrent(token)) throw reject("source-retired", { source: destination?.source }, 412);
    return { token, origin };
  };
  // Raw legacy references bind to the captured first target. New references
  // always carry their own origin: a mutable source label cannot retarget IO.
  const referenceTarget = (descriptor, targets) => {
    const reference = resourceReference(descriptor.value);
    if (!reference || descriptor.name !== reference.name || descriptor.root !== reference.root ||
      (descriptor.origin === undefined) !== (descriptor.source === undefined) ||
      descriptor.origin !== undefined && (!validOrigin(descriptor.origin) || descriptor.source !== descriptor.origin.source || !validEntryName(descriptor.origin.address, reference.name)))
      throw reject("history-request", { field: descriptor.name ?? descriptor.id, detail: "Invalid captured image reference" });
    return descriptor.origin ? { host: descriptor.source, origin: descriptor.origin, filename: reference.name } : targets[0];
  };
  const accessible = (id, leaseId = null, requireLease = false) => {
    if (!historyId(id)) throw reject("history-id", { runId: id });
    const row = store.variationLogGet(id) ?? store.variationLegacyRead(id);
    const leased = requireLease || row?.deleted_at != null;
    if (!row || leased && (store.variationLease(id, leaseId)?.kind !== "editor" || !leaseId)) throw reject("history-record", { runId: id, detail: row ? "History entry unavailable (no active editor lease)" : "History entry unavailable (not found)" }, 410);
    if (row.format !== 1 || !row.run_id && !row.recipe_json) throw reject("history-record", { runId: id, detail: `Unsupported or unavailable history entry (format ${row.format}, expected 1)` }, 410);
    return row;
  };
  const captured = row => data(row.run_id ? store.variationLogRecipe(row.run_id) : row.recipe_json);
  const writable = id => {
    const row = accessible(id);
    if (!row.run_id || row.legacy) throw reject("history-record", { runId: id, detail: "Saved history is recall-only; open it to create a new Run" }, 410);
    return row;
  };
  const captureReply = row => ({ id: row.run_id, manifestDigest: row.manifest_digest,
    targetCount: row.target_count, admittedTotal: row.admitted_total, captureState: row.capture_state });
  const incomplete = id => {
    const { saved, total } = archiveCounts(id);
    return reject("history-incomplete", { runId: id, numbers: { missing: total - saved, total },
      names: store.variationArchiveMissing(id).map(ref => data(ref.descriptor_json).name ?? ref.resource_id) }, 409);
  };
  // Summary metadata is stored, but effect truth belongs to the live journal,
  // including body-written requests awaiting replies and restart recovery.
  const summaryOf = row => ({ ...data(row.summary_json),
    submitted: row.submitted_count, total: row.total_count, plannedCount: row.planned_count,
    effects: store.variationEffectCounts(row.run_id ?? row.id, row.total_count) });
  const member = (id, resourceId, leaseId = null, requireLease = false) => {
    accessible(id, leaseId, requireLease);
    const ref = store.variationResource(id, resourceId);
    if (!ref?.hash) throw reject("history-resource", { runId: id, resource: ref ? data(ref.descriptor_json).name : resourceId, detail: "Saved image bytes unavailable" }, 410);
    return ref;
  };
  const descriptorOf = ref => ({ ...data(ref.sealed_descriptor_json ?? ref.descriptor_json), hash: ref.hash });
  // Archived-only legacy/native bytes may have no ordinary Ingest record.
  // A dimension lookup is advisory; required archive reads still fail normally.
  const archivedDimensions = async hash => {
    const content = store.contentGet(hash);
    if (content?.width && content?.height) return content;
    try { return imageDims(await app.archive.read(hash)); }
    catch { return null; }
  };
  const logReference = target => {
    const origin = data(target.origin_json);
    return { id: target.target_id, host: target.source, filename: target.filename,
      source: { address: origin.address, kind: origin.kind }, hash: target.content_hash };
  };
  const readTarget = (id, index, leaseId) => {
    const row = accessible(id, leaseId, true);
    if (row.capture_state !== "complete") throw reject("history-incomplete", { runId: id, numbers: archiveCounts(id) }, 409);
    if (row.run_id) return { row, target: store.variationLogTarget(id, index, row.manifest_digest) };
    return { row, target: null };
  };
  const recalledMembership = target => {
    const { runId, targetIndex, leaseId } = target.historyRef;
    const held = readTarget(runId, targetIndex, leaseId);
    const saved = held.target ? logReference(held.target) : data(held.row.targets_json)[targetIndex];
    const origin = saved?.origin ?? saved?.source;
    if (!saved || saved.host !== target.host || saved.filename !== target.filename || origin?.address !== target.origin.address || origin?.kind !== target.origin.kind) {
      throw reject("history-binding", { runId, target: targetContext(target), detail: "Saved target/source mismatch", expected: origin?.address, actual: target.origin.address }, 412);
    }
    return held;
  };
  // Legacy snapshot fallback cannot be used for writes. One digest check also
  // catches corrupt legacy bytes that failed conversion due to a hash mismatch.
  const verifiedSnapshot = async (id, raw, hash) => {
    if (raw == null || await sha256(new TextEncoder().encode(raw)) !== hash) throw reject("history-integrity", { runId: id }, 409);
    return data(raw);
  };
  const legacyRecall = row => verifiedSnapshot(row.id, store.variationLegacySnapshot(row.id), row.snapshot_hash);
  const archivedTarget = async ({ row, target }, index) => {
    if (!target) {
      const targets = (await legacyRecall(row)).targets, saved = targets[index];
      if (!saved) throw reject("history-target", { runId: row.id, numbers: { index, total: targets.length } }, 410);
      return saved;
    }
    const id = row.run_id, saved = logReference(target), ref = store.variationResource(id, target.resource_id);
    if (!ref?.hash || ref.hash !== saved.hash) throw reject("history-resource", { runId: id, resource: saved.filename, detail: "Saved target bytes unavailable" }, 410);
    const bytes = await app.archive.read(ref.hash);
    const graph = await app.ingest.graph(ref.hash, { bytes, name: saved.filename });
    if (!graph || await digest(graph) !== target.graph_hash) throw reject("history-integrity", { runId: id, target: targetContext(saved) }, 409);
    return { ...saved, graph, bytes, bindings: new Map((data(target.bindings_json) ?? []).map(binding => [binding.parameterId, binding])) };
  };
  const recalledTarget = async target => {
    const { targetIndex, runId, leaseId } = target.historyRef;
    const saved = await archivedTarget(recalledMembership(target), targetIndex);
    if (saved.bytes) return saved;
    const ref = member(runId, `target-${targetIndex}`, leaseId, true);
    if (ref.hash !== saved.hash) throw reject("history-integrity", { runId, target: targetContext(target) }, 409);
    return { ...saved, bytes: await app.archive.read(ref.hash) };
  };
  // Only inspection may read a converted snapshot. This reader is not passed
  // to planning or execution, and returns no substitute bytes or bindings.
  const inspectArchivedTarget = async (held, index, recovery) => {
    try { return await archivedTarget(held, index); }
    catch (error) {
      const { row, target } = held;
      if (!row.legacy || !target) throw error;
      const id = row.run_id, expected = logReference(target), snapshot = await recovery();
      const saved = snapshot.targets?.[index];
      if (!saved?.graph || saved.id !== expected.id || saved.host !== expected.host || saved.filename !== expected.filename ||
          saved.hash !== expected.hash || saved.source?.address !== expected.source.address || saved.source?.kind !== expected.source.kind ||
          await digest(saved.graph) !== target.graph_hash) throw reject("history-integrity", { runId: id, target: targetContext(expected) }, 409);
      return { ...expected, graph: saved.graph, graphResources: saved.graphResources,
        inspectionOnly: "The saved archive cannot supply this workflow. The original snapshot is available for inspection only." };
    }
  };
  const convertedRecovery = id => {
    let snapshot;
    return () => snapshot ??= (() => {
      const saved = store.variationLegacyRecovery(id);
      return verifiedSnapshot(id, saved?.snapshot_json, saved?.snapshot_hash);
    })();
  };
  const recalledBinding = ({ runId, leaseId }, saved, parameter, value) => {
    const binding = saved.bindings?.get(parameter.id);
    const resourceId = saved.bindings ? binding?.resourceId : saved.graphResources[parameter.id];
    if (saved.bindings && (!binding || binding.nodeId !== parameter.nodeIds[0] || binding.input !== parameter.key || binding.value !== value)) {
      throw reject("history-resource", { runId, target: targetContext(saved), parameter, detail: "Saved input binding unavailable" }, 410);
    }
    const ref = member(runId, resourceId, leaseId, true);
    if (binding && ref.hash !== binding.hash) throw reject("history-integrity", { runId, target: targetContext(saved), parameter }, 409);
    return ref;
  };
  const matchSource = saved => {
    const origin = sourceOrigin(saved.host, app.backings.source(saved.host));
    return origin?.address === saved.source.address && origin.kind === saved.source.kind ? origin : null;
  };
  const originCatalogue = async (saved, origin, recipe) => {
    const context = origin && !saved.inspectionOnly ? { origin, graphHash: saved.hash } : null;
    const local = unavailable => ({ catalogue: projectLocalRecall(saved.graph, context, saved.filename, recipe, unavailable), context, unavailable });
    if (saved.inspectionOnly) return local(saved.inspectionOnly);
    if (!origin) return local("The original source is missing or its address changed. Saved values remain inspectable.");
    let r;
    try {
      r = throwInspection(await inspectSource(app, saved.host, saved.filename, context, saved));
    } catch (error) { return local(error.message); }
    if (!r.outputClasses) return local(r.schemaError ?? "The original backend is unavailable");
    const catalogue = projectInspection(r, saved.filename), missing = missingRecallDeclaration(catalogue, recipe);
    return missing ? local(`Current node definitions do not describe saved location ${missing}`) : { catalogue, context, unavailable: null };
  };
  const single = (key, operation, identity = key) => {
    if (pending.has(key)) {
      const previous = pending.get(key);
      if (previous.identity !== identity) return Promise.reject(reject("history-conflict", { operation: key }, 409));
      return previous.task;
    }
    const task = app.lifetime.run(`variation history ${key}`, operation);
    const record = { identity, task }; pending.set(key, record);
    task.then(() => { if (pending.get(key) === record) pending.delete(key); }, () => { if (pending.get(key) === record) pending.delete(key); });
    return task;
  };
  const attach = async (id, resourceId, bytes, sealedDescriptorJson) => app.archive.retain(bytes, result => store.variationAttach(id, resourceId, result, sealedDescriptorJson), {
    hasReferences: hash => store.variationAssetRefs(hash) > 0, forget: hash => store.variationForgetAsset(hash),
  });
  const reserve = (id, descriptor) => store.variationReserve(id, descriptor.id, canonical(descriptor));
  const collect = async id => {
    const hashes = store.variationRetire(id);
    for (const hash of hashes) await app.archive.collect(hash, () => store.variationAssetRefs(hash) > 0, () => store.variationForgetAsset(hash));
  };
  const runTarget = makeTargetExecution(app, { executeTarget, canonical, digest, reject, current, currentDestination,
    archivedTarget, archivedDimensions, descriptorOf, collect, throwInspection });
  const staleStream = id => reject("history-admission", { runId: id, detail: "This Run is closed or interrupted; it cannot be resumed" }, 409);
  const sealedTarget = (id, index, manifestDigest) => store.variationLogTarget(id, index, manifestDigest);
  const driveTarget = ({ id, index, manifestDigest, destination }, beforeSends, sendsDone) => {
    const row = writable(id);
    const target = sealedTarget(id, index, manifestDigest);
    return runTarget({ row, target, index, manifestDigest, destination, beforeSends, sendsDone });
  };
  const logOutcome = (row, error = null) => {
    const id = row.run_id, total = row.admitted_total, effects = store.variationEffectCounts(id, total);
    const dispositions = store.variationLogDispositions(id);
    const leftovers = store.variationLogProblems(id).map(({ target_index: index, filename: name, source, problem_json }) => ({
      index, problem: problemFrom(data(problem_json), { phase: "saved Run", target: { index, name, source } }),
    }));
    const problems = leftovers.map(target => target.problem), submitted = effects.confirmed + effects.partial;
    const failure = remainingRunError(error, problems);
    if (failure) problems.push(problemFrom(new Error(failure), { phase: "saved Run" }));
    const outcome = dispositions.uncertain || effects.unknown ? "uncertain"
      : dispositions.active ? "preparing"
      : row.outcome === "interrupted" ? "interrupted"
      : dispositions.confirmed > 0 && dispositions.confirmed === dispositions.admitted ? "submitted"
      : submitted ? "partial" : "rejected";
    const status = { submitted, total, plannedCount: total, effects, leftovers, problems, error: failure, outcome };
    store.variationOutcome(id, outcome, canonical({ ...data(row.summary_json), ...status }), { submitted, total, planned: total });
    return status;
  };
  const api = {
    // Read-only preview uses the same inspection and resource owners as capture,
    // but never reserves archive membership, history rows or upstream effects.
    async plan(body, { signal: requestSignal } = {}) {
      const engineSignal = app.lifetime?.signal;
      const signal = requestSignal && engineSignal ? AbortSignal.any([requestSignal, engineSignal]) : requestSignal ?? engineSignal;
      signal?.throwIfAborted();
      if (!body || !["single", "bulk"].includes(body.cohortMode) || !Array.isArray(body.targets) || !body.targets.length ||
           body.cohortMode === "single" && body.targets.length !== 1 || !Array.isArray(body.resources)) throw reject("history-request", { operation: "calculate", field: "cohortMode/targets/resources", detail: "Invalid cohort plan" });
      if (body.destination && (!validOrigin(body.destination) || body.destination.kind !== "comfy")) throw reject("destination-invalid", { destination: body.destination?.source });
      const recipe = decodeHistoryRecipe({ format: 1, recipe: body.recipe });
      const inputScaling = captureInputScaling(body.inputScaling), scaling = inputScalingEnabled(inputScaling);
      const archiveDims = async hash => scaling ? await archivedDimensions(hash) : null;
      const resources = await Promise.all(body.resources.map(async descriptor => {
        if (descriptor.kind === "upload") {
          const hash = /^[a-f0-9]{64}$/.test(descriptor.hash) ? descriptor.hash : null;
          return { ...descriptor, hash, dims: scaling ? store.contentGet(hash) ?? descriptor.dims : null };
        }
        if (descriptor.kind === "archive") return targetPool.run(async () => {
          const { hash } = member(descriptor.runId, descriptor.resourceId, descriptor.leaseId, true);
          return { ...descriptor, hash, dims: await archiveDims(hash) };
        }, signal);
        if (descriptor.kind === "server-path") return targetPool.run(async () => {
          const { bytes } = await readImage(descriptor.path);
          return { ...descriptor, hash: await sha256(bytes), dims: scaling ? imageDims(bytes) : null };
        }, signal);
        if (descriptor.kind === "pexels") {
          if (!validImageSet([descriptor])) throw reject("history-request", { field: descriptor.id, detail: "Invalid photo reference" });
          return { ...descriptor, hash: null };
        }
        if (!["input", "reference"].includes(descriptor.kind)) throw reject("history-request", { operation: "calculate", field: descriptor.name ?? descriptor.id, detail: "Invalid image resource" });
        const target = referenceTarget(descriptor, body.targets); current(target);
        // Preview is address-only. Selected remote bytes are acquired by prepare,
        // not by every count recomputation. Exact same-byte dedupe follows sealing.
        const hash = scaling ? store.entryGet(target.host, descriptor.name, descriptor.root)?.hash : null;
        return { ...descriptor, host: target.host, hash: null, dims: hash ? store.contentGet(hash) : null };
      }));
      const options = { cohortMode: body.cohortMode, recipe, destination: body.destination, includeBurn: true, inputScaling };
      const countTarget = async (index) => {
        const target = body.targets[index];
        let counted;
        try {
          current(target);
          let archived = null;
          if (target.historyRef) {
            archived = await recalledTarget(target);
          }
          if (!archived) {
            const read = await app.ingest.ensure(target.host, target.filename, "output", { priority: "high" });
            signal?.throwIfAborted();
            if (read.status !== 200) throw reject("history-read", { target: targetContext(target), numbers: { status: read.status }, detail: "original target unavailable" }, read.status);
            current(target);
          }
          const r = throwInspection(await inspectSource(app, target.host, target.filename, target.context ?? { origin: target.origin }, archived));
          signal?.throwIfAborted();
          const { catalogue, schema } = throwInspection(await inspectDestinationGraph(app, { graph: r.graph, hash: r.context.graphHash, name: target.filename,
            original: projectInspection(r, target.filename), originContext: r.context, destination: body.destination, checkInstalled: inputScalingClasses(inputScaling) }));
          signal?.throwIfAborted();
          const targetDims = scaling ? archived ? imageDims(archived.bytes) : store.contentGet(r.context.graphHash) : null;
          const graphResources = {}, targetResources = [...resources, { id: `target-${index}`, host: target.host, root: "output", name: target.filename, hash: r.context.graphHash, dims: targetDims }];
          for (const parameter of catalogue.parameters.filter(p => p.kind === "image")) {
            const value = parameterCurrent(parameter), ref = resourceReference(value);
            if (!ref) throw reject("history-resource", { target: targetContext(target), parameter, resource: String(value), detail: "original image reference unavailable; choose a valid replacement or repair the original workflow" }, 409);
            const resourceId = `graph-${index}-${Object.keys(graphResources).length}`;
            let hash, dims;
            if (target.historyRef) {
              hash = recalledBinding(target.historyRef, archived, parameter, value).hash;
              dims = await archiveDims(hash);
            } else {
              const read = await app.ingest.ensure(target.host, ref.name, ref.root, { priority: "high" });
              signal?.throwIfAborted();
              if (read.status !== 200) throw reject("history-read", { target: targetContext(target), parameter, resource: ref.name, root: ref.root, numbers: { status: read.status }, detail: "declared graph input unavailable" }, read.status);
              hash = read.hash;
              if (scaling) dims = store.contentGet(hash) ?? imageDims(read.bytes);
            }
            targetResources.push({ id: resourceId, ...ref, value, host: target.host, hash, dims }); graphResources[parameter.id] = resourceId;
          }
          current(target); if (body.destination) currentDestination(body.destination);
          counted = countingTarget({ ...target, graph: r.graph, catalogue, schema, graphResources }, recipe, targetResources, body.destination, index);
        } catch (error) {
          signal?.throwIfAborted();
          counted = countingFailure(target, index, error);
        }
        signal?.throwIfAborted();
        return foldCohortTarget(counted, index, options);
      };
      const rows = new Array(body.targets.length);
      let next = 0;
      const work = async () => {
        while (!signal?.aborted && next < rows.length) {
          const index = next++;
          rows[index] = await targetPool.run(() => countTarget(index), signal);
        }
      };
      // No pending promise per target. Only these workers can queue, and they
      // keep target indexes, not materialized graphs, between admissions.
      const workers = await Promise.allSettled(Array.from({ length: Math.min(VARIATION_TARGET_SLOTS, rows.length) }, work));
      signal?.throwIfAborted();
      for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
      return rows;
    },
    begin(body) {
      if (!body || body.format !== 1 || !historyId(body.runId) || !["single", "bulk"].includes(body.cohortMode) ||
        !Array.isArray(body.targets) || !body.targets.length || body.cohortMode === "single" && body.targets.length !== 1 || !Array.isArray(body.resources)) throw reject("history-request", { runId: body?.runId, field: "format/cohortMode/targets/resources", detail: `Invalid history capture; format ${body?.format}, expected 1` });
      for (const key of Object.keys(body)) if (!["runId", "format", "cohortMode", "targets", "recipe", "resources", "destination", "inputScaling"].includes(key)) throw reject("history-request", { runId: body.runId, field: key, detail: "Unknown history capture field" });
      const inputScaling = captureInputScaling(body.inputScaling);
      if (body.destination !== undefined && (!validOrigin(body.destination) || body.destination.kind !== "comfy")) throw reject("destination-invalid", { destination: body.destination?.source });
      const decoded = decodeHistoryRecipe({ format: 1, recipe: body.recipe });
      // Normalize older clients' capture payloads before Store hashes the recipe.
      const recipe = Object.fromEntries(Object.entries(decoded).map(([domain, rows]) => [
        domain, Object.fromEntries(Object.entries(rows).map(([id, entry]) => [
          id, { ...entry, metadata: compactHistoryMetadata(domain, entry.metadata) },
        ])),
      ]));
      const resources = cloneJsonValue(body.resources), ids = new Set();
      for (const r of resources) {
        if (!/^image-\d+$/.test(r.id) || ids.has(r.id) || !["upload", "input", "reference", "pexels", "server-path", "archive"].includes(r.kind) || typeof r.name !== "string" || !r.name) throw reject("history-request", { runId: body.runId, field: r.name ?? r.id, detail: `Invalid saved resource descriptor (ID ${r.id}${ids.has(r.id) ? " is duplicated" : ""}, kind ${r.kind})` });
        ids.add(r.id);
        if (["input", "reference"].includes(r.kind)) referenceTarget(r, body.targets);
        if (r.kind === "pexels" && !validImageSet([r])) throw reject("history-request", { runId: body.runId, field: r.name, detail: "Invalid photo reference" });
        if (r.kind === "archive") member(r.runId, r.resourceId, r.leaseId, true);
      }
      for (const [pid, entry] of Object.entries(recipe.images)) for (const values of [entry.values, entry.baseline]) for (const item of values.items) {
        if (item.kind !== "target" && (item.kind !== "archive" || item.runId !== body.runId || !ids.has(item.resourceId))) throw reject("history-request", { runId: body.runId, parameter: { id: pid, label: entry.metadata.label ?? pid }, field: item.name ?? item.resourceId, detail: "Saved image is outside this capture" });
      }
      const targets = cloneJsonValue(body.targets);
      for (const target of targets) {
        if (target.id !== `${target.host}:${target.filename}` || !validOrigin(target.origin) || target.origin.source !== target.host || !validEntryName(target.origin.address, target.filename)) throw reject("history-request", { runId: body.runId, target: targetContext(target), field: target.id, detail: "Invalid captured target" });
        if (target.context && (!validContext(target.context) || !sameOrigin(target.context.origin, target.origin))) throw reject("history-request", { runId: body.runId, target: targetContext(target), field: target.id, detail: "Invalid captured target context" });
        if (target.historyRef) recalledMembership(target);
      }
      const document = { format: 1, cohortMode: body.cohortMode, recipe, resources,
        ...(body.destination ? { destination: cloneJsonValue(body.destination) } : {}), ...(inputScaling ? { inputScaling } : {}) };
      return store.variationLogBegin({ id: body.runId, format: 1, recipeJson: canonical(document), cohortMode: body.cohortMode,
        destinationJson: body.destination ? canonical(body.destination) : null,
        targets: targets.map(t => ({ targetId: t.id, source: t.host, name: t.filename, originJson: canonical(t.origin),
          contextJson: t.context ? canonical(t.context) : null, contractJson: t.historyRef ? canonical(t.historyRef) : null })),
        summaryJson: canonical(historySummary(recipe, targets, resources)), resources: resources.map(r => ({ id: r.id, descriptorJson: canonical(r) })) });
    },
    detail(id, leaseId = null) {
      const row = accessible(id, leaseId), raw = captured(row), effects = store.variationEffects(id);
      const admission = effects.find(effect => effect.kind === "admission" && effect.state === "confirmed");
      const refs = row.run_id ? store.variationLogTargetRefs(id) : null;
      const snapshot = !row.run_id && row.snapshot_hash ? data(store.variationLegacySnapshot(id)) : null;
      const summary = summaryOf(row);
      return { id, format: 1, createdAt: row.created_at, captureState: row.capture_state, outcome: row.outcome,
        submission: { sent: summary.effects.sent, total: row.total_count },
        snapshotHash: row.manifest_digest ?? row.snapshot_hash ?? null, summary, ...raw,
        effects: effects.map(e => {
          const job = e.kind === "permutation" ? data(e.request_json) : null;
          const randomSeed = raw.recipe?.seed?.root?.values.mode === "per-job" ? job?.randomSeed : undefined;
          return { id: e.effect_id, kind: e.kind, state: e.state, result: e.result_json ? data(e.result_json) : null,
            ...(randomSeed === undefined ? {} : { randomSeed }), ...(job?.inputScaling ? { inputScaling: job.inputScaling } : {}) };
        }),
        admission: refs ? (row.admitted_total === null ? null : refs.map(t => data(t.evidence_json))) : admission?.result_json ? data(admission.result_json).targets : null,
        targets: refs ? refs.map(logReference) : snapshot?.targets ?? data(row.targets_json),
        resources: snapshot?.resources ?? store.variationResources(id).map(descriptorOf) };
    },
    summary: row => ({ ...summaryOf(row), destinationSources: destinationSources(row) }),
    progress(id) {
      const row = accessible(id);
      return { sent: store.variationEffectCounts(id, row.total_count).sent, total: row.total_count };
    },
    async uploadBytes(id, resourceId, bytes) {
      const row = writable(id), ref = store.variationResource(id, resourceId);
      if (!ref || data(ref.descriptor_json).kind !== "upload") throw reject("history-request", { runId: id, field: resourceId, detail: "Image upload is not part of this capture" }, 410);
      if (row.capture_state !== "preparing" && !ref.hash) throw reject("history-capture-state", { runId: id, state: row.capture_state, numbers: archiveCounts(id), detail: "Capture is not preparing" }, 409);
      return attach(id, resourceId, bytes);
    },
    prepare(id) { return single(`prepare-${id}`, async () => {
      const row = writable(id);
      if (row.manifest_digest) return captureReply(row);
      if (row.capture_state !== "preparing" || row.outcome !== "preparing" || closing.has(id)) throw reject("history-capture-state", { runId: id, state: row.capture_state, numbers: archiveCounts(id), detail: "Interrupted capture cannot be resumed automatically" }, 409);
      const raw = captured(row), signal = app.lifetime.signal;
      const stillCapturing = () => {
        writable(id);
        if (closing.has(id)) throw staleStream(id);
      };
      const captureTarget = index => {
        stillCapturing();
        const ref = store.variationLogCaptureTarget(id, index);
        return { id: ref.target_id, host: ref.source, filename: ref.filename, origin: data(ref.origin_json),
          context: data(ref.context_json), historyRef: data(ref.contract_json) };
      };
      try {
        const scaling = inputScalingEnabled(raw.inputScaling);
        const inputDimsByResource = new Map();
        // Resolve recipe-wide memberships before admitting any target. Keep
        // only descriptors and verified hashes between shared pool slots.
        const resources = [];
        const first = captureTarget(0);
        for (const descriptor of raw.resources) resources.push(await targetPool.run(async () => {
          // A previous resource may already have finished attaching when the
          // entry was deleted. Do not misreport collected refs as corruption.
          stillCapturing();
          const ref = store.variationResource(id, descriptor.id);
          if (!ref || ref.descriptor_json !== canonical(descriptor)) throw reject("history-integrity", { runId: id, resource: descriptor.name }, 409);
          // A retried unsealed capture keeps its first attached bytes and provenance.
          if (ref.hash) {
            if (scaling) inputDimsByResource.set(descriptor.id, await archivedDimensions(ref.hash));
            return descriptorOf(ref);
          }
          let bytes, provenance = descriptor;
          if (descriptor.kind === "upload") throw reject("history-resource", { runId: id, resource: descriptor.name, detail: `browser bytes not archived (${archiveCounts(id).saved}/${archiveCounts(id).total} resources saved); keep the browser file and editor open to retry capture` }, 409);
          if (descriptor.kind === "archive") {
            const prior = member(descriptor.runId, descriptor.resourceId, descriptor.leaseId, true);
            bytes = await app.archive.read(prior.hash);
            provenance = { ...descriptorOf(prior), id: descriptor.id };
          } else if (descriptor.kind === "server-path") bytes = (await readImage(descriptor.path)).bytes;
          else if (descriptor.kind === "pexels") {
            if (!pexels) throw reject("history-resource", { resource: descriptor.name, detail: "Photo service unavailable" }, 409);
            const photo = await pexels.readReference(descriptor);
            bytes = photo.bytes; provenance = { ...descriptor, name: pexelsFileName(descriptor.photo, photo.extension) };
          } else {
            const source = referenceTarget(descriptor, [first]); current(source);
            const read = await app.ingest.ensure(source.host, descriptor.name, descriptor.root, { priority: "high" });
            current(source);
            if (read.status !== 200) throw reject("history-read", { runId: id, resource: descriptor.name, source: source.host, root: descriptor.root, numbers: { status: read.status }, detail: "saved image unavailable" }, 409);
            bytes = read.bytes; provenance = { ...descriptor, host: source.host };
          }
          const { hash } = await attach(id, descriptor.id, bytes, canonical(provenance));
          if (scaling) inputDimsByResource.set(descriptor.id, imageDims(bytes));
          return { ...provenance, hash };
        }, signal));
        const countResources = scaling ? resources.map(resource => ({ ...resource, dims: inputDimsByResource.get(resource.id) })) : resources;
        const seedBounds = [];
        const options = { cohortMode: row.cohort_mode, recipe: raw.recipe, destination: data(row.destination_json), inputScaling: raw.inputScaling };
        const count = async index => {
          const target = captureTarget(index), destination = options.destination ?? target.origin;
          let contentHash = null, resourceId = null, graphHash = null, contextJson, evidence;
          const bindings = [];
          try {
            current(target);
            let bytes, graph, hash, recalled;
          if (target.historyRef) {
            const old = await recalledTarget(target);
            ({ bytes, graph, hash } = old);
            recalled = old;
          } else {
            const read = await app.ingest.ensure(target.host, target.filename, "output", { priority: "high", fresh: true });
            if (read.status !== 200) throw reject("history-read", { runId: id, target: targetContext(target), numbers: { status: read.status }, detail: "original target unavailable" }, read.status);
            ({ bytes, hash } = read);
            if (target.context?.graphHash && target.context.graphHash !== hash) throw reject("history-target-changed", { runId: id, target: targetContext(target) }, 412);
            graph = await app.ingest.graph(hash, { bytes, name: target.filename });
          }
          current(target);
          if (!graph) throw reject("workflow-unavailable", { target: targetContext(target) }, 409);
          const targetResource = { id: `target-${index}`, kind: "target", name: target.filename, root: "output", host: target.host };
          reserve(id, targetResource); await attach(id, targetResource.id, bytes);
          contentHash = hash; resourceId = targetResource.id; graphHash = await digest(graph);
          const r = throwInspection(await inspectSource(app, target.host, target.filename, { origin: target.origin, graphHash: hash }, { graph, hash }));
          contextJson = canonical(r.context);
          const { catalogue, schema } = throwInspection(await inspectDestinationGraph(app, { graph, hash, name: target.filename,
            original: projectInspection(r, target.filename), originContext: r.context, destination, checkInstalled: inputScalingClasses(raw.inputScaling) }));
          const graphResources = {}, targetResources = [...countResources,
            { ...targetResource, hash, dims: scaling ? imageDims(bytes) : null }];
          for (const p of catalogue.parameters.filter(p => p.kind === "image")) {
            const reference = resourceReference(parameterCurrent(p));
            if (!reference) throw reject("history-resource", { runId: id, target: targetContext(target), parameter: p, resource: String(parameterCurrent(p)), detail: "original image reference unavailable; choose a valid replacement or repair the original workflow" }, 409);
            const descriptor = { id: `graph-${index}-${Object.keys(graphResources).length}`, kind: "reference", ...reference, value: parameterCurrent(p), host: target.host };
            reserve(id, descriptor);
            let original;
            if (target.historyRef) {
              const ref = recalledBinding(target.historyRef, recalled, p, parameterCurrent(p));
              original = await app.archive.read(ref.hash);
            } else {
              const read = await app.ingest.ensure(target.host, reference.name, reference.root, { priority: "high", fresh: true });
              if (read.status !== 200) throw reject("history-read", { runId: id, target: targetContext(target), parameter: p, resource: reference.name, root: reference.root, numbers: { status: read.status }, detail: "declared graph input unavailable" }, 409);
              original = read.bytes;
            }
            const archived = await attach(id, descriptor.id, original);
            targetResources.push({ ...descriptor, hash: archived.hash, dims: scaling ? imageDims(original) : null }); graphResources[p.id] = descriptor.id;
            bindings.push({ parameterId: p.id, nodeId: p.nodeIds[0], input: p.key, resourceId: descriptor.id,
              hash: archived.hash, root: reference.root, value: descriptor.value });
          }
            current(target); currentDestination(destination);
            evidence = foldCohortTarget(countingTarget({ ...target, graph, catalogue, schema, graphResources }, raw.recipe, targetResources, destination, index), index,
              { ...options, captureSeedBounds: bounds => { seedBounds[index] = bounds; } });
          } catch (error) {
            signal?.throwIfAborted();
            evidence = foldCohortTarget(countingFailure(target, index, error), index, options);
          }
          signal?.throwIfAborted();
          store.variationLogStageTarget(id, index, { contentHash, resourceId, graphHash, contextJson,
            admittedCount: evidence.problem ? 0 : evidence.count, evidenceJson: canonical(evidence), bindingsJson: canonical(bindings) });
        };
        for (const descriptor of raw.resources) if (descriptor.kind === "pexels") await pexels.validateReference(descriptor);
        let next = 0;
        const work = async () => {
          while (!signal?.aborted && next < row.target_count) {
            const index = next++;
            await targetPool.run(() => count(index), signal);
          }
        };
        const workers = await Promise.allSettled(Array.from({ length: Math.min(VARIATION_TARGET_SLOTS, row.target_count) }, work));
        signal?.throwIfAborted();
        const failure = workers.find(result => result.status === "rejected");
        if (failure) throw failure.reason;
        stillCapturing();
        for (const descriptor of raw.resources) if (["input", "reference"].includes(descriptor.kind)) current(referenceTarget(descriptor, [first]));
        const bounds = seedBounds.reduce(intersectSeedBounds, null);
        const sealed = store.variationLogSeal(id, row.summary_json, canonical({ ...raw, resources,
          ...(bounds ? { randomSeed: String(drawSeed(bounds)) } : {}) }));
        const indices = store.variationLogAdmittedIndices(id);
        if (indices.length) {
          const manifest = sealed.manifest_digest;
          streams.set(id, makeTargetStream(indices, targetPool, signal, () => staleStream(id), expiry => {
            streams.delete(id);
            if (expiry) {
              try { logOutcome(store.variationLogGet(id)); }
              catch (error) { console.error(`Unable to settle expired Run ${id}`, error); }
            }
          }, { idleMs: streamIdleMs, onExpire(next, remaining) {
            const detail = `Target ${next + 1} did not arrive before the admission deadline; remaining targets were not sent`;
            const expired = target => reject("history-admission", { runId: id, state: "idle-expired", detail, ...(target ? { target } : {}) }, 409);
            store.variationLogExpireTargets(id, manifest, remaining, target => expired({ index: target.target_index, name: target.filename, source: target.source }).problem);
            return expired();
          } }));
        }
        return captureReply(sealed);
      } catch (error) {
        error.problem = problemFrom(error, { code: "history-io", phase: "archive", runId: id, ...(error.problem ? {} : { operation: "prepare the archive" }) });
        error.message = error.problem.message;
        throw error;
      }
    }); },
    async open(id) {
      const row = accessible(id), leaseId = crypto.randomUUID();
      if (row.capture_state !== "complete") throw incomplete(id);
      const snapshot = row.run_id ? null : await legacyRecall(row);
      store.variationLeaseAcquire(id, "editor", leaseId);
      try {
        const raw = captured(row), recipe = snapshotDraft(raw.recipe);
        const refs = row.run_id ? store.variationLogTargetRefs(id) : null;
        const targets = (snapshot?.targets ?? refs.map(logReference)).map((target, targetIndex) => {
          const origin = matchSource(target);
          const { graph: _graph, catalogue: _catalogue, ...facts } = target;
          const problem = refs ? data(refs[targetIndex].evidence_json)?.problem : null;
          return { ...facts, origin, unavailable: origin ? null : "The original source is missing or its address changed. Saved values remain inspectable.",
            ...(problem ? { problem } : {}),
            historyRef: { runId: id, targetIndex, leaseId }, context: origin ? { origin, graphHash: target.hash } : null };
        });
        const recovery = convertedRecovery(id);
        let catalogueAnchor = null;
        for (const [index, target] of targets.entries()) {
          try {
            await targetPool.run(async () => {
              const saved = snapshot?.targets[index] ?? await inspectArchivedTarget(readTarget(id, index, leaseId), index, recovery);
              Object.assign(target, await originCatalogue(saved, matchSource(saved), recipe), {
                ...(saved.inspectionOnly ? { inspectionOnly: saved.inspectionOnly } : {}),
                graphResources: saved.bindings ? Object.fromEntries([...saved.bindings].map(([id, binding]) => [id, binding.resourceId])) : saved.graphResources });
            }, app.lifetime.signal);
            catalogueAnchor = index;
            break;
          } catch (error) {
            app.lifetime.signal.throwIfAborted();
            target.unavailable = target.problem?.message ?? error.problem?.message ?? `Saved workflow for ${target.filename} is unavailable.`;
            target.context = null;
          }
        }
        for (const entry of Object.values(recipe.images)) for (const values of [entry.values, entry.baseline]) for (const item of values.items) {
          if (item.kind !== "archive") continue;
          item.leaseId = leaseId;
          item.hash = store.variationResource(id, item.resourceId)?.hash;
        }
        const resources = snapshot?.resources ?? store.variationResources(id).map(descriptorOf);
        return { id, format: row.format, cohortMode: raw.cohortMode, ...(raw.destination ? { destination: raw.destination } : {}), recipe, leaseId, targets, resources, catalogueAnchor,
          snapshotHash: row.manifest_digest ?? row.snapshot_hash, summary: summaryOf(row), captureState: row.capture_state, outcome: row.outcome };
      } catch (error) {
        await api.release(id, leaseId);
        throw error;
      }
    },
    // A held saved run as a chosen destination sees it; readonly, no effects.
    catalogue(id, leaseId, targetIndex, destination) { return targetPool.run(async () => {
      const held = readTarget(id, targetIndex, leaseId), saved = await inspectArchivedTarget(held, targetIndex, convertedRecovery(id));
      const recipe = captured(held.row).recipe;
      if (saved.inspectionOnly) return projectLocalRecall(saved.graph, null, saved.filename, recipe, saved.inspectionOnly);
      const origin = sourceOrigin(saved.host, app.backings.source(saved.host));
      const originContext = origin?.address === saved.source.address && origin?.kind === saved.source.kind ? { origin, graphHash: saved.hash } : null;
      const original = saved.catalogue ?? projectInspection({ graph: saved.graph, context: originContext }, saved.filename);
      const catalogue = throwInspection(await inspectDestination(app, { graph: saved.graph, hash: saved.hash, name: saved.filename, original, originContext, destination }));
      // This endpoint rebinds the editor catalogue at the supplied anchor.
      const missing = missingRecallDeclaration(catalogue, recipe);
      if (missing) throw reject("declarations-unavailable", { target: targetContext(saved), destination: destination?.source ?? saved.host,
        detail: `Current node definitions do not describe saved location ${missing}` }, 409);
      return catalogue;
    }, app.lifetime.signal); },
    async bytes(id, resourceId, leaseId) { return app.archive.read(member(id, resourceId, leaseId).hash); },
    byteCount(id, resourceId, leaseId) { return member(id, resourceId, leaseId).bytes; },
    async release(id, leaseId) { store.variationLeaseRelease(id, leaseId); await collect(id); },
    async remove(id) {
      if (!historyId(id)) throw reject("history-id", { runId: id, operation: "delete" });
      if (!(store.variationLogGet(id) ?? store.variationLegacyRead(id))) throw reject("history-record", { runId: id, detail: "History entry unavailable (not found)" }, 410);
      const drained = streams.get(id)?.drain();
      store.variationTombstone(id);
      await drained;
      await collect(id);
    },
    runTarget(id, index, manifestDigest, destination) {
      const row = writable(id), target = sealedTarget(id, index, manifestDigest);
      if (!sameOrigin(data(row.destination_json) ?? data(target.origin_json), destination)) throw reject("history-binding", { runId: id, target: { index }, detail: "Saved destination mismatch" }, 409);
      if (!(target.admitted_count > 0)) throw reject("history-admission", { runId: id, state: "not-admitted", target: { index, name: target.filename, source: target.source },
        detail: data(target.evidence_json)?.problem?.message ?? "0 jobs for this target admitted here" }, 409);
      const stream = streams.get(id);
      if (!stream || closing.has(id)) throw staleStream(id);
      const handle = { id, index, manifestDigest, destination };
      return stream.run(index, (beforeSends, sendsDone) => driveTarget(handle, beforeSends, sendsDone));
    },
    proof(id, index, manifestDigest, handle, job, offset) {
      writable(id);
      const target = sealedTarget(id, index, manifestDigest), effect = store.variationLogEffect(id, index, "target");
      if (!effect?.result_json || data(effect.result_json).proofHandle !== handle || job !== null && job >= target.admitted_count) throw reject("history-binding", { runId: id, target: { index }, detail: "Target proof unavailable" }, 409);
      const size = 64 * 1024;
      const bytes = store.variationLogEffectSlice(id, index, job === null ? "plan" : `job-${job}`, job === null ? "request" : "result", offset, size + 1);
      if (!bytes?.length) throw reject("history-record", { runId: id, target: { index }, detail: "Target proof page unavailable" }, 410);
      streams.get(id)?.proofProgress();
      return bytes.length > size ? { bytes: bytes.subarray(0, size), next: offset + size } : { bytes, next: null };
    },
    finish(id, error = null) { return single(`finish-${id}`, async () => {
      writable(id);
      closing.add(id);
      try {
        await streams.get(id)?.drain();
        const capture = pending.get(`prepare-${id}`)?.task;
        if (capture) await Promise.allSettled([capture]);
        const row = writable(id), status = logOutcome(row, error);
        // Only the bounded aggregate leaves Finish. Inspect reads job details on demand.
        return inputScalingEnabled(captured(row)?.inputScaling)
          ? { ...status, inputScaling: { skipped: store.variationInputScalingSkips(id) } } : status;
      } finally { closing.delete(id); }
    }); },
  };
  // Every public boundary retains structured causes and adds operation identity.
  // Storage exceptions receive live effect evidence, never a guessed zero-send claim.
  const archiveCounts = id => store.variationArchiveCounts(id);
  const verbs = { plan: "calculate the job plan", begin: "create the capture", detail: "read", uploadBytes: "archive", prepare: "prepare the archive",
    open: "open", catalogue: "inspect", bytes: "read", release: "release retained resources", remove: "delete",
    runTarget: "run the target", proof: "read the target proof", finish: "save the final status" };
  const resourceName = (id, resourceId) => {
    try { const ref = historyId(id) && store.variationResource(id, resourceId); return ref ? data(ref.descriptor_json).name ?? resourceId : resourceId; }
    catch { return resourceId; }
  };
  for (const operation of Object.keys(api).filter(key => !["summary"].includes(key))) {
    const invoke = api[operation];
    const enrich = (error, args) => {
      // A retired preview isn't a saved Run failure. Preserve its owner's
      // cancellation reason (including DOMException's read-only message).
      if (["plan", "runTarget"].includes(operation) && [args[1]?.signal, app.lifetime?.signal].some(signal => signal?.aborted && Object.is(error, signal.reason))) return error;
      const id = typeof args[0] === "string" ? args[0] : args[0]?.runId ?? args[0]?.history?.id;
      let effects;
      if (!["runTarget", "proof"].includes(operation)) {
        try { const row = historyId(id) ? store.variationLogGet(id) ?? store.variationLegacyRead(id) : null; effects = row ? store.variationEffectCounts(id, row.total_count) : undefined; } catch { effects = undefined; }
      }
      // Structured causes keep their own operation wording; only unclassified
      // storage/runtime failures receive this boundary's operation and resource.
      const fallback = error?.problem ? {} : { operation: verbs[operation] ?? operation,
        ...(["bytes", "uploadBytes"].includes(operation) ? { resource: resourceName(id, args[1]) } : {}) };
      const problem = problemFrom(error, { code: "history-io", phase: "saved Run", runId: id, effects, ...fallback });
      error.problem = problem; error.message = problem.message; return error;
    };
    api[operation] = (...args) => {
      try { const result = invoke(...args); return result?.then ? result.catch(error => { throw enrich(error, args); }) : result; }
      catch (error) { throw enrich(error, args); }
    };
  }
  return api;
}
