// One feature-private read/mutation owner shared by both presentations. Drafts
// remain in their mounted editor, never in this readonly leased-record cache.
import { encodeHistoryRecipe } from "/shared/features/variations/history-codec.mjs";
import { sameDraft } from "/shared/features/variations/recipe-model.mjs";
import { variationProblem, problemFrom, problemError, problemText } from "/shared/features/variations/problems.mjs";
import { sameJsonValue } from "/shared/parameters.mjs";
import { makeRunProofFold, matchesRunAcknowledgement, runOperationFields } from "/shared/features/variations/shared.mjs";
import { MAX_JOBS_PER_IMAGE, VARIATION_TARGET_SLOTS } from "/shared/features/variations/limits.mjs";

// Transport failures keep their HTTP status beside the server's reason.
const withStatus = error => error?.problem || !error?.status || String(error.detail ?? "").includes(`HTTP ${error.status}`) ? error
  : { message: `${error.detail || error.message} (HTTP ${error.status})` };
const cleanupProblem = variationProblem("history-cleanup", { phase: "cleanup", severity: "warning" });
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;
const targetIdentity = (target, index) => ({ index, name: target.filename, source: target.host });

// A proof may report a target-local missing relative numeric axis, but cannot
// otherwise choose which fields to prove. Both entries of that axis must agree.
function proofCoverage(ticket, operations) {
  if (!Array.isArray(operations)) return null;
  const entries = new Map(operations.map(item => [item?.id, item]));
  if (entries.size !== operations.length) return null;
  const check = (channel, parameter, disposition) => {
    const id = `${channel}:${parameter}`, operation = entries.get(id);
    entries.delete(id);
    return sameJsonValue(operation, { id, channel, parameter, disposition });
  };
  const ranges = [], imageParams = [];
  const axis = (domain, channel, selections, fields) => {
    for (const [parameter, { values: { enabled } }] of Object.entries(ticket.snapshot[domain])) {
      const absent = domain === "numeric" && ticket.cohortMode === "bulk" && enabled &&
        entries.get(`${selections}:${parameter}`)?.disposition === "absent-relative-numeric";
      const disposition = absent ? "absent-relative-numeric" : enabled ? "apply" : "off";
      if (!check(selections, parameter, disposition) || enabled && !check(channel, parameter, disposition)) return false;
      if (!absent) fields.push([parameter, { enabled, values: enabled ? [null] : [] }]);
    }
    return true;
  };
  if (!axis("numeric", "ranges", "rangeSelections", ranges) ||
      !["images", "enums", "texts", "candidates"].every(domain => axis(domain, "imageParams", "imageSelections", imageParams)) ||
      !["prefix", "suffix"].every(key => check("naming", key, "apply")) || entries.size) return null;
  return runOperationFields({ ranges: Object.fromEntries(ranges), imageParams: Object.fromEntries(imageParams) });
}

async function verifyTarget(api, ticket, target, index, binding, result, sourceContext, signal) {
  const count = result.effectCounts.confirmed, handle = result.proofHandle;
  if (!natural(count) || count < 1 || count > MAX_JOBS_PER_IMAGE || handle !== result.requestId || result.problem ||
      ["partial", "unknown", "unsent"].some(key => result.effectCounts[key] !== 0) || result.effectCounts.sent !== count) return null;
  const proof = { manifestDigest: binding.manifestDigest, handle };
  const header = await api.historyProof(ticket.runId, index, proof, undefined, signal);
  if (!header || ["id", "targetIndex", "manifestDigest", "requestId", "planHash"].some(key => header[key] !== result[key]) || header.total !== count) return null;
  const expected = proofCoverage(ticket, header.operations), ack = header.acknowledgement;
  const request = { id: target.id, host: target.host, filename: target.filename,
    context: { origin: binding.destination, graphHash: sourceContext?.graphHash ?? ack?.context?.graphHash },
    acknowledgement: { version: 2, runId: ticket.runId, requestId: result.requestId } };
  if (!expected || !matchesRunAcknowledgement(request, ack, true)) return null;
  const fold = makeRunProofFold(expected, count);
  for (let job = 0; job < count; job++) if (!fold.add(await api.historyProof(ticket.runId, index, proof, job, signal), job)) return null;
  return fold.fields() ? count : null;
}
export function makeHistoryClient({ api, changed = () => {}, notifyProblem = () => {}, notifyCleanup = () => {} }) {
  let alive = true, generation = 0, reading = null, interests = 0, nextCursor = null;
  let items = [], error = "", loaded = false;
  const removed = new Set(), details = new Map(), leases = new Map(), deleting = new Set();
  const releasing = new Map(), pendingRelease = new Set();
  const acquisitions = new Set(), acknowledged = new Set(), releaseErrors = new Map();
  const notices = new Map();
  let draining = null, retirement = null;
  const notify = () => { if (alive) changed(); };
  function invalidateDetail(id) {
    const record = details.get(id);
    if (record) { record.invalidated = true; details.delete(id); }
  }
  function invalidateDetails() {
    for (const id of details.keys()) invalidateDetail(id);
  }
  function acceptDetail(id, record, succeeded, value) {
    if (!alive || removed.has(id)) throw new Error("History entry unavailable");
    // Both obsolete values and obsolete errors redirect their original waiters.
    if (record.invalidated) return acquireDetail(id);
    if (!succeeded) throw problemError(problemFrom(withStatus(value), { code: "history-open", operation: "inspect", phase: "history", runId: id }));
    return value;
  }
  function acquireDetail(id) {
    if (!alive || removed.has(id)) return Promise.reject(new Error("History entry unavailable"));
    const current = details.get(id);
    if (current) return current.promise;
    const record = { invalidated: false, promise: null };
    record.promise = Promise.resolve().then(() => api.historyDetail(id)).then(
      value => acceptDetail(id, record, true, value),
      error => acceptDetail(id, record, false, error),
    ).finally(() => { if (details.get(id) === record) details.delete(id); });
    details.set(id, record);
    return record.promise;
  }
  const refresh = (more = false) => {
    if (!alive || more && !nextCursor) return Promise.resolve();
    if (reading) return reading;
    const ticket = generation, before = more ? nextCursor : null;
    error = "";
    const task = Promise.resolve().then(() => api.historyList(before)).then(page => {
      if (!alive || ticket !== generation) return;
      if (page.format !== 1 || !Array.isArray(page.items)) throw new Error("Unsupported history response");
      const incoming = page.items.filter(item => !removed.has(item.id)).map(item => {
        const previous = items.find(old => old.id === item.id);
        return previous && sameDraft(previous, item) ? previous : item;
      });
      // Even equal summaries are a new observation of mutable execution evidence.
      if (!more) invalidateDetails();
      items = more ? [...items, ...incoming.filter(item => !items.some(old => old.id === item.id))] : incoming;
      nextCursor = page.nextCursor; loaded = true;
    }).catch(problem => { if (alive && ticket === generation) error = problemText(problemFrom(withStatus(problem), { code: "history-list", phase: "history", more })); }).finally(() => {
      if (reading === task) { reading = null; notify(); }
    });
    reading = task; notify(); return task;
  };
  const release = record => {
    if (!record?.leaseId) return Promise.resolve();
    const key = record.leaseId;
    if (acknowledged.has(key)) return Promise.resolve();
    if (releasing.has(key)) return releasing.get(key);
    leases.set(key, record); pendingRelease.add(key);
    const task = Promise.resolve().then(() => api.historyRelease(record.id, key)).then(() => {
      acknowledged.add(key); leases.delete(key); pendingRelease.delete(key);
      if (releaseErrors.delete(key) && !releaseErrors.size && alive) notifyCleanup(null);
    }, problem => {
      const firstFailure = releaseErrors.size === 0;
      releaseErrors.set(key, problem);
      if (firstFailure && alive) notifyCleanup(cleanupProblem);
      throw problem;
    })
      .finally(() => { if (releasing.get(key) === task) releasing.delete(key); notify(); });
    releasing.set(key, task); return task;
  };
  const cleanupAttempts = () => [...pendingRelease].map(key => release(leases.get(key)));
  const retryCleanup = () => Promise.allSettled(cleanupAttempts());
  const retire = (record, pass) => {
    if (!record?.leaseId || acknowledged.has(record.leaseId)) return;
    if (!pass.has(record.leaseId)) {
      const task = release(record).catch(() => release(record));
      // Late acquisitions may fail before the drain reaches allSettled.
      task.catch(() => {}); pass.set(record.leaseId, task);
    }
  };
  const dispose = () => {
    alive = false; generation++; reading = null; invalidateDetails();
    if (draining) return draining;
    const pass = new Map(); retirement = pass;
    for (const record of leases.values()) retire(record, pass);
    const task = Promise.allSettled([...acquisitions]).then(() => Promise.allSettled([...pass.values()]));
    draining = task;
    task.then(() => { if (draining === task) { draining = null; retirement = null; } });
    return task;
  };
  return {
    state: () => ({ items, error, problems: [...notices.values()], cleanupProblem: releaseErrors.size ? cleanupProblem : null,
      pending: !!reading, loaded, more: !!nextCursor, deleting: new Set(deleting) }),
    notice(id, problem) { notices.set(id, problem); notifyProblem(problem); notify(); },
    retryCleanup,
    refresh, more: () => refresh(true),
    interest() { interests++; refresh(); let owned = true; return () => { if (owned) interests--; owned = false; }; },
    activate() {
      if (!alive) return dispose();
      const cleanup = cleanupAttempts();
      if (interests) cleanup.push(refresh());
      return Promise.allSettled(cleanup);
    },
    detail: acquireDetail,
    async progress(id, signal) {
      if (!alive || removed.has(id)) throw new Error("History entry unavailable");
      const value = await api.historyProgress(id, signal);
      if (!alive || removed.has(id) || signal?.aborted) throw new Error("History entry unavailable");
      return value;
    },
    async open(id) {
      if (!alive || removed.has(id)) throw new Error("History entry unavailable");
      // Track only acquisition/enrollment, never the public continuation that
      // may await retirement. Otherwise disposal and open would await each other.
      let accept, reject;
      const transport = new Promise((yes, no) => { accept = yes; reject = no; });
      const acquisition = transport.then(record => {
        if (!acknowledged.has(record.leaseId)) leases.set(record.leaseId, record);
        if (retirement) retire(record, retirement);
        return record;
      });
      acquisitions.add(acquisition);
      acquisition.then(() => acquisitions.delete(acquisition), () => acquisitions.delete(acquisition));
      try { accept(api.historyOpen(id)); } catch (problem) { reject(problem); }
      const record = await acquisition.catch(error => { throw problemError(problemFrom(withStatus(error), { code: "history-open", operation: "open", phase: "history", runId: id })); });
      if (!alive || removed.has(id)) {
        let cause;
        if (!alive) {
          await dispose(); cause = releaseErrors.get(record.leaseId);
        } else { try { await release(record); } catch (problem) { cause = problem; } }
        throw new Error("History entry unavailable", cause ? { cause } : undefined);
      }
      return record;
    },
    retained: (id, leaseId) => { const record = leases.get(leaseId); return record?.id === id ? record : null; },
    release,
    async remove(id) {
      if (deleting.has(id)) return;
      deleting.add(id); error = ""; notify();
      try {
        await api.historyRemove(id);
        if (!alive) return;
        generation++; reading = null; removed.add(id); invalidateDetail(id); items = items.filter(item => item.id !== id);
      } catch (cause) { const problem = problemFrom(withStatus(cause), { code: "history-delete", phase: "history", runId: id }); if (alive) error = problemText(problem); throw problemError(problem); }
      finally { deleting.delete(id); notify(); }
    },
    // Called synchronously from the issued Run, before awaiting inspections.
    async capture(ticket, contexts, check) {
      // Observe existing release settlements without making them Run work.
      if (alive && pendingRelease.size) void retryCleanup();
      const encoded = encodeHistoryRecipe(ticket.snapshot, ticket.runId, ticket.referenceOrigin);
      const targets = ticket.targets.map(target => ({ id: target.id, host: target.host, filename: target.filename, origin: target.origin,
        ...(contexts.get(target.id) ?? target.context ? { context: contexts.get(target.id) ?? target.context } : {}),
        ...(target.historyRef ? { historyRef: target.historyRef } : {}) }));
      try { await api.historyBegin({ runId: ticket.runId, format: encoded.format, cohortMode: ticket.cohortMode ?? (targets.length > 1 ? "bulk" : "single"),
        targets, recipe: encoded.recipe, resources: encoded.resources, ...(ticket.inputScaling ? { inputScaling: ticket.inputScaling } : {}), ...(ticket.destination ? { destination: ticket.destination } : {}) }); }
      catch (error) { throw problemError(problemFrom(withStatus(error), { code: "history-capture", phase: "capture", runId: ticket.runId, numbers: { images: targets.length } })); }
      for (const target of targets) check(target);
      // Bounded, disk-backed archive uploads; never upstream materialization.
      const files = [...encoded.files]; let next = 0, completed = 0;
      // Drain all already-admitted archive writes before publishing their count.
      const uploads = await Promise.allSettled(Array.from({ length: Math.min(4, files.length) }, async () => {
        while (next < files.length) {
          const [id, file] = files[next++]; for (const target of targets) check(target);
          try { await api.historyBytes(ticket.runId, id, file); completed++; }
          catch (error) {
            const row = Object.entries(encoded.recipe.images).find(([, entry]) => [entry.values, entry.baseline].some(values => values.items.some(item => item.resourceId === id)));
            throw problemError(problemFrom(error, { code: "history-upload", phase: "archive", runId: ticket.runId, resource: file.name,
              parameter: { id: row?.[0], label: row?.[1].metadata.label ?? row?.[0] }, numbers: { total: files.length } }));
          }
        }
      }));
      const failed = uploads.find(result => result.status === "rejected");
      if (failed) { const error = failed.reason; if (error.problem) error.problem = variationProblem(error.problem.code, { ...error.problem, numbers: { ...error.problem.numbers, saved: completed, total: files.length } }); throw error; }
      const prepared = await api.historyPrepare(ticket.runId, targets[0]?.host, ticket.destination?.source);
      for (const target of targets) check(target);
      if (prepared?.id !== ticket.runId || !hash(prepared.manifestDigest) || prepared.targetCount !== targets.length || !natural(prepared.admittedTotal) ||
        prepared.admittedTotal > targets.length * MAX_JOBS_PER_IMAGE || prepared.captureState !== "complete") throw problemError(variationProblem("history-admission-reply", {
        runId: ticket.runId, numbers: { received: prepared?.targetCount ?? 0, expected: targets.length }, detail: "Saved Run admission unavailable" }));
      return prepared;
    },
    async stream(ticket, prepared, contexts, stop, finish) {
      const outcomes = [], controller = new AbortController();
      let next = 0, fenced = false;
      await Promise.all(Array.from({ length: Math.min(VARIATION_TARGET_SLOTS, prepared.targetCount) }, async () => {
        while (next < prepared.targetCount && !fenced && !stop()) {
          const index = next++, target = ticket.targets[index];
          const binding = { manifestDigest: prepared.manifestDigest, destination: ticket.destination ?? target.origin };
          const where = { phase: "submission", runId: ticket.runId, target: targetIdentity(target, index), destination: binding.destination.source };
          const receipt = detail => variationProblem("run-receipt", { ...where, detail });
          let result;
          try {
            result = await api.historyRun(ticket.runId, index, binding, target.host, controller.signal);
            if (!result || result.id !== ticket.runId || result.targetIndex !== index || result.manifestDigest !== binding.manifestDigest ||
              typeof result.requestId !== "string" || !result.requestId || !["confirmed", "partial", "uncertain", "rejected"].includes(result.state) ||
              !["sent", "confirmed", "partial", "unknown", "unsent"].every(key => natural(result.effectCounts?.[key])) ||
              result.planHash !== null && !hash(result.planHash)) throw problemError(receipt("target correlation mismatch"));
          }
          catch (error) {
            const excluded = error.problem?.code === "history-admission" && error.problem?.state === "not-admitted";
            const problem = problemFrom(withStatus(error), { ...where, code: error.status ? "run-receipt" : "run-response-lost" });
            outcomes[index] = { target, problem, uncertain: !error.status };
            // A missing admission can leave later requests parked. Fence before
            // waiting for them, never resend an effect, and keep draining those
            // the server already admitted. Only known zero-job rows aren't in
            // the engine's admission order.
            if (!excluded && !fenced) {
              fenced = true;
              void finish(problemText(problem)).catch(() => controller.abort());
            }
            continue;
          }
          const outcome = outcomes[index] = { target, data: result, uncertain: result.state === "uncertain" };
          if (result.state !== "confirmed") outcome.problem = result.problem ? problemFrom(result.problem, where) : receipt(`target ${result.state}`);
          else try {
            const count = hash(result.planHash) && await verifyTarget(api, ticket, target, index, binding, result, contexts.get(target.id) ?? target.context, controller.signal);
            if (count) outcome.count = count;
            else outcome.problem = receipt("binding, count or operation coverage mismatch");
          } catch (error) { outcome.problem = problemFrom(error, { ...where, code: "run-receipt" }); }
        }
      }));
      return outcomes;
    },
    async finish(id, message) {
      let result;
      try { result = await api.historyFinish(id, message); }
      finally { invalidateDetail(id); if (alive) { generation++; reading = null; await refresh(); } }
      if (error) {
        const refreshProblem = variationProblem("history-refresh", { severity: "warning", phase: "history", runId: id, detail: error });
        notices.set(`refresh:${id}`, refreshProblem); notify(); return { ...result, refreshProblem };
      }
      return result;
    },
    dispose,
  };
}
