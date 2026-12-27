// Plain persistence ownership. Views keep their local choices; only receipts
// establish saved state. Each namespace has one lane, including multi-key edits.
export function snapshotSettings(value) {
  if (Array.isArray(value)) return value.map(snapshotSettings);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, snapshotSettings(item)]));
  return value;
}

// Native inputs have already changed when change fires. Confirmation-first
// controls restore their current projection before forwarding the desired value.
export function requestConfirmedSetting(value, restore, request) {
  restore();
  return request(value);
}

export function mutationFailure(error, presentation, report, live = true) {
  const retained = presentation.retained === false ? "Previous confirmed value retained" : "Local choice retained for this session";
  const message = `${presentation.label} not saved: ${error?.message ?? error}. ${retained}; repeat the change to retry.`;
  return { ok: false, error, slot: live ? report(message) : null, stale: !live };
}

export function makeEditGeneration(isLive = () => true) {
  let generation = 0;
  function next() { return ++generation; }
  function current(ticket) { return isLive() && ticket === generation; }
  return { next, current };
}

export function makeSettingsPersistence({ save, report, clear, isLive = () => true }) {
  const namespaces = new Map();
  let disposed = false;
  function live() { return !disposed && isLive(); }
  function namespace(ns) {
    if (!namespaces.has(ns)) namespaces.set(ns, { tail: Promise.resolve(), fields: new Map(), failures: new Set() });
    return namespaces.get(ns);
  }
  function seed(ns, values) {
    const state = namespace(ns);
    for (const [key, value] of Object.entries(values)) if (!state.fields.has(key)) {
      state.fields.set(key, { revision: 0, desired: snapshotSettings(value), confirmed: snapshotSettings(value), pending: false, failed: null });
    }
  }
  function field(ns, key) {
    const value = namespace(ns).fields.get(key);
    return value && { ...value, desired: snapshotSettings(value.desired), confirmed: snapshotSettings(value.confirmed) };
  }
  function keys(ns) { return [...namespace(ns).fields.keys()]; }
  function recover(state, keys) {
    for (const failure of state.failures) {
      for (const key of keys) failure.keys.delete(key);
      if (!failure.keys.size) { clear(failure.slot); state.failures.delete(failure); }
    }
  }
  function patch(ns, fields, presentation) {
    if (!live()) return Promise.resolve({ ok: false, stale: true });
    const state = namespace(ns), values = snapshotSettings(fields), revisions = new Map();
    for (const [key, desired] of Object.entries(values)) {
      const prior = state.fields.get(key) ?? { revision: 0, confirmed: undefined, failed: null };
      const revision = prior.revision + 1;
      state.fields.set(key, { ...prior, revision, desired, pending: true });
      revisions.set(key, revision);
    }
    async function settle() {
      if (!live()) return { ok: false, stale: true };
      try {
        const saved = await save(ns, snapshotSettings(values));
        if (!live()) return { ok: true, saved, stale: true, current: [] };
        const current = [];
        for (const [key, revision] of revisions) {
          const entry = state.fields.get(key);
          entry.confirmed = snapshotSettings(values[key]);
          if (entry.revision !== revision) continue;
          entry.pending = false; entry.failed = null; current.push(key);
        }
        recover(state, current);
        return { ok: true, saved, current, stale: current.length !== revisions.size };
      } catch (error) {
        const result = mutationFailure(error, presentation, report, live());
        if (live()) {
          state.failures.add({ slot: result.slot, keys: new Set(revisions.keys()) });
          for (const [key, revision] of revisions) {
            const entry = state.fields.get(key);
            if (entry.revision === revision) { entry.pending = false; entry.failed = result; }
          }
        }
        return result;
      }
    }
    const task = state.tail.then(settle);
    state.tail = task;
    return task;
  }
  function dispose() { disposed = true; }
  return { patch, seed, field, keys, dispose };
}

// Dirty revisions start at the local edit, not at debounce admission. A held
// acknowledgement therefore cannot consume an edit whose timer has not fired.
export function makeDebouncedSettings({ save, schedule = setTimeout, cancel = clearTimeout, delay = 400 }) {
  const dirty = new Map();
  let revision = 0, timer = null, disposed = false;
  function set(key, value) {
    if (disposed) return;
    dirty.set(key, { revision: ++revision, value: snapshotSettings(value) });
    cancel(timer); timer = schedule(flush, delay);
  }
  async function flush() {
    cancel(timer); timer = null;
    if (disposed) return { ok: false, stale: true };
    const captured = new Map(dirty);
    if (!captured.size) return { ok: true, current: [] };
    const result = await save(Object.fromEntries([...captured].map(([key, entry]) => [key, entry.value])));
    if (disposed) return { ...result, stale: true };
    if (result.ok) for (const [key, entry] of captured) {
      if ((!result.current || result.current.includes(key)) && dirty.get(key)?.revision === entry.revision) dirty.delete(key);
    }
    return result;
  }
  function pending() { return [...dirty.keys()]; }
  function dispose() { disposed = true; cancel(timer); timer = null; }
  return { set, flush, pending, dispose };
}
