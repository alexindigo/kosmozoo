// One feature-private read/mutation owner shared by both presentations. Drafts
// remain in their mounted editor, never in this readonly leased-record cache.
import { encodeHistoryRecipe } from "/shared/features/variations/history-codec.mjs";
import { sameDraft } from "/shared/features/variations/recipe-model.mjs";
import { variationProblem, problemFrom, problemError, problemText } from "/shared/features/variations/problems.mjs";

// Transport failures keep their HTTP status beside the server's reason.
const withStatus = error => error?.problem || !error?.status || String(error.detail ?? "").includes(`HTTP ${error.status}`) ? error
  : { message: `${error.detail || error.message} (HTTP ${error.status})` };
const cleanupProblem = variationProblem("history-cleanup", { phase: "cleanup", severity: "warning" });
export function makeHistoryClient({ api, changed = () => {}, notifyProblem = () => {}, notifyCleanup = () => {} }) {
  let alive = true, generation = 0, reading = null, interests = 0, nextCursor = null;
  let items = [], error = "", loaded = false;
  const removed = new Set(), details = new Map(), leases = new Map(), deleting = new Set();
  const releasing = new Map(), pendingRelease = new Set();
  const acquisitions = new Set(), acknowledged = new Set(), releaseErrors = new Map();
  const notices = new Map();
  let draining = null, retirement = null;
  const notify = () => { if (alive) changed(); };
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
    alive = false; generation++; reading = null; details.clear();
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
    async detail(id) {
      if (!alive || removed.has(id)) throw new Error("History entry unavailable");
      if (!details.has(id)) details.set(id, api.historyDetail(id).catch(error => { details.delete(id); throw problemError(problemFrom(withStatus(error), { code: "history-open", operation: "inspect", phase: "history", runId: id })); }));
      const result = await details.get(id);
      if (!alive || removed.has(id)) throw new Error("History entry unavailable");
      return result;
    },
    async progress(id, signal) {
      if (!alive || removed.has(id)) throw new Error("History entry unavailable");
      // Submission observes live journal facts, never the immutable detail cache.
      const record = await api.historyDetail(id, signal);
      if (!alive || removed.has(id) || signal?.aborted) throw new Error("History entry unavailable");
      return record.submission;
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
        generation++; reading = null; removed.add(id); details.delete(id); items = items.filter(item => item.id !== id);
      } catch (cause) { const problem = problemFrom(withStatus(cause), { code: "history-delete", phase: "history", runId: id }); if (alive) error = problemText(problem); throw problemError(problem); }
      finally { deleting.delete(id); notify(); }
    },
    // Called synchronously from the issued Run, before awaiting inspections.
    async capture(ticket, contexts, check) {
      // Observe existing release settlements without making them Run work.
      if (alive && pendingRelease.size) void retryCleanup();
      const encoded = encodeHistoryRecipe(ticket.snapshot, ticket.runId);
      const targets = ticket.targets.map(target => ({ id: target.id, host: target.host, filename: target.filename, origin: target.origin,
        ...(contexts.get(target.id) ?? target.context ? { context: contexts.get(target.id) ?? target.context } : {}),
        ...(target.historyRef ? { historyRef: target.historyRef } : {}) }));
      try { await api.historyBegin({ runId: ticket.runId, format: encoded.format, cohortMode: ticket.cohortMode ?? (targets.length > 1 ? "bulk" : "single"),
        targets, recipe: encoded.recipe, resources: encoded.resources, ...(ticket.destination ? { destination: ticket.destination } : {}) }); }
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
      return prepared;
    },
    async plans(ticket, prepared, check) {
      const plans = [], leftovers = [];
      if (!Array.isArray(prepared.admission) || prepared.admission.length !== ticket.targets.length) throw problemError(variationProblem("history-admission-reply", { runId: ticket.runId, numbers: { received: prepared.admission?.length ?? 0, expected: ticket.targets.length }, detail: "Saved cohort admission unavailable" }));
      for (const [targetIndex, target] of ticket.targets.entries()) {
        const admission = prepared.admission[targetIndex];
        if (admission.index !== targetIndex) throw problemError(variationProblem("history-admission-reply", { runId: ticket.runId, target: { index: targetIndex, name: target.filename, source: target.host }, numbers: { received: prepared.admission.length, expected: ticket.targets.length }, detail: `Saved cohort admission mismatch at target ${targetIndex}: received ${admission.index}` }));
        if (admission.problem || admission.count <= 0) { leftovers.push({ target, problem: admission.problem ?? { code: "no-work", message: "No work for this image." } }); continue; }
        try {
        check(target);
        // Uploads and planning bind to where the Run executes, not where the image came from.
        const binding = { targetIndex, origin: ticket.destination ?? target.origin, snapshotHash: prepared.snapshotHash };
        const saved = prepared.targets[targetIndex], resources = new Set(Object.values(saved.graphResources));
        for (const entry of Object.values(prepared.recipe.images)) if (entry.values.enabled) for (const item of entry.values.items) {
          resources.add(item.kind === "target" ? `target-${targetIndex}` : item.resourceId);
        }
        for (const resourceId of resources) { check(target); await api.historyMaterialize(ticket.runId, { ...binding, resourceId }); }
        check(target);
        const plan = await api.historyTarget(ticket.runId, binding);
        check(target);
        if (plan.request?.history?.id !== ticket.runId || plan.request.history.snapshotHash !== prepared.snapshotHash ||
          plan.request.history.targetIndex !== targetIndex || plan.planHash !== plan.request.history.planHash) throw problemError(variationProblem("history-binding", { runId: ticket.runId, target: { index: targetIndex, name: target.filename, source: target.host }, operation: "prepared plan", expected: `${ticket.runId}/${targetIndex}/${prepared.snapshotHash}`, actual: `${plan.request?.history?.id}/${plan.request?.history?.targetIndex}/${plan.request?.history?.snapshotHash}`, detail: "Saved target plan binding unavailable (Run ID, target index, snapshot or plan hash)" }));
        plans.push({ ...plan, target });
        } catch (error) { leftovers.push({ target, problem: problemFrom(error, { phase: "preparation", runId: ticket.runId, target: { index: targetIndex, name: target.filename, source: target.host } }) }); }
      }
      return { plans, leftovers };
    },
    async finish(id, message) {
      let result;
      try { result = await api.historyFinish(id, message); }
      finally { details.delete(id); if (alive) { generation++; reading = null; await refresh(); } }
      if (error) {
        const refreshProblem = variationProblem("history-refresh", { severity: "warning", phase: "history", runId: id, detail: error });
        notices.set(`refresh:${id}`, refreshProblem); notify(); return { ...result, refreshProblem };
      }
      return result;
    },
    dispose,
  };
}
