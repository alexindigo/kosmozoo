import { assert, assertEquals } from "jsr:@std/assert";
import { Ingest } from "../src/ingest.mjs";
import { EngineLifetime } from "../src/lifetime.mjs";
import { createDriver, stat } from "../src/backings/comfy.mjs";
import { makeMetadataCollector } from "../src/backings/comfy-metadata.mjs";
import { mkStateRig } from "./helpers/rig.mjs";

// Observe the state after queued microtasks, without imposing a time limit.
function nextTurn() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function makeRig(options = {}) {
  const { collectionIncarnation, outputVersion = () => null, ...ingestOptions } = options;
  const lifetime = new EngineLifetime();
  const starts = [], reads = [], release = Promise.withResolvers();
  let active = 0, peak = 0;
  const backing = {
    async stat(addr, name, kind, { signal } = {}) {
      starts.push({ addr, name, kind, signal });
      peak = Math.max(peak, ++active);
      try { await release.promise; return null; }
      finally { active--; }
    },
    read(_addr, name) {
      reads.push(name);
      return { status: 404, body: null };
    },
  };
  const ingest = new Ingest({ collectionIncarnation, fileInfo: () => null,
    resourceCacheGet: () => null, outputVersion }, { c: "test:1", alias: "test:1", other: "test:2" },
  { revalidateMs: 0, lifetime, backingFor: () => backing, ...ingestOptions });
  return {
    ingest, lifetime, starts, reads,
    get peak() { return peak; },
    release: release.resolve,
    async close() {
      lifetime.stop();
      release.resolve();
      await lifetime.drain();
    },
  };
}

Deno.test("revalidation burst reserves the fourth host slot for a foreground read", async () => {
  const rig = makeRig();
  try {
    for (let i = 0; i < 200; i++) rig.ingest.scheduleRevalidate(i % 2 ? "c" : "alias", `${i}.png`);
    await nextTurn();
    assertEquals(rig.peak, 3, "background stat concurrency across aliases");
    assertEquals(await rig.ingest.ensure("c", "foreground.png", "output", { priority: "high" }), { status: 404 });
    assertEquals(rig.reads, ["foreground.png"]);
    assertEquals(rig.starts.length, 3, "foreground completed with the background stats still held");
    rig.release();
    await nextTurn();
    assertEquals(rig.starts.length, 3 + 64, "default cap is 64 waiting checks");
    assertEquals(rig.peak, 3);
  } finally { await rig.close(); }
});

Deno.test("revalidation queue deduplicates live work and a dropped check has no cooldown", async () => {
  const rig = makeRig({ maxRevalidateQueuePerHost: 1, revalidateMs: 100, revalidationClock: {
    now: () => 0, set: () => 1, clear() {},
  } });
  try {
    for (let i = 0; i < 20; i++) rig.ingest.scheduleRevalidate("c", "same.png");
    rig.ingest.scheduleRevalidate("c", "same.png", { kind: "input" });
    rig.ingest.scheduleRevalidate("alias", "same.png");
    for (let i = 0; i < 20; i++) rig.ingest.scheduleRevalidate("c", "queued.png");
    rig.ingest.scheduleRevalidate("alias", "dropped.png");
    rig.ingest.scheduleRevalidate("other", "unaffected.png");
    await nextTurn();
    assertEquals(rig.ingest.revalidationCooldownSize, 5);
    assertEquals(rig.starts.map(({ name, kind }) => [name, kind]),
      [["same.png", "output"], ["same.png", "input"], ["same.png", "output"], ["unaffected.png", "output"]]);
    rig.release();
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name), ["same.png", "same.png", "same.png", "unaffected.png", "queued.png"]);
    rig.ingest.scheduleRevalidate("alias", "dropped.png");
    rig.ingest.scheduleRevalidate("c", "queued.png");
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name).slice(-2), ["queued.png", "dropped.png"]);
  } finally { await rig.close(); }
});

Deno.test("revalidation deduplicates both active and queued keys with cooldown disabled", async () => {
  const rig = makeRig({ maxRevalidateQueuePerHost: 1 });
  try {
    for (let i = 0; i < 10; i++) rig.ingest.scheduleRevalidate("c", "active.png");
    rig.ingest.scheduleRevalidate("c", "two.png");
    rig.ingest.scheduleRevalidate("c", "three.png");
    for (let i = 0; i < 10; i++) rig.ingest.scheduleRevalidate("c", "queued.png");
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name), ["active.png", "two.png", "three.png"]);
    rig.release();
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name), ["active.png", "two.png", "three.png", "queued.png"]);
    rig.ingest.scheduleRevalidate("c", "active.png");
    await nextTurn();
    assertEquals(rig.starts.at(-1).name, "active.png", "settlement releases the key");
  } finally { await rig.close(); }
});

Deno.test("source retirement frees queued capacity for its replacement without retiring an alias", async () => {
  let incarnation = "old";
  const rig = makeRig({ maxRevalidateQueuePerHost: 2,
    collectionIncarnation: id => id === "c" ? incarnation : id });
  try {
    for (let i = 0; i < 3; i++) rig.ingest.scheduleRevalidate("c", `active-${i}.png`);
    rig.ingest.scheduleRevalidate("c", "retired.png");
    rig.ingest.scheduleRevalidate("alias", "alias.png");
    await nextTurn();
    incarnation = "new";
    rig.ingest.scheduleRevalidate("c", "replacement.png");
    const oldStatsAborted = rig.starts.slice(0, 3).every(({ signal }) => signal?.aborted);
    rig.release();
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name),
      ["active-0.png", "active-1.png", "active-2.png", "alias.png", "replacement.png"]);
    assert(oldStatsAborted);
  } finally { await rig.close(); }
});

Deno.test("engine abort signals active stats and drops the scheduled backlog", async () => {
  const rig = makeRig({ revalidateMs: 60_000 });
  try {
    for (let i = 0; i < 8; i++) rig.ingest.scheduleRevalidate("c", `${i}.png`);
    await nextTurn();
    rig.lifetime.stop();
    rig.ingest.scheduleRevalidate("c", "later.png");
    assertEquals(rig.ingest.revalidationCooldownSize, 0);
    assertEquals(rig.starts.map(({ name }) => name), ["0.png", "1.png", "2.png"]);
    assert(rig.starts.every(({ signal }) => signal?.aborted));
    rig.release();
    await rig.lifetime.drain();
    assertEquals(rig.starts.length, 3);
    assertEquals(rig.lifetime.pending(), []);
  } finally { await rig.close(); }
});

Deno.test("ensure gates recorded-output stats at the flight priority", async () => {
  const knownOutputs = new Set(["known-low.png", "known-high.png"]);
  const rig = makeRig({ outputVersion: (_collection, name) => knownOutputs.has(name) ? { hash: "prior" } : null });
  try {
    for (let i = 0; i < 3; i++) rig.ingest.scheduleRevalidate("c", `${i}.png`);
    await nextTurn();
    const knownLow = rig.ingest.ensure("c", "known-low.png");
    const knownHigh = rig.ingest.ensure("c", "known-high.png", "output", { priority: "high" });
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name), ["0.png", "1.png", "2.png", "known-high.png"]);
    assertEquals(rig.peak, 4);
    rig.lifetime.stop();
    assert(rig.starts.every(({ signal }) => signal?.aborted));
    rig.release();
    assertEquals((await knownLow).status, 499);
    assertEquals((await knownHigh).status, 499);
    assertEquals(rig.starts.length, 4, "shutdown cancels the queued low-priority stat");
  } finally { await rig.close(); }
});

Deno.test("ensure does not stat after an unstamped input read", async () => {
  const rig = await mkStateRig("unstamped-input", { hosts: { c: "fake:8188" } });
  try {
    const bytes = new Uint8Array([1, 2]);
    let stats = 0;
    const backing = {
      read: () => ({ status: 200, body: bytes }),
      stat: () => { stats++; return { stamp: "later", size: bytes.length }; },
    };
    const ingest = new Ingest(rig.store, rig.hosts, { cache: rig.cache, backingFor: () => backing });
    const result = await ingest.ensure("c", "fresh.png", "input", { priority: "high" });
    assertEquals(result.status, 200);
    assertEquals(result.bytes, bytes);
    assertEquals(stats, 0, "a later stat cannot certify the bytes already read");
    assertEquals(rig.store.resourceCacheGet("c", "fresh.png", "input"), { hash: result.hash, stamp: null });
  } finally { await rig.close(); }
});

Deno.test("a foreground caller promotes a shared flight's queued stat", async () => {
  const rig = makeRig({ outputVersion: () => ({ hash: "prior" }) });
  try {
    for (let i = 0; i < 3; i++) rig.ingest.scheduleRevalidate("c", `${i}.png`);
    await nextTurn();
    const low = rig.ingest.ensure("c", "known.png");
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name), ["0.png", "1.png", "2.png"]);
    const high = rig.ingest.ensure("c", "known.png", "output", { priority: "high" });
    await nextTurn();
    assertEquals(rig.starts.map(({ name }) => name), ["0.png", "1.png", "2.png", "known.png"]);
    rig.release();
    assertEquals(await high, { status: 404 });
    assertEquals(await low, { status: 404 });
  } finally { await rig.close(); }
});

Deno.test("Comfy stat waits for HEAD body cancellation on success and error", async () => {
  for (const status of [200, 404]) {
    const release = Promise.withResolvers();
    let cancelled = false, settled = false;
    const request = stat("test:1", "img.png", "output", {
      fetcher: () => new Response(new ReadableStream({
        cancel() { cancelled = true; return release.promise; },
      }), { status, headers: { ETag: "stamp" } }),
    }).then(result => { settled = true; return result; });
    try {
      await nextTurn();
      assert(cancelled, `HEAD ${status} body was cancelled`);
      assert(!settled, "stat retains its lane until cancellation settles");
    } finally { release.resolve(); }
    assertEquals(await request, status === 200 ? { stamp: "stamp", size: null } : null);
  }
});

Deno.test("Comfy stat passes caller cancellation through to HEAD fetch", async () => {
  const caller = new AbortController(), pending = Promise.withResolvers();
  let fetchSignal;
  const driver = createDriver((_url, { method, signal }) => {
    assertEquals(method, "HEAD");
    fetchSignal = signal;
    signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
    return pending.promise;
  });
  const request = driver.stat("test:1", "img.png", "output", { signal: caller.signal });
  const reason = new Error("source retired");
  caller.abort(reason);
  try { assertEquals(fetchSignal.reason, reason); }
  finally { pending.resolve(new Response(null)); await request; }
  assertEquals(await request, null);
});

Deno.test("Comfy metadata holds a HEAD slot until body cancellation settles", async () => {
  const release = Promise.withResolvers(), starts = [];
  const collector = makeMetadataCollector({ concurrency: 1, urlFor: name => name,
    fetcher(name) {
      starts.push(name);
      const body = name === "first.png" ? new ReadableStream({ cancel: () => release.promise }) : null;
      return new Response(body, { status: 404 });
    },
  });
  const results = Promise.all([collector.observe("first.png"), collector.observe("second.png")]);
  try {
    await nextTurn();
    assertEquals(starts, ["first.png"]);
  } finally {
    release.resolve();
    await results;
    collector.dispose();
  }
  assertEquals(starts, ["first.png", "second.png"]);
});
