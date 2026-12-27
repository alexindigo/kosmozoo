import { cloneJsonValue, sameJsonValue, resourceReference, parameterCurrent, parseExactJson, currentResourceValue } from "../../parameters.mjs";
import { validContext, sameOrigin } from "../../source-origin.mjs";
import { submitPrompt } from "../../backings/comfy-submission.mjs";
import { inspectSource, projectInspection } from "./inspection.mjs";
import { inspectDestination } from "./destination.mjs";
import { planTarget } from "./cohort-plan.mjs";
import { parameterIndex } from "./shared.mjs";
import { admitResourceTransfer } from "./compile.mjs";
import { imageIdentity } from "./recipe-model.mjs";
import { backendProblem, problemFrom } from "./problems.mjs";
import { sha256 } from "../../cache.mjs";
import { inputScalingClasses, inputScalingEnabled } from "./graph-edits.mjs";

export function selectedImageChanges(imageBindings, permutation, integrity) {
  return Object.fromEntries([...imageBindings].filter(([id]) => Object.hasOwn(permutation, id)).map(([id, choices]) => {
    const binding = choices.get(permutation[id]);
    if (!binding) throw integrity({ parameter: { id }, detail: "Selected image assignment has no resource binding" });
    return [id, binding];
  }));
}

export function validateImageAssignments(imageBindings, imageParams, integrity) {
  for (const [id] of imageBindings) for (const value of imageParams[id]?.values ?? []) {
    selectedImageChanges(imageBindings, { [id]: value }, integrity);
  }
}

export function makeTargetExecution(app, { executeTarget, canonical, digest, reject, current, currentDestination,
  archivedTarget, archivedDimensions, descriptorOf, collect, throwInspection }) {
  const store = app.store, locks = new Map();
  const locked = async (key, operation) => {
    const previous = locks.get(key), done = Promise.withResolvers();
    locks.set(key, done.promise);
    await previous;
    try { return await operation(); }
    finally { done.resolve(); if (locks.get(key) === done.promise) locks.delete(key); }
  };
  const stateOf = result => result.ok && result.acceptance === "confirmed" ? "confirmed" : result.acceptance === "partial" ? "partial"
    : result.acceptance === "uncertain" || result.failure?.kind === "transport" || !result.status || result.status >= 500 ? "uncertain" : "rejected";

  return async ({ row, target: ref, index, manifestDigest, destination, beforeSends, sendsDone }) => {
    const id = row.run_id, requestId = crypto.randomUUID(), count = ref.admitted_count;
    const base = { id, targetIndex: index, manifestDigest, requestId };
    const context = parseExactJson(ref.context_json), origin = parseExactJson(ref.origin_json);
    const target = { id: ref.target_id, host: ref.source, filename: ref.filename, origin };
    const where = { runId: id, target: { index, name: target.filename, source: target.host }, destination: destination.source };
    const integrity = extra => reject("history-integrity", { ...where, ...extra }, 409);
    const counts = () => store.variationEffectCounts(id, count, index);
    let planHash = null, proofHandle, trackingFailure = false;
    const write = (effectId, state, result) => store.variationLogEffectResult(id, index, effectId, state, canonical(result));
    const prepare = async (effectId, kind, request, authority = leaseId, requestHash) =>
      store.variationLogPrepareEffect(id, index, effectId, kind, canonical(request), requestHash ?? await digest(request), authority);
    const claim = effectId => {
      if (!store.variationLogClaimEffect(id, index, effectId, leaseId)) throw reject("history-effect", { ...where, operation: effectId, state: "already admitted" }, 409);
    };
    const requireCurrent = () => { app.lifetime.signal?.throwIfAborted(); current(target); return currentDestination(destination); };
    const finish = (state, problem) => {
      const result = { ...base, planHash, state, effectCounts: counts(), ...(proofHandle ? { proofHandle } : {}), ...(problem ? { problem } : {}) };
      write("target", state, result);
      return result;
    };

    // The target intent and pin exist before archive I/O, uploads or enqueue.
    await prepare("target", "target", { ...base, destination, targetDigest: ref.target_digest, expectedTotal: count }, manifestDigest);
    const leaseId = store.variationLogClaimExecution(id, index, "target", manifestDigest);
    if (!leaseId) throw reject("history-effect", { ...where, operation: "Submission", state: "already admitted" }, 409);
    try {
      if (!validContext(context) || !sameOrigin(origin, context.origin) || origin.source !== target.host || context.graphHash !== ref.content_hash) throw integrity();
      requireCurrent();
      const sourceToken = current(target).token;
      const document = parseExactJson(store.variationLogRecipe(id));
      if (!sameJsonValue(document.destination ?? origin, destination) || document.cohortMode !== row.cohort_mode) throw integrity();
      const saved = await archivedTarget({ row, target: ref }, index);
      const original = throwInspection(await inspectSource(app, target.host, target.filename, context, saved));
      const catalogue = throwInspection(await inspectDestination(app, { graph: saved.graph, hash: saved.hash, name: target.filename,
        original: projectInspection(original, target.filename), originContext: context, destination }));
      const parameters = parameterIndex(catalogue.parameters), resources = new Map(), captured = new Map(document.resources.map(resource => [resource.id, resource]));
      const use = (resourceId, p, expected) => {
        let use = resources.get(resourceId);
        if (!use) {
          const member = store.variationResource(id, resourceId);
          if (!member?.hash) throw integrity({ resource: resourceId });
          use = { resource: descriptorOf(member), parameters: new Map() };
          resources.set(resourceId, use);
        }
        if (!sameJsonValue(use.resource, expected)) throw integrity({ resource: resourceId, parameter: p });
        use.parameters.set(p.id, p);
      };
      const imageParameters = catalogue.parameters.filter(p => p.kind === "image");
      if (saved.bindings.size !== imageParameters.length) throw integrity();
      for (const p of imageParameters) {
        const binding = saved.bindings.get(p.id), value = parameterCurrent(p), named = resourceReference(value);
        if (!named || !binding || binding.nodeId !== p.nodeIds[0] || binding.input !== p.key || binding.value !== value || binding.root !== named.root) throw integrity({ parameter: p });
        use(binding.resourceId, p, { id: binding.resourceId, kind: "reference", ...named, value, host: target.host, hash: binding.hash });
      }
      for (const [pid, entry] of Object.entries(document.recipe.images)) if (entry.values.enabled) for (const item of entry.values.items) {
        const p = parameters.get(pid);
        if (p?.kind !== "image") throw integrity({ parameter: { id: pid } });
        const expected = item.kind === "target" ? { id: ref.resource_id, kind: "target", name: target.filename, root: "output", host: target.host, hash: saved.hash }
          : captured.get(item.resourceId);
        if (!expected) throw integrity({ resource: item.resourceId });
        use(expected.id, p, expected);
      }

      const receipts = new Map(), localByHash = new Map(), inputDims = new Map(), dimsByHash = new Map();
      for (const [resourceId, { resource, parameters: involved }] of resources) {
        let named = null;
        if (resource.root && resource.host === destination.source) {
          const read = await app.ingest.ensure(destination.source, resource.name, resource.root, { priority: "high", fresh: true });
          requireCurrent();
          if (read.status === 200 && read.hash === resource.hash) named = resource.value ?? `${resource.name} [${resource.root}]`;
        }
        const local = localByHash.get(resource.hash);
        const reuseKey = named === null && !local ? canonical([destination, resource.hash]) : null;
        // Named reuse has precedence. Within this target the first verified
        // same-byte identity seeds later transfers, just as in count admission.
        // Only actual deliveries are indexed for cross-target reuse.
        const deliver = async () => {
          const effectId = `upload-${resourceId}`, req = { ...base, resourceId, hash: resource.hash, destination, reuseKey };
          const prior = reuseKey === null ? null : store.variationLogUploadReuse(id, reuseKey);
          if (prior && prior.state !== "confirmed") throw reject("history-effect", { ...where, operation: "Upload", state: prior.state, resource: resource.name }, 409);
          const receipt = local ?? (prior && parseExactJson(prior.result_json));
          if (prior && (!sameOrigin(receipt?.origin, destination) || receipt.hash !== resource.hash || typeof receipt.value !== "string")) throw integrity({ resource: resource.name });
          let bytes;
          if (named === null && !receipt) {
            for (const p of involved.values()) admitResourceTransfer(p);
            bytes = resourceId === ref.resource_id ? saved.bytes : await app.archive.read(resource.hash);
          }
          await prepare(effectId, "upload", req);
          const { token } = requireCurrent();
          claim(effectId);
          let outbound = false, knownRejection = false, result;
          try {
            if (named !== null) result = { value: named, name: resource.name, origin: destination, hash: resource.hash, reused: true };
            else if (receipt) result = { ...receipt, reused: true };
            else {
              const backing = app.backings.backingFor(token.address);
              if (!backing.write) throw reject("transfer-unsupported", { ...where, resource: resource.name });
              outbound = true;
              const response = await backing.write(token.address, resource.name.split("/").at(-1), bytes);
              if (!response.ok) {
                knownRejection = stateOf(response) === "rejected";
                throw Object.assign(new Error(response.error), { problem: backendProblem(response, { ...where, phase: "upload", resource: resource.name }) });
              }
              result = { value: response.name, name: response.name, origin: destination, hash: resource.hash, reused: false };
            }
            write(effectId, "confirmed", result);
          } catch (error) {
            trackingFailure ||= outbound && !knownRejection;
            write(effectId, outbound && !knownRejection ? "uncertain" : "rejected", { problem: problemFrom(error, { ...where, phase: "upload", resource: resource.name }) });
            throw error;
          }
          try { requireCurrent(); }
          catch (error) {
            if (error.problem?.code !== "source-retired") throw error;
            throw reject("upload-retired", { ...where, phase: "upload", resource: resource.name, stage: "after",
              uploaded: { name: result.name, origin: result.origin } }, 412);
          }
          return result;
        };
        const receipt = await (reuseKey === null ? deliver() : locked(canonical([id, reuseKey]), deliver));
        receipts.set(resourceId, receipt);
        if (!localByHash.has(resource.hash)) localByHash.set(resource.hash, receipt);
        if (inputScalingEnabled(document.inputScaling)) {
          if (!dimsByHash.has(resource.hash)) {
            dimsByHash.set(resource.hash, await archivedDimensions(resource.hash));
          }
          inputDims.set(receipt.value, dimsByHash.get(resource.hash));
        }
      }

      const graph = cloneJsonValue(saved.graph), bindings = [];
      for (const binding of saved.bindings.values()) {
        const receipt = receipts.get(binding.resourceId);
        graph[binding.nodeId].inputs[binding.input] = receipt.value;
        bindings.push({ ...binding, actual: receipt.value });
      }
      const resourceValues = new Map(), imageBindings = new Map();
      for (const [pid, entry] of Object.entries(document.recipe.images)) if (entry.values.enabled) for (const item of entry.values.items) {
        const resourceId = item.kind === "target" ? ref.resource_id : item.resourceId, receipt = receipts.get(resourceId);
        resourceValues.set(imageIdentity(item), receipt);
        if (!imageBindings.has(pid)) imageBindings.set(pid, new Map());
        const choices = imageBindings.get(pid), parameter = parameters.get(pid);
        const value = currentResourceValue(receipt.value, graph[parameter.nodeIds[0]].inputs[parameter.key]);
        if (!choices.has(value)) choices.set(value, { resourceId, hash: receipt.hash });
      }
      const inspection = throwInspection(await inspectSource(app, destination.source, target.filename, { origin: destination, graphHash: saved.hash }, { graph, hash: saved.hash }, inputScalingClasses(document.inputScaling)));
      // Keep this inspection's destination evidence; jobProjection checks it
      // against each final graph after narrowing and synthetic graph edits.
      const provenance = { recordedGraph: saved.graph, origin, destination };
      const baseWrites = bindings.map(({ nodeId, input: key }) => ({ nodeId, key }));
      const { plan, randomSeeds, inputScaling, count: actual } = planTarget({ target: { ...target, graph, schema: inspection, catalogue: projectInspection(inspection, target.filename), inputDims, provenance, baseWrites },
        cohortMode: row.cohort_mode, recipe: document.recipe, destination, resourceValues, inputScaling: document.inputScaling });
      if (count !== actual) throw reject("history-count", { ...where, numbers: { expected: count, actual } }, 409);
      // Fail as preparation integrity, before plan/permutation claims or dispatch.
      validateImageAssignments(imageBindings, plan.payload.imageParams, integrity);
      const body = { id: target.id, host: target.host, filename: target.filename, ...plan.payload, context: inspection.context,
        acknowledgement: { version: 2, runId: id, requestId } };
      planHash = await digest({ ...base, targetDigest: ref.target_digest, body, graph, bindings });
      // The executor receives the effective payload, not the recipe-level
      // exclusions. Verify its exact coverage, then retain the full target
      // disposition in the sealed proof consumed by the browser.
      const expectedExecution = plan.operations.filter(op => op.disposition !== "absent-relative-numeric");
      const response = await executeTarget({ body, inspection: () => inspection, provenance, baseWrites, journal: {
        randomSeeds,
        inputScaling,
        runSeed: document.randomSeed,
        async beforeSends(proof) {
          if (proof.total !== count || !sameJsonValue(proof.operations, expectedExecution)) throw integrity();
          await prepare("plan", "plan", { ...base, planHash, ...proof, operations: plan.operations });
          claim("plan"); write("plan", "confirmed", {});
          proofHandle = requestId;
          await beforeSends;
          requireCurrent();
        },
        sendsDone,
        isCurrent: () => app.backings.isCurrent(inspection.token) && app.backings.isCurrent(sourceToken),
        async skip({ index: jobIndex, perm, problem, randomSeed }) {
          const request = { ...base, planHash, jobIndex, changes: perm, ...(randomSeed === undefined ? {} : { randomSeed }) };
          store.variationLogSkipJob(id, index, `job-${jobIndex}`, canonical(request), await digest(request), canonical({ sent: false, problem }), leaseId);
        },
        submit(job, { index: jobIndex, perm, applied, selections, naming, outputNames, randomSeed, inputScaling }) {
          const effectId = `job-${jobIndex}`, proof = { index: jobIndex, applied, selections, naming };
          let claimed = false, sent = false;
          const request = submitPrompt(inspection.backing, job, {
            isCurrent: () => app.backings.isCurrent(inspection.token) && app.backings.isCurrent(sourceToken),
            async beforeSend(body) {
              const imageChanges = selectedImageChanges(imageBindings, perm, integrity);
              const requestHash = await sha256(new TextEncoder().encode(body));
              await prepare(effectId, "permutation", { ...base, planHash, jobIndex, changes: perm, imageChanges, bindings, outputNames, proof,
                ...(randomSeed === undefined ? {} : { randomSeed }), ...(inputScaling ? { inputScaling } : {}) }, leaseId, requestHash);
              requireCurrent(); claim(effectId); claimed = true;
            },
            onSent() { sent = true; store.variationLogEffectSent(id, index, effectId); },
          });
          return { sent: request.sent, result: request.result.then(result => {
            if (claimed) write(effectId, stateOf(result), { ...result, sent: sent || result.sent === true,
              ...(stateOf(result) === "confirmed" ? { proof: { ...proof, promptId: result.promptId } } : {}) });
            return result;
          }, error => {
            if (claimed) { trackingFailure = true; write(effectId, "uncertain", { sent, error: error.message }); }
            throw error;
          }) };
        },
      } });
      const result = response instanceof Response ? parseExactJson(await response.text()) : response;
      const problem = result.problem ?? result.errors?.[0]?.problem;
      const effects = counts();
      return finish(result.outcome === "accepted-plan" && effects.confirmed === count ? "confirmed"
        : trackingFailure || effects.unknown || result.outcome === "uncertain-effects" ? "uncertain" : effects.confirmed || effects.partial ? "partial" : "rejected", problem);
    } catch (error) {
      return finish(trackingFailure || counts().unknown ? "uncertain" : "rejected", problemFrom(error, { ...where, phase: "preparation" }));
    } finally {
      sendsDone();
      store.variationLeaseRelease(id, leaseId);
      await collect(id);
    }
  };
}
