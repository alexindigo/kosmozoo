// src/writer.mjs — one serialized writer per JSON document.
//
// The lost-write race (audit C2): sync stringify → async tmp write → rename
// from overlapping callers (PUT loops, two tabs) lands renames in the wrong
// order and an older snapshot wins. Here every write to one path chains on
// the previous one, and payloads queued while a write is in flight coalesce
// — only the LATEST payload is written after the in-flight write completes.
//
// atomicWrite (state.mjs) stays the durability primitive; it is only ever
// called from here.

import { atomicWrite } from "./state.mjs";

export class SerializedWriter {
  #path;
  #write;
  #tail = Promise.resolve();
  #pending = null;
  #latest = Promise.resolve();

  constructor(path, write = atomicWrite) {
    this.#path = path;
    this.#write = write; // injectable for tests
  }

  // Calls sharing a pending batch share its physical write receipt. Only the
  // latest bytes in that batch land; an in-flight batch cannot be superseded.
  write(bytes) {
    if (this.#pending) {
      this.#pending.bytes = bytes;
      return this.#pending.receipt;
    }
    const batch = { bytes, receipt: null };
    batch.receipt = this.#tail.then(() => this.#writeBatch(batch));
    this.#pending = batch;
    this.#latest = batch.receipt;
    this.#tail = batch.receipt.catch(() => {}); // scheduling recovery, not a receipt
    return batch.receipt;
  }

  async #writeBatch(batch) {
    this.#pending = null;
    await this.#write(this.#path, batch.bytes);
  }

  // Capture the latest requested durable frontier, including prior serialization.
  // Its failure stays observable until a newer batch supersedes it; this is not
  // an aggregate of historical failures, and never changes older caller receipts.
  flush() { return this.#latest; }
}

// The process-wide registry: even unrelated call sites into the same path
// serialize against each other.
const writers = new Map();

export function writeSerialized(path, bytes) {
  let w = writers.get(path);
  if (!w) {
    w = new SerializedWriter(path);
    writers.set(path, w);
  }
  return w.write(bytes);
}

export function flushSerialized(path) { return writers.get(path)?.flush() ?? Promise.resolve(); }
