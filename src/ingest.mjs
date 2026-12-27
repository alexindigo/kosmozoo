// src/ingest.mjs — the ONLY module that turns bytes into rows.
//
// One ingestion path: bytes → hash → cache → content (+extract when the
// content row's ext is stale) → entry. The prefetch walk is this path
// running ahead of the user; the bytes routes are this path running on
// demand. Revalidation is a method here (instance clock, no module globals).

import { sha256 } from "./cache.mjs";
import { backingFor as defaultBackingFor, validEntryName, makeCollectionLifecycle } from "./backings/index.mjs";
import { bounded, cancelled } from "./backings/inventory.mjs";
import { archiveWorkflowMeta, metaFromBytes, imageDims, EXTRACTOR_VERSION } from "./extractor.mjs";
import { isResourceRoot } from "./parameters.mjs";

const DEFAULT_REVALIDATE_MS = 60_000;

// History names a producer, not immutable bytes. Only a fresh backing stat
// matching the hashed read can authorize attaching that producer's graph.
export function archiveWorkflowSourceState({ stamp, readStamp, size }, source) {
  const expectedStamp = stamp ?? readStamp;
  if ((expectedStamp && source?.stamp && expectedStamp !== source.stamp) ||
      (Number.isSafeInteger(source?.size) && source.size >= 0 && source.size !== size)) return "replaced";
  if (!expectedStamp || !source?.stamp || !Number.isSafeInteger(source.size) || source.size < 0) return "unknown";
  return "matching";
}

const REVALIDATION_CLOCK = {
  now: () => performance.now(),
  set(fn, delay) { const timer = setTimeout(fn, delay); Deno.unrefTimer(timer); return timer; },
  clear: clearTimeout,
};
// Dims live in the first bytes of the file: PNG IHDR at 16–24, GIF at 6–10,
// WebP VP8/VP8L/VP8X within the first 30, JPEG SOF usually within the first
// few KB — a 64 KB head covers the usual case; the full ingest is the
// fallback for the rest (§4.2).
const DIMS_HEAD_BYTES = 65_536;
// per-host cap on concurrent backing reads (the read gate below)
const MAX_INFLIGHT_PER_HOST = 4;
const MAX_BACKGROUND_PER_HOST = MAX_INFLIGHT_PER_HOST - 1;
const MAX_REVALIDATE_QUEUE_PER_HOST = 64;
const OUTPUT_VERIFY_MS = 10_000;
const SUPERSEDED = Symbol("output observation superseded");
// undefined: no accepted inventory yet; null: an accepted absence.
export function sameOutputObservation(before, after, reported) {
  if (before === undefined) {
    if (after === undefined) return true;
    before = reported;
  }
  if (before == null || after == null) return before === after;
  return before.stamp === after.stamp && before.size === after.size;
}

const outputIndexes = new WeakMap();
function outputObservation(snapshot, name) {
  if (snapshot == null) return undefined;
  let index = outputIndexes.get(snapshot);
  if (!index) {
    index = new Map(snapshot.items.map(item => [item.name, item]));
    outputIndexes.set(snapshot, index);
  }
  return index.get(name) ?? null;
}
const verifiedBytes = (r, stamp, size) => r.stamp === stamp &&
  (size == null || r.bytes.length === size) && (r.size == null || r.bytes.length === r.size);

// Absence is a version too. Null fields normalize old/unverified rows, but a
// row with no hash is still distinct from no row at all.
export function sameResourceVersion(actual, expected) {
  if (actual == null || expected == null) return actual === expected;
  return (actual.hash ?? null) === (expected.hash ?? null) &&
    (actual.stamp ?? null) === (expected.stamp ?? null);
}

export function resourceReadAccepted(actual, expected, received) {
  return sameResourceVersion(actual, expected) || sameResourceVersion(actual, received);
}

export class Ingest {
  #store;
  #hosts;
  #cache;
  #revalidateMs;
  #inflight = new Map(); // "<collection>\0<name>\0<kind>" -> flight (single-flight)
  #extractions = new Map(); // content hash -> pending extractor result (aliases share work)
  #outputChecks = new Map(); // incarnation/name/stamp -> verified body flight
  #lastCheck = new Map(); // [incarnation, source, root, name] -> { token, expires }, in deadline order
  #scheduledRevalidations = new Map(); // same key, retained through revalidation settlement
  #revalidationHosts = new Map(); // addr -> { queued, active }
  #maxRevalidateQueuePerHost;
  #cooldownTimer;
  #clock;
  // the read gate: one lane per backing address, two classes. "high" is a
  // human waiting on this exact image (the bytes route); "low" is
  // background work (prefetch, revalidation). The next free slot always
  // goes to a high-class waiter; low operations cannot occupy the fourth slot.
  // "the engine is busy" becomes latency on
  // background work, never an error on a user-visible image.
  #lanes = new Map(); // addr -> { high: [], low: [], inflight: 0 }
  #capture;
  #isCurrent;
  #backingFor;
  #binding;
  #observedInventory;
  #lifetime;

  constructor(store, hosts, { cache, revalidateMs = DEFAULT_REVALIDATE_MS, revalidationClock = REVALIDATION_CLOCK,
    maxRevalidateQueuePerHost = MAX_REVALIDATE_QUEUE_PER_HOST,
    capture, isCurrent, backingFor = defaultBackingFor, binding, lifetime, observedInventory = () => null }) {
    this.#store = store;
    this.#hosts = hosts;
    this.#cache = cache;
    this.#revalidateMs = revalidateMs;
    this.#maxRevalidateQueuePerHost = maxRevalidateQueuePerHost;
    this.#clock = revalidationClock;
    const lifecycle = capture && isCurrent ? null : makeCollectionLifecycle(hosts, token => this.retireRevalidation(token),
      { incarnationOf: (id, address) => store.collectionIncarnation?.(id, address) });
    this.#capture = capture ?? lifecycle.capture;
    const current = isCurrent ?? lifecycle.isCurrent;
    this.#isCurrent = token => !lifetime?.signal.aborted && current(token);
    this.#backingFor = backingFor;
    this.#binding = binding;
    this.#lifetime = lifetime;
    this.#observedInventory = observedInventory;
    lifetime?.signal.addEventListener("abort", () => {
      this.#lastCheck.clear();
      this.#clearCooldownTimer();
      this.#cancelScheduledRevalidations();
    }, { once: true });
  }

  #assertCurrent(token) { if (!this.#isCurrent(token)) throw cancelled(); }
  #cancelled() { return { status: 499, cancelled: true }; }

  #lane(addr) {
    let l = this.#lanes.get(addr);
    if (!l) {
      l = { high: [], low: [], inflight: 0, background: 0 };
      this.#lanes.set(addr, l);
    }
    return l;
  }

  #pump(addr) {
    const l = this.#lane(addr);
    while (l.inflight < MAX_INFLIGHT_PER_HOST) {
      const job = l.high.shift() ?? (l.background < MAX_BACKGROUND_PER_HOST ? l.low.shift() : null);
      if (!job) return;
      l.inflight++;
      const background = job.priority === "low";
      if (background) l.background++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          l.inflight--;
          if (background) l.background--;
          this.#pump(addr);
        });
    }
  }

  // A high-priority caller joining an existing flight can promote its queued
  // operation. An aborted waiter releases its queue entry, never a running slot.
  #runGated(addr, priority, run, flight, signal) {
    if (signal?.aborted) return Promise.resolve(this.#cancelled());
    const l = this.#lane(addr);
    return new Promise((resolve, reject) => {
      const cancelQueued = () => {
        const queue = l[job.priority];
        const i = queue.indexOf(job);
        if (i < 0) return;
        queue.splice(i, 1);
        resolve(this.#cancelled());
      };
      const fn = () => {
        signal?.removeEventListener("abort", cancelQueued);
        return signal?.aborted ? this.#cancelled() : run();
      };
      const job = { priority, resolve, reject, fn };
      l[priority].push(job);
      signal?.addEventListener("abort", cancelQueued, { once: true });
      if (flight) {
        flight.upgrade = () => {
          const i = l.low.indexOf(job);
          if (i < 0) return; // already started (or already upgraded)
          l.low.splice(i, 1);
          job.priority = "high";
          l.high.push(job);
          flight.priority = "high";
          this.#pump(addr);
        };
      }
      this.#pump(addr);
    });
  }

  #readGated(addr, name, kind, opts, priority, flight = null, token = null) {
    const read = async () => {
      if (token && !this.#isCurrent(token)) return this.#cancelled();
      const reply = await this.#backingFor(addr).read(addr, name, kind, opts);
      // The slot owns the body too: response headers do not complete a read.
      const bytes = new Uint8Array(await new Response(reply.body).arrayBuffer());
      return { ...reply, bytes };
    };
    return this.#runGated(addr, priority, read, flight, opts?.signal);
  }

  #statGated(addr, name, kind, priority, token, { signal = this.#lifetime?.signal, flight } = {}) {
    const stat = () => this.#isCurrent(token) ? this.#backingFor(addr).stat(addr, name, kind, { signal }) : null;
    return this.#runGated(addr, priority, stat, flight, signal);
  }

  // bytes → hash → cache → content (+extract when stale) → entry. Returns
  // the hash. `kind` is the resource root: 'output' entries are inventory/
  // extraction owners; 'input'/'temp' are root-keyed cache rows, never extracted.
  async ingest(collection, name, kind, { bytes, stamp = null, token = this.#capture(collection),
    expected, current = () => true, extract = true, flight = null }) {
    if (!isResourceRoot(kind)) throw new TypeError(`unknown resource root: ${kind}`);
    this.#assertCurrent(token);
    if (!validEntryName(token.address, name)) throw new TypeError("bad entry path");
    if (kind === "output") expected ??= this.#store.outputVersion(collection, name);
    else if (expected === undefined) expected = this.#recorded(collection, name, kind);
    const hash = await sha256(bytes);
    this.#assertCurrent(token);
    await this.#cache.put(hash, bytes);
    this.#assertCurrent(token);
    const dims = imageDims(bytes);
    if (kind !== "output") {
      // No await between ownership checks and the synchronous named-row write.
      if (!current() || !resourceReadAccepted(this.#recorded(collection, name, kind), expected, { hash, stamp })) throw cancelled();
      this.#assertCurrent(token);
      this.#store.resourceCachePut(collection, name, kind, hash, stamp, bytes.length, dims);
      return hash;
    }
    if (!current()) throw cancelled();
    if (!await this.#store.ingestFile(collection, name, hash, bytes.length, { stamp, dims, expected })) {
      // Another read may already have published these exact bytes. Accept that
      // success without rewriting its row or reviving an intervening deletion.
      this.#assertCurrent(token);
      const recorded = this.#store.outputVersion(collection, name);
      if (!current() || recorded.state === "gone" || !sameResourceVersion(recorded, { hash, stamp })) throw cancelled();
    }
    if (extract) await this.#extractIfStale(collection, name, hash, bytes, token, stamp, flight);
    return hash;
  }

  // A recorded hash alone is not a current metadata record. Foreground reads
  // and every byte-acquisition path use the same content-version contract.
  metadataFresh(collection, name) {
    return this.#metadataFresh(this.#store.hashFor(collection, name));
  }

  #metadataFresh(hash) {
    return !!hash && this.#store.contentGet(hash)?.ext >= EXTRACTOR_VERSION;
  }

  // Extraction staleness is decided HERE and only here. Parsing is shared by
  // content, not mutable names; each waiter fences its own source and hash
  // before publishing. The first current waiter commits for all content aliases.
  async #extractIfStale(collection, name, hash, bytes, token, readStamp = null, flight = null) {
    this.#assertCurrent(token);
    if (this.#metadataFresh(hash)) return;
    const recorded = this.#store.fileInfo(collection, name);
    if (recorded?.hash !== hash) return;
    const sourceBytes = { stamp: recorded.stamp, readStamp, size: bytes.length };
    let extraction = this.#extractions.get(hash);
    if (!extraction) {
      extraction = metaFromBytes(bytes, name);
      this.#extractions.set(hash, extraction);
    }
    let result;
    try { result = await extraction; }
    finally { if (this.#extractions.get(hash) === extraction) this.#extractions.delete(hash); }
    this.#assertCurrent(token);
    if (this.#store.hashFor(collection, name) !== hash || this.#metadataFresh(hash)) return;
    let [meta, hasWorkflow, embeddedGraph] = result;
    let graph = null;
    if (meta?.archive && !embeddedGraph) {
      // Unlike parsing, this lookup belongs to the source and output path.
      const client = this.#binding?.(token.address);
      graph = client
        ? await client.historyPromptForOutput?.(name, { signal: this.#lifetime?.signal })
        : await this.#backingFor(token.address).historyPromptForOutput?.(token.address, name);
      this.#assertCurrent(token);
      if (this.#store.hashFor(collection, name) !== hash || this.#metadataFresh(hash) && !graph) return;
      if (graph) {
        let source = null;
        try { source = await this.#statGated(token.address, name, "output", flight?.priority ?? "low", token, { flight }); }
        catch { /* Optional provenance: same archive-only fallback as failed history. */ }
        this.#assertCurrent(token);
        const current = this.#store.fileInfo(collection, name);
        if (current?.hash !== hash || current.stamp !== recorded.stamp) return;
        if (this.#store.contentGet(hash)?.has_workflow) return;
        const sourceState = archiveWorkflowSourceState(sourceBytes, source);
        if (sourceState === "matching") {
          meta = archiveWorkflowMeta(meta.archive, graph);
          hasWorkflow = true;
        } else {
          // Replaced bytes will get their own extraction. Unknown evidence uses
          // today's final archive-only extraction, just like missing history.
          graph = null;
        }
      }
    }
    await this.#store.metaPut(collection, name, meta, { hasWorkflow, ext: EXTRACTOR_VERSION, graph });
  }

  // Dims without full ingestion (pass 1): hash-bound facts short-circuit or
  // recover from that hash's cache. Only hashless entries use provisional
  // ranged heads. No upstream full ingest, cache write or extraction.
  // status 404 means the source lost the file (the
  // prefetch acts on it exactly like pass 2 would).
  dims(collection, name, kind = "output", options = {}) {
    const run = () => this.#dims(collection, name, kind, options);
    return this.#lifetime ? this.#lifetime.run(`dimensions ${collection}/${name}`, run) : run();
  }

  async #dims(collection, name, kind, { priority = "low" } = {}) {
    if (!isResourceRoot(kind)) return { status: 400, dims: null };
    const token = this.#capture(collection), addr = token?.address;
    if (!token || !this.#isCurrent(token)) return { ...this.#cancelled(), dims: null };
    if (!validEntryName(addr, name)) return { status: 400, dims: null };
    const known = this.#store.entryDims(collection, name, kind);
    if (known) return { status: 200, dims: known };
    const hash = this.#recorded(collection, name, kind)?.hash;
    if (hash) {
      // A mutable named head cannot say anything about already-hashed bytes.
      // Dimension-only interest recovers only from that exact cache object.
      const bytes = await this.#cache.get(hash);
      if (!this.#isCurrent(token)) return { ...this.#cancelled(), dims: null };
      if (this.#recorded(collection, name, kind)?.hash === hash && bytes) {
        this.#store.contentDimsPut(hash, imageDims(bytes));
      }
      return { status: 200, dims: this.#store.entryDims(collection, name, kind) };
    }
    if (!addr) return { status: 404, dims: null };
    const r = await this.#readGated(addr, name, kind, { range: [0, DIMS_HEAD_BYTES - 1] }, priority, null, token);
    if (!this.#isCurrent(token)) return { ...this.#cancelled(), dims: null };
    // Full ingestion may have won while this provisional read held its body.
    if (this.#recorded(collection, name, kind)?.hash) {
      return { status: 200, dims: this.#store.entryDims(collection, name, kind) };
    }
    if (r.status !== 200 && r.status !== 206) return { status: r.status, dims: null };
    const bytes = r.bytes;
    if (!this.#isCurrent(token)) return { ...this.#cancelled(), dims: null };
    const dims = imageDims(bytes);
    if (dims) this.#store.entryDimsPut(collection, name, dims, kind);
    return { status: r.status, dims };
  }

  // Read-through: entry has a hash and the cache has the bytes → serve;
  // else read from the backing → ingest → serve. Single-flight per
  // (collection, name, kind): concurrent callers share one backing read.
  // priority: "high" = a human is waiting on this image (the bytes route) —
  // the read gate serves it before background work.
  // Resolves { hash, bytes, status: 200 } or { status } (backing said no).
  async ensure(collection, name, kind = "output", { priority = "low", fresh = false } = {}) {
    if (!isResourceRoot(kind)) return { status: 400 };
    const token = this.#capture(collection);
    if (!token || !this.#isCurrent(token)) return this.#cancelled();
    if (!validEntryName(token?.address, name)) return { status: 400 };
    // \0-separated: plain concatenation collides ("ab","c" vs "a","bc")
    // A cache-hit flight cannot discharge a fresh-source obligation. Fresh reads
    // still share this owner's address gate, source fences and ingestion pipeline.
    const key = `${token.incarnation}\u0000${collection}\u0000${name}\u0000${kind}${fresh ? "\u0000fresh" : ""}`;
    const existing = this.#inflight.get(key);
    if (existing) {
      if (priority === "high") {
        existing.priority = "high";
        existing.upgrade?.();
      }
      return existing.promise;
    }
    const flight = { priority, promise: null, upgrade: null, token, fresh };
    const run = () => this.#ensureOwned(collection, name, kind, flight);
    const p = (this.#lifetime ? this.#lifetime.run(`ingest ${collection}/${name}`, run) : run())
      .catch((error) => { if (error.code === "cancelled") return this.#cancelled(); throw error; })
      .finally(() => this.#inflight.delete(key));
    flight.promise = p;
    this.#inflight.set(key, flight);
    return p;
  }

  async #ensureOwned(collection, name, kind, flight) {
    while (this.#isCurrent(flight.token) && !flight.budget?.aborted) {
      const result = await this.#ensureInner(collection, name, kind, flight);
      if (result !== SUPERSEDED) return result;
      if (flight.priority !== "high") return this.#cancelled();
      // A superseded attempt may have filled the old hash's cache before its
      // SQL fence refused publication. That cache cannot satisfy the retry.
      flight.rechecking = true;
    }
    return this.#cancelled();
  }

  async #ensureInner(collection, name, kind, flight) {
    const token = flight.token, addr = token.address;
    if (!addr) return { status: 404 };
    const info = this.#recorded(collection, name, kind);
    if (!flight.fresh && !flight.rechecking && info?.hash && await this.#cache.has(info.hash)) {
      if (!this.#isCurrent(token)) return this.#cancelled();
      const bytes = await this.#cache.get(info.hash);
      if (!this.#isCurrent(token)) return this.#cancelled();
      if (bytes) {
        if (kind === "output") await this.#extractIfStale(collection, name, info.hash, bytes, token, null, flight);
        if (!this.#isCurrent(token)) return this.#cancelled();
        return { hash: info.hash, bytes, status: 200 };
      }
    }
    const observed = kind === "output" ? outputObservation(this.#observedInventory(collection), name) : undefined;
    let reported;
    const current = () => kind !== "output" ||
      sameOutputObservation(observed, outputObservation(this.#observedInventory(collection), name), reported);
    const obsolete = () => !this.#isCurrent(token) || flight.budget?.aborted ? this.#cancelled() : SUPERSEDED;
    const expected = kind === "output" ? this.#store.outputVersion(collection, name) : info;
    try {
      if (kind === "output" && expected?.hash) {
        const stat = await this.#statGated(addr, name, kind, flight.priority, token, { flight });
        reported = stat;
        const stamp = stat?.stamp;
        if (!this.#isCurrent(token)) return this.#cancelled();
        if (!current()) return obsolete();
        if (!stamp) return { status: 404 };
        flight.budget ??= AbortSignal.timeout(OUTPUT_VERIFY_MS);
        const result = await this.#verifyOutput(token, name, stamp, expected, current, flight.priority,
          { flight, size: stat.size, budget: flight.budget });
        if (!current()) return obsolete();
        if (result.status === 200) await this.#extractIfStale(collection, name, result.hash, result.bytes, token, stamp, flight);
        return result;
      }
      const item = observed;
      const verifyStamp = item?.stamp;
      const r = await this.#readGated(addr, name, kind, { verifyStamp }, flight.priority, flight, token);
      reported = r;
      if (!this.#isCurrent(token)) return this.#cancelled();
      if (!current()) return obsolete();
      if (r.status !== 200) return { status: r.status };
      const bytes = r.bytes;
      if (!this.#isCurrent(token)) return this.#cancelled();
      if (verifyStamp && !verifiedBytes(r, verifyStamp, item.size)) return { status: 409 };
      const stamp = r.stamp ?? null;
      if (!this.#isCurrent(token)) return this.#cancelled();
      const hash = await this.ingest(collection, name, kind, { bytes, stamp, token, expected, current, flight });
      if (!this.#isCurrent(token)) return this.#cancelled();
      return { hash, bytes, status: 200 };
    } catch (error) {
      if (error.code === "cancelled" && !current()) return obsolete();
      if (flight.budget?.aborted) return this.#cancelled();
      throw error;
    }
  }

  // Raw-bytes path — the caller already has them (upload proxy, tests).
  async ensureBytes(collection, name, bytes, { kind = "output", stamp = null } = {}) {
    return this.ingest(collection, name, kind, { bytes, stamp });
  }

  // Callers that have already verified bytes for this hash can skip the cache.
  // Embedded graph first; only ingestion recovers the stored fallback upstream.
  async graph(hash, { bytes, name } = {}) {
    bytes ??= await this.#cache.get(hash);
    const [, , graph] = bytes ? await metaFromBytes(bytes, name) : [];
    return graph ?? this.#store.contentGraph(hash);
  }

  // --- revalidation (stale-while-revalidate over every backing kind) ---------

  // One bounded reconciliation pass per accepted inventory candidate. Stamps
  // are already present; never stat unchanged entries or wait for extraction.
  async reconcileInventory(token, snapshot, current) {
    const recorded = new Map(this.#store.entriesForReconcile(token.id).map(row => [row.name, row]));
    const changed = snapshot.items.filter(({ name, stamp }) => {
      const row = recorded.get(name);
      return stamp && row?.hash && stamp !== row.stamp && row.state !== "gone";
    });
    const budget = AbortSignal.timeout(OUTPUT_VERIFY_MS);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(changed.length, MAX_BACKGROUND_PER_HOST) }, async () => {
      while (!budget.aborted && current() && this.#isCurrent(token) && cursor < changed.length) {
        const { name, stamp, size } = changed[cursor++];
        const row = recorded.get(name);
        // A failed item retains its current SQL row, not the candidate's stamp.
        await this.#verifyOutput(token, name, stamp, { hash: row.hash, stamp: row.stamp, revision: row.output_revision, state: row.state },
          current, "low", { budget, size });
      }
    }));
  }

  async #verifyOutput(token, name, stamp, expected, current, priority, { flight, budget, size } = {}) {
    if (expected.state === "gone") return { status: 404 };
    const key = `${token.incarnation}\0${name}\0${stamp}`;
    const prior = this.#outputChecks.get(key);
    if (prior?.valid()) {
      if (priority === "high") prior.flight.upgrade?.();
      const result = await (budget ? bounded(() => prior.promise, { signal: budget }).catch(() => this.#cancelled()) : prior.promise);
      if (!result.cancelled || budget?.aborted || !current() || !this.#isCurrent(token)) return result;
      // A cancelled owner cannot discharge a still-current waiter's obligation.
      if (this.#outputChecks.get(key) === prior) this.#outputChecks.delete(key);
      return this.#verifyOutput(token, name, stamp, expected, current, priority, { flight, budget, size });
    }
    const signal = AbortSignal.any([AbortSignal.timeout(OUTPUT_VERIFY_MS), budget, this.#lifetime?.signal].filter(Boolean));
    const valid = () => !signal.aborted && current() && this.#isCurrent(token);
    const readFlight = flight ?? { priority };
    const read = async () => {
      if (!valid()) return this.#cancelled();
      const r = await this.#readGated(token.address, name, "output", { signal, verifyStamp: stamp }, priority, readFlight, token);
      if (!valid()) return this.#cancelled();
      if (r.status !== 200) return { status: r.status };
      if (!verifiedBytes(r, stamp, size)) return { status: 409 };
      const hash = await this.ingest(token.id, name, "output", { bytes: r.bytes, stamp, expected, current: valid, token, extract: false });
      return { hash, bytes: r.bytes, status: 200 };
    };
    const run = () => bounded(read, { signal }).catch(error => error.code === "cancelled" || signal.aborted ? this.#cancelled() : { status: 502 });
    const promise = (this.#lifetime ? this.#lifetime.run(`verify output ${token.id}/${name}`, run) : run())
      .catch(() => this.#cancelled()).finally(() => {
        if (this.#outputChecks.get(key)?.promise === promise) this.#outputChecks.delete(key);
      });
    this.#outputChecks.set(key, { promise, flight: readFlight, valid });
    return promise;
  }
  //
  // Bytes ALWAYS serve from the cache — a request never waits on the source.
  // At most once per revalidateMs per file a request fires an async stamp
  // check; a change remaps the entry to the new content's hash (meta and
  // judgments follow the hash, so the new content starts clean and the old
  // keeps its history).

  get revalidationCooldownSize() { return this.#lastCheck.size; }

  #expireCooldowns(now) {
    for (const [key, { expires }] of this.#lastCheck) {
      if (expires > now) break;
      this.#lastCheck.delete(key);
    }
  }

  #clearCooldownTimer() {
    if (this.#cooldownTimer === undefined) return;
    this.#clock.clear(this.#cooldownTimer);
    this.#cooldownTimer = undefined;
  }

  #armCooldownTimer() {
    if (this.#cooldownTimer !== undefined) return;
    const first = this.#lastCheck.values().next().value;
    if (!first) return;
    const delay = Math.min(0x7fffffff, Math.max(0, Math.ceil(first.expires - this.#clock.now())));
    this.#cooldownTimer = this.#clock.set(() => {
      this.#cooldownTimer = undefined;
      this.#expireCooldowns(this.#clock.now());
      this.#armCooldownTimer();
    }, delay);
  }

  retireRevalidation(token) {
    const first = this.#lastCheck.values().next().value;
    for (const [key, record] of this.#lastCheck) {
      if (record.token === token) this.#lastCheck.delete(key);
    }
    if (first?.token === token) {
      this.#clearCooldownTimer();
      this.#armCooldownTimer();
    }
    this.#cancelScheduledRevalidations(token);
  }

  #cancelScheduledRevalidations(token) {
    for (const [key, job] of this.#scheduledRevalidations) {
      if (token && job.token !== token) continue;
      const host = this.#revalidationHosts.get(job.token.address);
      if (host.queued.delete(key)) this.#scheduledRevalidations.delete(key);
      else job.controller.abort();
    }
  }

  // A started check owns its scheduler slot through a possible replacement
  // read. Each backing operation separately acquires the shared transport lane.
  #pumpScheduledRevalidations(host) {
    while (!this.#lifetime?.signal.aborted && host.active < MAX_BACKGROUND_PER_HOST && host.queued.size) {
      const [key, job] = host.queued.entries().next().value;
      host.queued.delete(key);
      host.active++;
      this.#runScheduledRevalidation(key, job, host);
    }
  }

  async #runScheduledRevalidation(key, { token, name, kind, controller }, host) {
    try {
      await this.revalidateNow(token.id, name, { kind, token, signal: controller.signal });
    } catch {
      // A failed opportunistic check leaves the cached entry available.
    } finally {
      this.#scheduledRevalidations.delete(key);
      host.active--;
      this.#pumpScheduledRevalidations(host);
      if (!host.active && !host.queued.size) this.#revalidationHosts.delete(token.address);
    }
  }

  // `kind` names the root; the `input` boolean remains a compatibility facade.
  scheduleRevalidate(collection, name, { input = false, kind = input ? "input" : "output" } = {}) {
    if (!isResourceRoot(kind)) return;
    if (!this.#hosts[collection]) return;
    if (!validEntryName(this.#hosts[collection], name)) return;
    const token = this.#capture(collection);
    if (!token || !this.#isCurrent(token) || this.#revalidateMs === Infinity) return;
    const key = JSON.stringify([token.incarnation, collection, kind, name]);
    if (this.#scheduledRevalidations.has(key)) return;
    const addr = token.address;
    const host = this.#revalidationHosts.get(addr) ?? { queued: new Map(), active: 0 };
    if (host.active >= MAX_BACKGROUND_PER_HOST && host.queued.size >= this.#maxRevalidateQueuePerHost) return;
    if (this.#revalidateMs > 0) {
      const now = this.#clock.now();
      this.#expireCooldowns(now);
      if (this.#lastCheck.has(key)) return;
      this.#lastCheck.set(key, { token, expires: now + this.#revalidateMs });
      this.#armCooldownTimer();
    }
    const job = { token, name, kind, controller: new AbortController() };
    this.#scheduledRevalidations.set(key, job);
    this.#revalidationHosts.set(addr, host);
    host.queued.set(key, job);
    this.#pumpScheduledRevalidations(host);
  }

  // The recorded hash/stamp for one resource root (output: the inventory entry).
  #recorded(collection, name, kind) {
    return kind === "output" ? this.#store.fileInfo(collection, name) : this.#store.resourceCacheGet(collection, name, kind);
  }

  // Exported for tests and the scheduler: compare the source stamp against
  // the recorded one; on mismatch re-read and remap. Same content with a
  // newer stamp (a touch) only refreshes the stamp.
  revalidateNow(collection, name, options = {}) {
    const run = () => this.#revalidateNow(collection, name, options);
    return (this.#lifetime ? this.#lifetime.run(`revalidate ${collection}/${name}`, run) : run())
      .catch(error => { if (error.code === "cancelled") return this.#cancelled(); throw error; });
  }

  async #revalidateNow(collection, name, { input = false, kind = input ? "input" : "output",
    token = this.#capture(collection), signal = this.#lifetime?.signal } = {}) {
    if (!isResourceRoot(kind)) throw new TypeError(`unknown resource root: ${kind}`);
    if (signal?.aborted || !this.#isCurrent(token)) return this.#cancelled();
    const addr = token?.address;
    if (!addr) return;
    if (!validEntryName(addr, name)) return;
    const observed = kind === "output" ? outputObservation(this.#observedInventory(collection), name) : undefined;
    let reported;
    const current = () => kind !== "output" ||
      sameOutputObservation(observed, outputObservation(this.#observedInventory(collection), name), reported);
    // Resource ownership begins before even the change-detector stat awaits.
    const expected = kind === "output" ? undefined : this.#recorded(collection, name, kind);
    const stat = await this.#statGated(addr, name, kind, "low", token, { signal });
    reported = stat;
    const stamp = stat?.stamp ?? null;
    if (signal?.aborted || !this.#isCurrent(token)) return this.#cancelled();
    if (stamp == null) return; // gone/unreachable — keep what we have

    const info = kind === "output" ? this.#recorded(collection, name, kind) : expected;
    if (!info) return;
    if (info.stamp != null && stamp === info.stamp) return; // unchanged

    if (kind === "output") {
      if (!info.hash || !current()) return;
      const result = await this.#verifyOutput(token, name, stamp, this.#store.outputVersion(collection, name),
        current, "low", { budget: signal, size: stat.size });
      if (result.status === 200) await this.#extractIfStale(collection, name, result.hash, result.bytes, token, stamp);
      return;
    }

    const r = await this.#readGated(addr, name, kind, { signal }, "low", null, token);
    if (signal?.aborted || !this.#isCurrent(token)) return this.#cancelled();
    if (r.status !== 200) return; // unreadable right now — keep what we have
    const bytes = r.bytes;
    await this.ingest(collection, name, kind, { bytes, stamp: r.stamp ?? null, token, expected, current });
  }
}
