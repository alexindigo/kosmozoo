// Entry-ID intents share one queue; confirmation and read protection are per field.
const fields = new Set(["vote", "favorite", "bookmark", "notes"]);

function normalize(field, value) {
  if (field === "favorite" || field === "bookmark") return value ? true : null;
  if (field === "vote") {
    if (value != null && value !== "up" && value !== "down") throw new Error("invalid vote");
    return value ?? null;
  }
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid notes");
  const notes = Object.fromEntries(Object.entries(value).filter(([, text]) => text != null && text !== ""));
  return Object.keys(notes).length ? notes : null;
}

export function makeJudgments({ entryFor, sourceFor = () => null, isCurrent = () => true, apply, write, onError, onDownVote }) {
  const writes = new Map();
  const reads = new Set();
  let revision = 0;
  const failed = (message) => {
    onError(message);
    return { ok: false, error: message };
  };

  const matches = (record, entry) => record.source === sourceFor(entry.host) && record.outputRevision === (entry.outputRevision ?? 0);
  const stale = "output or source changed; review the current image";
  const current = (id, record) => {
    const entry = entryFor(id);
    return !record.retired && isCurrent(record) && (!entry || matches(record, entry));
  };
  function recordFor(id, entry) {
    let record = writes.get(id);
    if (entry && record && !matches(record, entry)) { record.retired = true; record = null; }
    if (!record) {
      // Capture the address, never retain a live image proxy across awaits.
      record = { host: entry.host, filename: entry.filename, source: sourceFor(entry.host),
        outputRevision: entry.outputRevision ?? 0, fields: {}, held: new Set(), promise: Promise.resolve() };
      writes.set(id, record);
    }
    return record;
  }

  function reclaim(id, record) {
    // Completed history lives only while a draft or an older listing needs it.
    const states = Object.values(record.fields);
    if (record.held.size || states.some((state) => state.active)) return;
    for (const read of reads) {
      if (read.collection === record.host && states.some((state) => state.revision > read.revision)) return;
    }
    if (writes.get(id) === record) writes.delete(id);
  }

  function issue(id, intent, changes, captured) {
    let pending, patch, commandRevision;
    try {
      if (typeof id !== "string") throw new Error("entry ID required");
      const entry = entryFor(id);
      pending = captured ?? writes.get(id);
      if (captured && !current(id, captured)) throw new Error(stale);
      if (entry && !captured && pending && !matches(pending, entry)) pending = null;
      if (!entry && !pending?.held.size && !Object.values(pending?.fields ?? {}).some((f) => f.active)) {
        throw new Error(`entry unavailable: ${id}`);
      }
      if (intent?.type === "toggle") {
        const { field, value } = intent;
        if (!["vote", "favorite", "bookmark"].includes(field)) throw new Error("invalid toggle field");
        if (field === "vote" && value !== "up" && value !== "down") throw new Error("vote toggle needs up or down");
        const current = pending?.fields[field]?.active
          ? pending.fields[field].desired
          : normalize(field, entry ? entry.judgment?.[field] : pending.fields[field]?.desired);
        patch = { [field]: field === "vote" ? (current === value ? null : value) : !current };
      } else if (intent?.type === "note") {
        const { sign, text } = intent;
        if ((sign !== "pos" && sign !== "neg") || typeof text !== "string") throw new Error("invalid note intent");
        if (!entry && !pending.fields.notes) throw new Error(`notes unavailable: ${id}`);
        const notes = pending?.fields.notes?.active
          ? pending.fields.notes.desired
          : entry ? entry.judgment?.notes : pending.fields.notes?.desired;
        patch = { notes: { ...notes, [sign]: text } };
      } else if (intent?.type === "set" && intent.patch && typeof intent.patch === "object") {
        patch = intent.patch;
      } else throw new Error("invalid judgment intent");
      patch = Object.fromEntries(Object.entries(patch).map(([field, value]) => {
        if (!fields.has(field)) throw new Error(`invalid judgment field: ${field}`);
        return [field, normalize(field, value)];
      }));
      if (!Object.keys(patch).length) throw new Error("empty judgment patch");
      pending = captured ?? recordFor(id, entry);
      if (!current(id, pending)) throw new Error(stale);
      const previousVote = pending.fields.vote?.active ? pending.fields.vote.desired
        : normalize("vote", entry ? entry.judgment?.vote : pending.fields.vote?.desired);
      if (onDownVote && patch.vote === "down" && previousVote !== "down") {
        const key = {};
        pending.held.add(key);
        changes.push({ id, filename: pending.filename, vote: previousVote, record: pending, key });
      }
      commandRevision = ++revision;
      for (const [field, value] of Object.entries(patch)) {
        let state = pending.fields[field];
        if (!state?.active) {
          const confirmed = normalize(field, entry ? entry.judgment?.[field] : state?.desired);
          state = pending.fields[field] = { confirmed };
        }
        Object.assign(state, { desired: value, active: true, revision: commandRevision });
      }
      apply(id, patch);
    } catch (error) {
      return Promise.resolve(failed(`judgment failed: ${error.message}`));
    }

    pending.promise = pending.promise.then(async () => {
      let outcome;
      try {
        if (!current(id, pending)) throw new Error(stale);
        await write(pending.host, pending.filename, patch, pending);
        if (!current(id, pending)) throw new Error(stale);
        for (const [field, value] of Object.entries(patch)) pending.fields[field].confirmed = value;
        outcome = { ok: true };
      } catch (error) {
        outcome = failed(`${Object.keys(patch).join("/")} failed: ${pending.filename}: ${error?.message ?? error}`);
      }
      const settled = {};
      for (const field of Object.keys(patch)) {
        const state = pending.fields[field];
        if (state.revision !== commandRevision) continue;
        state.desired = state.confirmed;
        state.active = false;
        // Also invalidate listings begun DURING this request, not just before it.
        state.revision = ++revision;
        settled[field] = state.desired;
      }
      if (current(id, pending)) apply(id, settled);
      reclaim(id, pending);
      return outcome;
    });
    return pending.promise;
  }

  function release(changes) {
    for (const item of changes) {
      item.record.held.delete(item.key);
      reclaim(item.id, item.record);
    }
  }

  function dispatchMany(ids, intent) {
    const requests = ids.map(id => {
      const changes = [];
      return { changes, promise: issue(id, intent, changes) };
    });
    return Promise.all(requests.map(async request => ({ changes: request.changes, result: await request.promise }))).then(results => {
      const accepted = results.flatMap(item => item.result.ok ? item.changes : []);
      release(results.flatMap(item => item.result.ok ? [] : item.changes));
      if (accepted.length) {
        let live = true;
        const dispose = () => { if (live) { live = false; release(accepted); } };
        onDownVote({
          entries: accepted.map(({ id, filename, vote }) => ({ id, filename, vote })),
          dispose,
          undo() {
            if (!live) return Promise.resolve([]);
            // Admit each restore before releasing its captured address, including
            // when the user has navigated away from the original collection.
            const restoring = accepted.map(item => issue(item.id, { type: "set", patch: { vote: item.vote } }, [], item.record));
            dispose();
            return Promise.all(restoring);
          },
        });
      }
      return results.map(item => item.result);
    });
  }

  function dispatch(id, intent) {
    return dispatchMany([id], intent).then(results => results[0]);
  }

  return {
    dispatch,
    dispatchMany,
    retain(id, key) {
      const entry = entryFor(id);
      if (!entry && !writes.get(id)?.fields.notes) return failed(`notes unavailable: ${id}`);
      const record = recordFor(id, entry);
      const notes = record.fields.notes ??= { active: false, revision: 0 };
      if (entry && !notes.active) notes.confirmed = notes.desired = normalize("notes", entry.judgment?.notes);
      record.held.add(key);
      return { ok: true, record };
    },
    release(id, key, record = writes.get(id)) {
      if (!record) return;
      record.held.delete(key);
      reclaim(id, record);
    },
    beginRead(collection) {
      const read = { collection, revision };
      reads.add(read);
      return read;
    },
    endRead(read) {
      if (!reads.delete(read)) return;
      for (const [id, record] of writes) if (record.host === read.collection) reclaim(id, record);
    },
    get size() { return writes.size; },
    current,
    saveNote(id, sign, text, record) { return issue(id, { type: "note", sign, text }, [], record); },
    overlay(id, judgment, read, entry = entryFor(id)) {
      const record = writes.get(id);
      if (record && entry && !matches(record, entry)) {
        record.retired = true;
        writes.delete(id);
        return judgment;
      }
      let result = judgment;
      for (const [field, state] of Object.entries(record?.fields ?? {})) {
        if (state.active || state.revision > read.revision) {
          if (result === judgment) result = { ...judgment };
          if (state.desired == null) delete result[field];
          else result[field] = structuredClone(state.desired);
        } else {
          state.confirmed = state.desired = normalize(field, judgment?.[field]);
        }
      }
      return result;
    },
  };
}
