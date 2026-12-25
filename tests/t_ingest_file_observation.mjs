import { assertEquals } from "jsr:@std/assert";
import * as ingestion from "../src/ingest.mjs";
import { mkStateRig } from "./helpers/rig.mjs";

const file = (stamp = "one", size = 10) => ({ name: "out.png", stamp, size });
const snapshot = (item, sibling = "other") => ({ items: [...(item ? [item] : []), { name: "sibling.png", stamp: sibling, size: 1 }] });

for (const [name, before, after, reported, expected] of [
  ["unchanged", file(), file(), undefined, true],
  ["stamp", file(), file("two"), undefined, false],
  ["size", file(), file("one", 11), undefined, false],
  ["removed", file(), null, undefined, false],
  ["added", null, file(), undefined, false],
  ["still absent", null, null, undefined, true],
  ["no inventory yet", undefined, undefined, undefined, true],
  ["first inventory agrees", undefined, file(), file(), true],
  ["first inventory contradicts", undefined, file("two"), file(), false],
  ["first inventory absent", undefined, null, file(), false],
  ["first inventory size differs", undefined, file("one", 11), file(), false],
]) {
  Deno.test(`output observation: ${name}`, () => {
    assertEquals(typeof ingestion.sameOutputObservation, "function");
    assertEquals(ingestion.sameOutputObservation(before, after, reported), expected);
  });
}

async function fenceRig({ seed = true, cacheMiss = false } = {}) {
  const hosts = { h: "127.0.0.1:1" }, rig = await mkStateRig("file-observation", { hosts });
  const bytes = await Deno.readFile(new URL("./fixtures/flux-controlnet.png", import.meta.url));
  const replacement = await Deno.readFile(new URL("./fixtures/flux-basic.png", import.meta.url));
  let source = { stamp: "one", bytes }, observed = snapshot(file("one", bytes.length)), phase;
  let started = Promise.withResolvers(), release = Promise.withResolvers();
  const stopped = new AbortController(), writes = [];
  let reads = 0, stats = 0;
  const statSeen = Promise.withResolvers();
  async function hold(where) {
    if (phase !== where) return;
    phase = null; started.resolve(); await release.promise;
  }
  const put = rig.cache.put.bind(rig.cache), ingestFile = rig.store.ingestFile.bind(rig.store);
  rig.store.ingestFile = (...args) => { writes.push(args[4]?.stamp); return ingestFile(...args); };
  const ingest = new ingestion.Ingest(rig.store, hosts, {
    capture: rig.inventory.capture, isCurrent: rig.inventory.isCurrent,
    cache: { has: hash => { if (cacheMiss) { cacheMiss = false; return false; } return rig.cache.has(hash); }, get: hash => rig.cache.get(hash),
      async put(hash, value) { await hold("cache"); return put(hash, value); } },
    observedInventory: () => observed,
    lifetime: { signal: stopped.signal, run: (_label, run) => run() },
    backingFor: () => ({
      async stat() {
        stats++; const value = source && { stamp: source.stamp, size: source.bytes.length };
        await hold("stat"); statSeen.resolve(); return value;
      },
      async read() {
        reads++; const value = source;
        await hold("body");
        return value ? { status: 200, stamp: value.stamp, size: value.bytes.length, body: value.bytes } : { status: 404 };
      },
    }),
  });
  if (seed) await ingest.ensureBytes("h", "out.png", bytes, { stamp: "one" });
  writes.length = 0;
  return {
    ...rig, ingest, bytes, replacement, stopped, statSeen,
    get observed() { return observed; },
    get reads() { return reads; }, get stats() { return stats; }, writes,
    arm(where) { phase = where; started = Promise.withResolvers(); release = Promise.withResolvers(); },
    started: () => started.promise,
    release: () => release.resolve(),
    observe(value) { observed = value; },
    change() { source = { stamp: "two", bytes: replacement }; observed = snapshot(file("two", replacement.length)); },
    remove() { source = null; observed = snapshot(null); },
    retire() { hosts.h = "127.0.0.1:2"; },
    read: () => ingest.ensure("h", "out.png", "output", { priority: "high", fresh: true }),
    async close() { release.resolve(); await rig.close(); },
  };
}

for (const phase of ["stat", "body", "cache"]) {
  for (const otherFile of [false, true]) {
    Deno.test(`foreground read survives ${otherFile ? "sibling change" : "identical relists"} during ${phase}`, async () => {
      const rig = await fenceRig();
      try {
        rig.arm(phase);
        const pending = rig.read();
        await rig.started();
        for (let i = 0; i < 5; i++) {
          rig.observe(snapshot(file("one", rig.bytes.length), otherFile ? String(i) : "other"));
          await Promise.resolve();
        }
        rig.release();
        const result = await pending;
        assertEquals(result.status, 200);
        assertEquals(result.bytes, rig.bytes);
        assertEquals(rig.reads, 1, "refreshes must not restart an unchanged long read");
        assertEquals(rig.writes, ["one"]);
      } finally { await rig.close(); }
    });
  }
}

for (const phase of ["body", "cache"]) {
  Deno.test(`foreground retries the changed file during ${phase}, preserving the single flight and SQL fence`, async () => {
    const rig = await fenceRig();
    try {
      rig.arm(phase);
      const first = rig.read(), joined = rig.read();
      await rig.started();
      rig.change(); rig.release();
      const [a, b] = await Promise.all([first, joined]);
      assertEquals(a.status, 200); assertEquals(b, a);
      assertEquals(a.bytes, rig.replacement);
      assertEquals(rig.reads, 2);
      assertEquals(rig.writes, ["two"], "the obsolete attempt must not write its old content");
      assertEquals(rig.store.fileInfo("h", "out.png").stamp, "two");
    } finally { await rig.close(); }
  });
}

for (const [action, expected] of [["remove", 404], ["retire", 499], ["stop", 499]]) {
  Deno.test(`foreground ${action} keeps its own outcome`, async () => {
    const rig = await fenceRig();
    try {
      rig.arm("body"); const pending = rig.read(); await rig.started();
      if (action === "stop") rig.stopped.abort(); else rig[action]();
      rig.release();
      assertEquals((await pending).status, expected);
      assertEquals(rig.writes, []);
    } finally { await rig.close(); }
  });
}

Deno.test("a first inventory agreeing with the source does not retire a live read", async () => {
  const rig = await fenceRig();
  try {
    rig.observe(undefined); rig.arm("body");
    const pending = rig.read(); await rig.started();
    rig.observe(snapshot(file("one", rig.bytes.length))); rig.release();
    assertEquals((await pending).status, 200); assertEquals(rig.reads, 1);
  } finally { await rig.close(); }
});

Deno.test("revalidation uses the same per-file fence across an unrelated refresh", async () => {
  const rig = await fenceRig();
  try {
    rig.change(); rig.arm("body");
    const pending = rig.ingest.revalidateNow("h", "out.png");
    await rig.started();
    rig.observe(snapshot(file("two", rig.replacement.length), "changed sibling"));
    rig.release(); await pending;
    assertEquals(rig.store.fileInfo("h", "out.png").stamp, "two");
    assertEquals(rig.reads, 1);
  } finally { await rig.close(); }
});

Deno.test("foreground joined to an obsolete background candidate gets its own valid check", async () => {
  const rig = await fenceRig();
  try {
    rig.change(); rig.arm("body");
    const candidate = rig.observed, token = rig.inventory.capture("h");
    const background = rig.ingest.reconcileInventory(token, candidate, () => rig.observed === candidate);
    await rig.started();
    const foreground = rig.read();
    await rig.statSeen.promise;
    // An event-loop turn joins the already-resolved stat's continuation.
    await new Promise(resolve => setTimeout(resolve, 0));
    assertEquals(rig.reads, 1, "foreground joined rather than issuing a second read");
    rig.observe(snapshot(file("two", rig.replacement.length)));
    rig.release(); await background;
    assertEquals((await foreground).bytes, rig.replacement);
    assertEquals(rig.reads, 2);
    assertEquals(rig.writes, ["two"]);
  } finally { await rig.close(); }
});

Deno.test("an uncached output follows the same file fence and retries a real replacement", async () => {
  const rig = await fenceRig({ seed: false });
  try {
    rig.arm("body"); const pending = rig.read(); await rig.started();
    rig.change(); rig.release();
    assertEquals((await pending).bytes, rig.replacement);
    assertEquals(rig.writes, ["two"]); assertEquals(rig.reads, 2);
  } finally { await rig.close(); }
});

Deno.test("a cache-miss retry cannot return the superseded attempt's newly cached old hash", async () => {
  const rig = await fenceRig({ cacheMiss: true });
  try {
    rig.arm("cache");
    const pending = rig.ingest.ensure("h", "out.png", "output", { priority: "high" });
    await rig.started(); rig.change(); rig.release();
    assertEquals((await pending).bytes, rig.replacement);
    assertEquals(rig.writes, ["two"]);
    assertEquals(rig.reads, 2);
  } finally { await rig.close(); }
});

Deno.test("foreground joining a running low-priority flight owns its supersession retry", async () => {
  const rig = await fenceRig();
  try {
    rig.arm("body");
    const background = rig.ingest.ensure("h", "out.png", "output", { fresh: true });
    await rig.started();
    const foreground = rig.read();
    rig.change(); rig.release();
    const [a, b] = await Promise.all([background, foreground]);
    assertEquals(a, b);
    assertEquals(b.bytes, rig.replacement);
    assertEquals(rig.reads, 2);
    assertEquals(rig.writes, ["two"]);
  } finally { await rig.close(); }
});

Deno.test("all foreground verification attempts share the original deadline", async () => {
  const rig = await fenceRig(), timeout = AbortSignal.timeout, deadlines = [];
  AbortSignal.timeout = ms => {
    assertEquals(ms, 10000);
    const controller = new AbortController(); deadlines.push(controller);
    return controller.signal;
  };
  try {
    rig.arm("body"); const pending = rig.read(); await rig.started();
    rig.change(); rig.release(); rig.arm("body");
    const reached = await Promise.race([rig.started().then(() => "replacement"), pending.then(() => "settled")]);
    assertEquals(reached, "replacement");
    deadlines[0].abort();
    assertEquals((await pending).status, 499);
    rig.release();
    await new Promise(resolve => setTimeout(resolve, 0));
    assertEquals(rig.writes, [], "the late body has no write authority after the flight deadline");
  } finally {
    for (const deadline of deadlines) deadline.abort();
    AbortSignal.timeout = timeout;
    await rig.close();
  }
});

async function withVerificationClock(run) {
  const timeout = AbortSignal.timeout, timers = [];
  let now = 0;
  AbortSignal.timeout = ms => {
    const controller = new AbortController();
    timers.push({ at: now + ms, controller });
    return controller.signal;
  };
  try {
    await run({
      advance(ms) { now += ms; for (const timer of timers) if (timer.at <= now) timer.controller.abort(); },
    });
  } finally { AbortSignal.timeout = timeout; }
}

for (const phase of ["body", "cache", "stat"]) {
  Deno.test(`verification deadline does not bound an initial ${phase}`, async () => {
    await withVerificationClock(async clock => {
      const rig = await fenceRig({ seed: phase === "stat" });
      try {
        rig.arm(phase);
        const pending = rig.read(); await rig.started();
        clock.advance(10001);
        rig.release();
        const result = await pending;
        assertEquals(result.status, 200);
        assertEquals(result.bytes, rig.bytes);
      } finally { await rig.close(); }
    });
  });
}

Deno.test("verification deadline starts after the pre-verification stat's lane wait", async () => {
  await withVerificationClock(async clock => {
    const hosts = { h: "127.0.0.1:1" }, rig = await mkStateRig("file-fence-lane", { hosts });
    const bytes = await Deno.readFile(new URL("./fixtures/flux-basic.png", import.meta.url));
    const release = Promise.withResolvers(), full = Promise.withResolvers(), lifetime = new AbortController();
    const readSignals = [], statSignals = [];
    let reads = 0, stats = 0;
    const ingest = new ingestion.Ingest(rig.store, hosts, { cache: rig.cache,
      lifetime: { signal: lifetime.signal, run: (_label, run) => run() },
      backingFor: () => ({
        async read(_addr, name, _kind, options) {
          if (name.startsWith("hold")) {
            readSignals.push(options.signal);
            if (++reads === 4) full.resolve();
            await release.promise;
          }
          return { status: 200, stamp: "one", size: bytes.length, body: bytes };
        },
        stat(_addr, _name, _kind, options) {
          stats++;
          statSignals.push(options.signal);
          return { stamp: "one", size: bytes.length };
        },
      }),
    });
    let holders = [], pending;
    try {
      await ingest.ensureBytes("h", "out.png", bytes, { stamp: "one" });
      holders = Array.from({ length: 4 }, (_, n) => ingest.ensure("h", `hold-${n}.png`, "output", { priority: "high" }));
      await full.promise;
      pending = ingest.ensure("h", "out.png", "output", { fresh: true, priority: "high" });
      await new Promise(resolve => setTimeout(resolve, 0));
      assertEquals(stats, 0);
      clock.advance(10001); release.resolve();
      assertEquals((await pending).status, 200);
      assertEquals((await Promise.all(holders)).map(r => r.status), [200, 200, 200, 200]);
      assertEquals(readSignals, [undefined, undefined, undefined, undefined], "first ingestion has no new abort signal");
      assertEquals(statSignals, [lifetime.signal], "stat retains its existing lifetime signal");
    } finally { release.resolve(); await Promise.allSettled([...holders, ...(pending ? [pending] : [])]); await rig.close(); }
  });
});

Deno.test("file fences index each frozen snapshot once across repeated validity checks", async () => {
  const rig = await fenceRig();
  let visits = 0;
  const item = Object.freeze({ get name() { visits++; return "out.png"; }, stamp: "one", size: rig.bytes.length });
  const observed = Object.freeze({ items: Object.freeze([item]) });
  try {
    rig.observe(observed);
    assertEquals((await rig.read()).status, 200);
    assertEquals((await rig.read()).status, 200);
    assertEquals(visits, 1);
  } finally { await rig.close(); }
});
