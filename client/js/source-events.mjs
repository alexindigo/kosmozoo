// Version1 authoritative source snapshots. Validation precedes every consumer write.
import { validRanges, subtractRanges, equalRanges } from './sequence-ranges.mjs';
const integer = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === "string" && value.length > 0;
const record = value => value && typeof value === "object" && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Reflect.ownKeys(value).every(key => typeof key === "string" && Object.getOwnPropertyDescriptor(value, key).enumerable &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"));
const shape = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function validSourceVersion(value) {
  return shape(value, ["epoch", "incarnation", "attributesRevision"]) && text(value.epoch) &&
    text(value.incarnation) && integer(value.attributesRevision);
}

export const validSourceCursor = value => shape(value, ["epoch", "revision"]) && text(value.epoch) && integer(value.revision);
export const validArrivals = value => value === null || shape(value, ["sequence", "latestVisibleSeq"]) &&
  integer(value.sequence) && integer(value.latestVisibleSeq) && value.latestVisibleSeq <= value.sequence;
export const validItemArrivals = value => value === null ||
  (shape(value, ['sequence','latestVisibleSeq','revision','visibleRanges']) ||
    shape(value, ['sequence','latestVisibleSeq','revision','visibleRanges','downVotedRanges','upVotedRanges'])) &&
  integer(value.sequence) && integer(value.revision) && value.revision > 0 && integer(value.latestVisibleSeq) &&
  validRanges(value.visibleRanges, value.sequence) && value.latestVisibleSeq === (value.visibleRanges.at(-1)?.[1] ?? 0) &&
  (!Object.hasOwn(value, 'downVotedRanges') ||
    [value.downVotedRanges, value.upVotedRanges].every(ranges => validRanges(ranges, value.sequence) &&
      subtractRanges(ranges, value.visibleRanges).length === 0) &&
    equalRanges(subtractRanges(value.downVotedRanges, value.upVotedRanges), value.downVotedRanges));

export function compareSourceVersions(a, b) {
  if (!validSourceVersion(a) || !validSourceVersion(b) || a.epoch !== b.epoch || a.incarnation !== b.incarnation) return null;
  return Math.sign(a.attributesRevision - b.attributesRevision);
}

const validCapabilities = value => value === null ||
  shape(value, ["list", "read", "add", "rename", "delete", "subfolders"]) &&
  [value.list, value.read, value.add, value.rename].every(flag => typeof flag === "boolean") &&
  [false, "trash", "unlink", "hide"].includes(value.delete) &&
  shape(value.subfolders, ["supported", "reason"]) && [null, true, false].includes(value.subfolders.supported) &&
  (value.subfolders.reason === null || typeof value.subfolders.reason === "string");
const registryFields = ["online", "capabilities", "stale"];
const hasRegistryObservation = source => registryFields.some(key => Object.hasOwn(source, key));
export const validRegistryObservation = source => registryFields.every(key => Object.hasOwn(source, key)) &&
  [null, true, false].includes(source.online) && validCapabilities(source.capabilities) && typeof source.stale === "boolean";

export function validateSourceSnapshot(frame, { items = false } = {}) {
  const invalid = () => { throw new Error("Invalid source snapshot; full resynchronization required"); };
  if (!shape(frame, ["version", "epoch", "revision", "sources"]) || frame.version !== 1 || !text(frame.epoch) ||
      !integer(frame.revision) || !record(frame.sources)) invalid();
  for (const [id, source] of Object.entries(frame.sources)) {
    if (!record(source)) invalid();
    const fields = ["address", "kind", "incarnation", "pinned", "autoRefresh", "sourceVersion", "activity"];
    if (hasRegistryObservation(source)) {
      if (!validRegistryObservation(source)) invalid();
      fields.push(...registryFields);
    }
    const arrivalsValid = shape(source, [...fields, 'arrivals']) && (items === true ? validItemArrivals(source.arrivals)
      : validArrivals(source.arrivals) || items === 'optional' && validItemArrivals(source.arrivals));
    if (!text(id) || !((items !== true && shape(source, fields)) || arrivalsValid) ||
        !text(source.address) || !["folder", "comfy"].includes(source.kind) || !text(source.incarnation) ||
        typeof source.pinned !== "boolean" || typeof source.autoRefresh !== "boolean" || !validSourceVersion(source.sourceVersion) ||
        source.sourceVersion.epoch !== frame.epoch || source.sourceVersion.incarnation !== source.incarnation ||
        source.address.startsWith("folder:") !== (source.kind === "folder")) invalid();
    const a = source.activity;
    if (source.kind === "folder") {
      if (!shape(a, ["supported", "reason"]) || a.supported !== false || !text(a.reason)) invalid();
      continue;
    }
    const activityFields = ["epoch", "supported", "state", "sampledAt", "runningCount", "queuedCount", "runningPromptId", "progress",
      "terminalRevision", "resyncRevision", "historyGap", "error"];
    const enriched = shape(a, [...activityFields, "progressBasis", "workflow", "workflowReason"]);
    if (!(shape(a, activityFields) || enriched) || a.supported !== true || !text(a.epoch) ||
        !["unknown", "idle", "running", "disconnected"].includes(a.state) ||
        !(a.sampledAt === null || Number.isFinite(a.sampledAt)) || !integer(a.runningCount) || !integer(a.queuedCount) ||
        !(a.runningPromptId === null || text(a.runningPromptId)) || !integer(a.terminalRevision) || !integer(a.resyncRevision) ||
        typeof a.historyGap !== "boolean" || !(a.error === null || typeof a.error === "string")) invalid();
    if (a.progress !== null && (!shape(a.progress, ["value", "max", "fraction"]) || !Number.isFinite(a.progress.value) ||
        a.progress.value < 0 || !Number.isFinite(a.progress.max) || a.progress.max <= 0 || !Number.isFinite(a.progress.fraction) ||
        a.progress.fraction < 0 || a.progress.fraction > 1)) invalid();
    if (enriched) {
      if (![null, "exact", "log"].includes(a.progressBasis) ||
          (a.progress === null) !== (a.progressBasis === null) ||
          !["other-client", "unavailable"].includes(a.workflowReason)) invalid();
      const w = a.workflow;
      if (w !== null && (!shape(w, ["promptId", "done", "total", "fraction", "basis"]) ||
          a.state !== "running" || a.runningCount !== 1 || w.promptId !== a.runningPromptId ||
          w.basis !== "graph+events" || !integer(w.total) || w.total === 0 ||
          !Number.isFinite(w.done) || w.done < 0 || w.done >= w.total ||
          !Number.isFinite(w.fraction) || w.fraction < 0 || w.fraction >= 1 ||
          Math.abs(w.fraction - w.done / w.total) > Number.EPSILON)) invalid();
    }
  }
  return frame;
}

// The adapter closes native retry before owning a single capped/jittered retry.
export function subscribeSources({ onSnapshot, onConnection }, { createEventSource = url => new EventSource(url),
  setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random, items = false,
  url = items ? '/api/events?arrivals=items-v1' : "/api/events" } = {}) {
  let retired = false, generation = 0, source = null, timer = null, errors = 0;
  const close = () => { generation++; const previous = source; source = null; previous?.close(); };
  const failed = error => {
    if (retired || timer !== null) return;
    close(); onConnection("reconnecting", error);
    const delay = Math.min(30000, 1000 * 2 ** Math.min(errors++, 5) * (.8 + .4 * random()));
    timer = setTimer(() => { timer = null; connect(); }, delay);
  };
  function connect() {
    if (retired) return;
    const own = ++generation;
    onConnection("connecting");
    try {
      const instance = createEventSource(url); source = instance;
      const current = () => !retired && generation === own && source === instance;
      instance.addEventListener("sources", event => {
        if (!current()) return;
        try {
          const snapshot = validateSourceSnapshot(JSON.parse(event.data), { items });
          if (event.lastEventId !== `${snapshot.epoch}:${snapshot.revision}` || onSnapshot(snapshot) === false) {
            throw new Error("Source snapshot ordering requires resynchronization");
          }
          if (!current()) return;
          errors = 0; onConnection("ready");
        } catch (error) { if (current()) failed(error); }
      });
      instance.onerror = () => { if (current()) failed(new Error("Source event delivery disconnected")); };
    } catch (error) { if (!retired && generation === own) failed(error); }
  }
  const dispose = () => { if (retired) return; retired = true; clearTimer(timer); timer = null; close(); };
  dispose.resync = () => failed(new Error("Full source resynchronization requested"));
  connect();
  return dispose;
}
