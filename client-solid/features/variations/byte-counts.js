import { createSignal } from "solid-js";

// One modal-session owner. Records are reactive per exact address (including
// origin/root/lease); virtual tiles don't own the request or its result.
export function makeByteCounts({ head, maxInFlight = 1 }) {
  const records = new Map(), queued = new Set(), active = new Set();
  let disposed = false;

  function recordFor(address) {
    let record = records.get(address);
    if (!record) {
      const [read, write] = createSignal(null);
      record = { read, write, generation: 0, pending: null };
      records.set(address, record);
    }
    return record;
  }

  function bytes(address) {
    return !disposed && address ? recordFor(address).read() : null;
  }

  async function run(job) {
    const { record, address, generation, controller } = job;
    let count = null;
    try {
      const value = await head(address, { signal: controller.signal });
      if (Number.isSafeInteger(value) && value > 0) count = value;
    } catch { /* dimensions remain available; the next demand can retry */ }
    active.delete(job);
    if (disposed || record.generation !== generation) count = null;
    else {
      record.pending = null;
      record.write(count);
    }
    job.resolve(count);
    pump();
  }

  function pump() {
    while (!disposed && active.size < maxInFlight && queued.size) {
      const job = [...queued].at(-1);
      queued.delete(job);
      job.controller = new AbortController();
      active.add(job);
      void run(job);
    }
  }

  function request(address) {
    if (disposed || !address) return Promise.resolve(null);
    const record = recordFor(address), count = record.read();
    if (count != null) return Promise.resolve(count);
    if (record.pending) return record.pending.promise;
    const { promise, resolve } = Promise.withResolvers();
    const job = { address, record, generation: record.generation, promise, resolve };
    record.pending = job;
    queued.add(job);
    pump();
    return promise;
  }

  function invalidate(address) {
    const record = records.get(address);
    if (!record) return;
    record.generation++;
    if (queued.delete(record.pending)) record.pending.resolve(null);
    record.pending = null;
    record.write(null);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const job of queued) job.resolve(null);
    queued.clear();
    for (const job of active) {
      job.controller.abort();
      job.resolve(null);
    }
    active.clear();
    for (const record of records.values()) record.write(null);
    records.clear();
  }

  return { bytes, request, invalidate, dispose };
}
