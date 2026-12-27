// src/settings.mjs — namespaced settings document.
//
// One versioned settings document (replaces the outgoing 22 loose
// `kosmozoo.*` keys). Namespaces: `core.*` for engine/app settings,
// `plugins.<name>.*` for plugin-persisted settings — a plugin persists
// settings without core knowing it exists.

import { join } from "node:path";
import { loadVersioned } from "./state.mjs";
import { writeSerialized, flushSerialized } from "./writer.mjs";

const CURRENT = 1;

// Keep namespace/key dictionaries own-property-only, including __proto__.
function dictionary(data) {
  return Object.assign(Object.create(null), data);
}

function cloneDocument(doc) {
  const copy = structuredClone(doc);
  copy.data = dictionary(copy.data);
  for (const [ns, value] of Object.entries(copy.data)) {
    if (value && typeof value === "object" && !Array.isArray(value)) copy.data[ns] = dictionary(value);
  }
  return copy;
}

function applyPatch(data, ns, fields) {
  const current = Object.hasOwn(data, ns) ? data[ns] : null;
  const values = current && typeof current === "object" && !Array.isArray(current) ? dictionary(current) : dictionary();
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) delete values[key];
    else values[key] = value;
  }
  data[ns] = values;
}

export class Settings {
  #doc;
  #writer;
  #pending = null;
  #tail = Promise.resolve();
  #latest = null;

  // Optional per-instance writer exposes write(bytes)/flush(); normal instances
  // keep the process-wide per-path writer. Initial file creation stays loadVersioned's.
  static async open(stateDir, { writer = null } = {}) {
    const path = join(stateDir, "settings.json");
    const doc = await loadVersioned(path, {
      current: CURRENT,
      empty: () => ({}),
      migrations: {},
    });
    const s = new Settings();
    s.#doc = cloneDocument(doc);
    s.#writer = writer ?? {
      write: bytes => writeSerialized(path, bytes),
      flush: () => flushSerialized(path),
    };
    return s;
  }

  get(ns, key, fallback = null) {
    const n = Object.hasOwn(this.#doc.data, ns) ? this.#doc.data[ns] : null;
    if (!n || !Object.hasOwn(n, key)) return fallback;
    const v = n[key];
    return v !== null && typeof v === "object" ? structuredClone(v) : v;
  }

  getNs(ns) {
    return structuredClone(Object.hasOwn(this.#doc.data, ns) ? this.#doc.data[ns] : {});
  }

  async set(ns, key, value) {
    await this.patch(ns, { [key]: value });
  }

  // Snapshot caller-owned values at admission. Publication waits for durability.
  async patch(ns, fields) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new TypeError("Settings patch must be an object");
    const snapshot = structuredClone(fields);
    await this.#enqueue(data => applyPatch(data, ns, snapshot));
  }

  // Queue a synchronous whole-document mutator, isolated from committed state.
  // Multi-namespace edits (the v7 fold) still land together in one write.
  async update(fn) {
    await this.#enqueue(fn);
  }

  #enqueue(apply) {
    if (!this.#pending) {
      const batch = { operations: [] };
      this.#pending = batch;
      this.#latest = this.#tail.then(() => this.#saveBatch(batch));
      this.#tail = this.#latest.catch(() => {});
    }
    return new Promise((resolve, reject) => {
      this.#pending.operations.push({ apply, resolve, reject });
    });
  }

  async #saveBatch(batch) {
    this.#pending = null;
    let candidate = this.#doc, encoded, lastError;
    const valid = [];
    for (const operation of batch.operations) {
      try {
        const next = cloneDocument(candidate);
        operation.apply(next.data);
        const json = JSON.stringify(next, null, 2);
        // Canonicalize before IO: mutator-retained objects cannot alter either
        // the next operation's base or the eventual published document.
        candidate = cloneDocument(JSON.parse(json));
        encoded = new TextEncoder().encode(json);
        valid.push(operation);
      } catch (error) {
        lastError = error;
        operation.reject(error);
      }
    }
    if (!valid.length) throw lastError;
    try {
      await this.#writer.write(encoded);
      this.#doc = candidate;
      for (const operation of valid) operation.resolve();
    } catch (error) {
      for (const operation of valid) operation.reject(error);
      throw error;
    }
  }

  // Includes queued mutations not yet passed to the writer. Like writer.flush,
  // this captures the latest batch frontier, not all historical failures.
  flush() { return this.#latest ?? this.#writer.flush(); }
}
