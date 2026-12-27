import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert";
import { buildContext } from "../src/context.mjs";
import { SourceRegistry } from "../src/source-registry.mjs";
import { EngineLifetime } from "../src/lifetime.mjs";

const stats = "/api/system_stats", trash = "/api/assets_plus/output/delete", config = "/api/assets_plus/config";
const loopback = { hostname: "127.0.0.1", port: 0, onListen() {} };
const serve = (handler, signal) => Deno.serve({ ...loopback, signal }, handler);
const url = server => `http://127.0.0.1:${server.addr.port}`;

async function within(promise, label, ms = 15_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture timed out: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function fakeHost() {
  const stop = new AbortController(), gates = new Map(), all = [], calls = [];
  const fake = {
    calls, online: true, assets: true,
    hold(path) {
      assert(!gates.has(path));
      const entered = Promise.withResolvers(), aborted = Promise.withResolvers(), reply = Promise.withResolvers();
      const gate = { entered, aborted, reply, starts: 0, aborts: 0, released: false,
        detach() { if (gates.get(path) === gate) gates.delete(path); },
        release() { gate.detach(); gate.released = true; reply.resolve(); },
      };
      gates.set(path, gate); all.push(gate);
      return gate;
    },
    async close() { for (const gate of all) gate.release(); stop.abort(); await server.finished; },
  };
  const server = serve(async req => {
    const path = new URL(req.url).pathname;
    calls.push(path);
    const gate = gates.get(path);
    let response;
    if (path === stats) response = new Response(null, { status: fake.online ? 200 : 503 });
    else if (path === trash) {
      const body = await req.json();
      assertEquals(body.relpaths, ["__kosmozoo_capability_probe__"], "read-only sentinel only");
      response = fake.assets ? Response.json({ removed: [], failed: [] }) : new Response(null, { status: 404 });
    } else if (path === config && fake.assets) {
      response = Response.json({ recursive: true, allowed_extensions: ["png"], list_limit: 100, scan_depth: null });
    } else response = new Response(null, { status: 404 });
    if (gate) {
      const abort = () => { gate.aborts++; gate.aborted.resolve(); };
      req.signal.addEventListener("abort", abort, { once: true });
      if (req.signal.aborted) abort();
      gate.starts++; gate.entered.resolve();
      try { await gate.reply.promise; }
      finally { req.signal.removeEventListener("abort", abort); }
    }
    return response;
  }, stop.signal);
  return Object.assign(fake, { address: `127.0.0.1:${server.addr.port}` });
}

function fakeClock() {
  let now = 0;
  const timers = new Map();
  let scheduled = Promise.withResolvers();
  return {
    now: () => now,
    set(run, delay) {
      const id = {};
      timers.set(id, { run, at: now + delay });
      scheduled.resolve(); scheduled = Promise.withResolvers();
      return id;
    },
    clear: id => timers.delete(id),
    nextSchedule: () => scheduled.promise,
    remaining: () => [...timers.values()].map(({ at }) => at - now).sort((a, b) => a - b),
    advance(ms) {
      now += ms;
      for (const [id, { run, at }] of timers) if (at <= now) { timers.delete(id); run(); }
    },
  };
}

function nonCooperativeRegistry(phase) {
  const lifetime = new EngineLifetime(), clock = fakeClock(), publications = [];
  let held = null, expire;
  const wait = () => {
    if (!held) return true;
    held.entered.resolve();
    return held.result.promise;
  };
  const registry = new SourceRegistry({
    lifetime, clock, useAssetsPlus: () => true,
    backingFor: () => ({ probe: () => phase === "probe" ? wait() : true }),
    binding: () => ({ hasAssetsPlus: () => phase === "capability" ? wait() : true }),
    scheduleDeadline: (_address, callback) => { expire = callback; return () => { expire = null; }; },
    publish: () => publications.push(registry.state("source")),
  });
  registry.reconcile("source", { address: phase === "probe" ? "folder:/fixture" : "fixture:8188" });
  return {
    registry, lifetime, clock, publications, expire: () => expire(),
    hold() { held = { entered: Promise.withResolvers(), result: Promise.withResolvers() }; return held; },
    resume() { held = null; },
  };
}

for (const phase of ["probe", "capability"]) {
  Deno.test(`source registry: ignored ${phase} cancellation releases deadline, retry and late publication`, async () => {
    const f = nonCooperativeRegistry(phase);
    let held;
    try {
      f.registry.refresh();
      await f.lifetime.drain();
      const warm = f.registry.state("source");
      assertEquals(warm.online, true);
      held = f.hold();
      f.registry.refresh();
      await held.entered.promise;
      f.expire();
      await within(f.lifetime.drain(), "deadline releases noncooperative operation", 1_000);
      assertEquals(f.registry.state("source"), { ...warm, stale: true });
      assertEquals(f.clock.remaining(), [1_000]);
      f.resume();
      f.clock.advance(1_000);
      await f.lifetime.drain();
      assertEquals(f.registry.state("source"), warm);
      const count = f.publications.length;
      held.result.resolve(false);
      await new Promise(resolve => setTimeout(resolve, 0));
      assertEquals(f.publications.length, count, "late old result cannot publish over recovery");
      assertEquals(f.registry.state("source"), warm);
    } finally {
      held?.result.resolve(false);
      f.registry.stop(); f.lifetime.stop();
      await f.lifetime.drain();
    }
  });

  Deno.test(`source registry: shutdown drains an ignored ${phase} abort before the native operation settles`, async () => {
    const f = nonCooperativeRegistry(phase), held = f.hold();
    try {
      f.registry.refresh();
      await held.entered.promise;
      f.registry.stop(); f.lifetime.stop();
      await within(f.lifetime.drain(), "shutdown releases noncooperative operation", 1_000);
      assertEquals(f.lifetime.pending(), []);
      assertEquals(f.publications, []);
      assertEquals(f.clock.remaining(), []);
      held.result.resolve(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      assertEquals(f.publications, [], "late completion after shutdown has no publication authority");
    } finally { held.result.resolve(true); await f.lifetime.drain(); }
  });
}

async function rig(run, setup = () => {}, start = false) {
  const directory = await Deno.makeTempDir({ prefix: "kz-source-registry-" });
  const fakes = Object.fromEntries(["h1", "h2", "h3", "h4", "h5"].map(id => [id, fakeHost()]));
  const ids = Object.keys(fakes), deadlines = new Map(), clock = fakeClock();
  const stop = new AbortController(), admission = new AbortController();
  let context, server, reader;
  const sourceProbeDeadline = (address, expire) => {
    assert(!deadlines.has(address), "at most one scheduled deadline per address");
    deadlines.set(address, expire);
    return () => deadlines.delete(address);
  };
  try {
    setup(fakes);
    context = await buildContext({ start, env: { KOZMOZOO_STATE: directory,
      KOZMOZOO_CACHE: `${directory}/cache`, KOZMOZOO_FEEDBACK: "",
      KOZMOZOO_HOSTS: ids.map(id => `${id}=${fakes[id].address}`).join(",") },
    fakes: { sourceProbeDeadline, sourceRegistryClock: clock } });
    server = serve(req => context.router.handle(req), stop.signal);
    const request = (path, method = "GET", body) => fetch(`${url(server)}/api/${path}`, {
      method, signal: admission.signal,
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const json = async (...args) => { const r = await request(...args); return { status: r.status, body: await r.json() }; };
    const refresh = async () => {
      const r = await request("collections/refresh", "POST");
      await r.body?.cancel();
      return r.status;
    };
    const read = async label => {
      const start = performance.now(), r = await request("collections");
      if (label) console.log(`registry headers ${label}: ${(performance.now() - start).toFixed(2)} ms HTTP ${r.status}`);
      assertEquals(r.status, 200);
      return await r.json();
    };
    const events = await request("events");
    assertEquals(events.status, 200);
    reader = events.body.getReader();
    let pending = "";
    const decoder = new TextDecoder();
    const until = (predicate, label) => within((async () => {
      for (;;) {
        const split = pending.indexOf("\n\n");
        if (split < 0) {
          const { value, done } = await reader.read();
          assert(!done, `stream ended before ${label}`);
          pending += decoder.decode(value, { stream: true });
          continue;
        }
        const frame = pending.slice(0, split);
        pending = pending.slice(split + 2);
        const data = frame.split("\n").find(line => line.startsWith("data: "));
        if (data) {
          const snapshot = JSON.parse(data.slice(6));
          if (predicate(snapshot.sources)) return snapshot.sources;
        }
      }
    })(), label, 3_000);
    // Baseline warms via its GET; a snapshot-only GET can be cold, in which
    // case the refresh and the same open stream supply the warm observation.
    const warm = async () => {
      const initial = await read();
      if (ids.every(id => initial[id]?.capabilities?.delete === "trash")) return initial;
      assertEquals(await refresh(), 202);
      return await until(s => ids.every(id => s[id]?.capabilities?.delete === "trash"), "warm sources");
    };
    await run({ fakes, ids, deadlines, clock, refresh, read, until, warm, json, context });
  } finally {
    admission.abort();
    try { await reader?.cancel(); } catch { /* local HTTP client retired */ }
    stop.abort();
    await Promise.all([server?.finished, context?.close(), ...Object.values(fakes).map(fake => fake.close())]);
    await Deno.remove(directory, { recursive: true });
  }
}

for (const stalled of ["h1", "h5"]) {
  Deno.test(`source registry: held ${stalled} stats do not block concurrent reads or sibling publication`, () => rig(async r => {
    const warm = await r.warm(), held = r.fakes[stalled].hold(stats);
    const next = r.ids.filter(id => id !== stalled);
    for (const id of next) r.fakes[id].assets = false;
    const refresh = await r.refresh();
    const reads = Promise.all([r.read(`${stalled}/1`), r.read(`${stalled}/2`)]);
    await within(held.entered.promise, `${stalled} starts`);
    const snapshots = await within(reads, `${stalled} collections headers`);
    assertEquals(held.starts, 1, "only the owner may start a flight; neither GET is an upstream probe");
    assertEquals(held.aborts, 0, "both responses precede abort or release of the held request");
    assert(!held.released);
    assertEquals(refresh, 202);
    for (const sources of snapshots) {
      assertEquals(Object.keys(sources), r.ids);
      for (const id of r.ids) {
        assertEquals(sources[id].sourceVersion, warm[id].sourceVersion);
        assertEquals(sources[id].online, true);
        assert(sources[id].capabilities);
      }
    }
    assertEquals(await r.refresh(), 202, "duplicate explicit demand coalesces as well");
    await r.until(s => next.every(id => s[id]?.capabilities?.delete === "hide"), "all healthy sibling updates");
    assertEquals(r.deadlines.size, 1, "only the held refresh has unfinished work");
    assertEquals(held.starts, 1);
    assertEquals(held.aborts, 0, "siblings publish before the held request ends");
    r.deadlines.get(r.fakes[stalled].address)();
    await within(held.aborted.promise, "deadline aborts upstream stats");
    held.detach();
    const stale = await r.until(s => s[stalled]?.stale === true, "deadline publication");
    assertEquals(stale[stalled].online, true);
    assertEquals(stale[stalled].capabilities, warm[stalled].capabilities);
    assert(next.every(id => stale[id].online && !stale[id].stale));
    assertEquals(await r.refresh(), 202);
    await r.until(s => s[stalled]?.online === true && s[stalled].stale === false, "recovery on the original SSE connection");
  }));
}

Deno.test("source registry: a cold capability request shares the deadline started before stats", () => {
  let held;
  return rig(async r => {
    const status = await r.refresh();
    const reads = Promise.all([r.read("capabilities/1"), r.read("capabilities/2")]);
    await within(held.entered.promise, "capabilities start after stats");
    const snapshots = await within(reads, "capability-held collections headers");
    assertEquals(held.starts, 1, "the two readers may not run independent discovery");
    assertEquals(held.aborts, 0);
    assert(!held.released);
    assertEquals(status, 202);
    for (const s of snapshots) assertEquals(s.h1.capabilities, null, "unobserved capability is not a negative");
    await r.until(s => r.ids.slice(1).every(id => s[id]?.online === true && s[id].capabilities), "healthy siblings on cold start");
    assertEquals(r.fakes.h1.calls.filter(path => path === stats).length, 1);
    assertEquals(r.deadlines.size, 1);
    r.deadlines.get(r.fakes.h1.address)();
    await within(held.aborted.promise, "same deadline aborts capability I/O");
    held.detach();
    assertEquals(await r.refresh(), 202);
    await r.until(s => s.h1?.capabilities?.delete === "trash", "cold source recovers through the open stream");
  }, fakes => { held = fakes.h1.hold(trash); });
});

Deno.test("source registry: removal, re-add, and shutdown retire their own in-flight work", () => rig(async r => {
  const warm = await r.warm(), h = r.fakes.h1, old = h.hold(stats), sibling = r.fakes.h5.hold(stats);
  assertEquals(await r.refresh(), 202);
  await within(Promise.all([old.entered.promise, sibling.entered.promise]), "two held flights");
  assertEquals((await r.json("collections/h1", "DELETE")).status, 200);
  await within(old.aborted.promise, "remove aborts old incarnation");
  assertEquals(sibling.aborts, 0, "remove may not disturb h5");
  await r.until(s => !Object.hasOwn(s, "h1"), "removal on stream");
  old.detach();
  const replacement = h.hold(stats);
  h.online = false;
  const added = await within(r.json("collections", "POST", { name: "h1", address: h.address }), "add returns before new stats", 3_000);
  assertEquals(added.status, 200);
  assertNotEquals(added.body.incarnation, warm.h1.incarnation);
  assertEquals(added.body.online, null);
  await within(replacement.entered.promise, "new incarnation starts its own flight");
  replacement.release();
  const newState = await r.until(s => s.h1?.online === false, "confirmed offline on the new incarnation");
  old.release();
  assertEquals((await r.read()).h1, {
    ...Object.fromEntries(Object.entries(newState.h1).filter(([key]) => !["activity", "arrivals"].includes(key))),
  }, "late reply must not overwrite the replacement");
  await within(r.context.close(), "engine close drains with h5 gate still held", 3_000);
  await within(sibling.aborted.promise, "close cancels remaining upstream I/O");
  assertEquals(r.deadlines.size, 0);
  assert(!sibling.released);
}));

Deno.test("source registry: startup timeout recovers over SSE without a collections read or explicit refresh", () => {
  let held;
  return rig(async ({ fakes, deadlines, clock, until }) => {
    await within(held.entered.promise, "startup probe");
    deadlines.get(fakes.h1.address)();
    await within(held.aborted.promise, "startup deadline");
    const stale = await until(s => s.h1?.stale === true, "startup timeout publication");
    assertEquals(stale.h1.online, null);
    held.detach();
    clock.advance(999);
    assertEquals(fakes.h1.calls.filter(path => path === stats).length, 1);
    clock.advance(1);
    const healthy = await until(s => s.h1?.online === true && !s.h1.stale, "autonomous recovery");
    assertEquals(healthy.h1.capabilities.delete, "trash");
    assertEquals(fakes.h1.calls.filter(path => path === stats).length, 2);
    assertEquals(clock.remaining(), [], "a healthy observation retires the retry");
  }, fakes => { held = fakes.h1.hold(stats); }, true);
});

Deno.test("source registry: an aged GET detects a newly offline host with one nonblocking flight", () => rig(async r => {
  await r.warm();
  const h = r.fakes.h1, held = h.hold(stats);
  h.online = false;
  r.clock.advance(14_999);
  assertEquals((await r.read()).h1.online, true);
  assertEquals(r.deadlines.size, 0, "a fresh read does not schedule any probes");

  r.clock.advance(1);
  const reads = Promise.all(Array.from({ length: 12 }, () => r.read()));
  assert((await within(reads, "12 collections responses with stats held", 3_000)).every(s => s.h1.online === true));
  await within(held.entered.promise, "aged read starts background revalidation", 3_000);
  assertEquals(held.starts, 1);
  assertEquals(held.aborts, 0);
  assert(!held.released);
  held.release();
  const offline = await r.until(s => s.h1?.online === false, "aged read publishes confirmed offline");
  assertEquals(offline.h1.capabilities.delete, "trash", "offline retains last-good capability");
  assertEquals(h.calls.filter(path => path === stats).length, 2);
}));

Deno.test("source registry: an aged GET stops reporting a disconnected source as online", () => rig(async r => {
  await r.warm();
  await r.fakes.h1.close();
  r.clock.advance(15_000);
  assertEquals((await r.read()).h1.online, true, "GET returns the cached observation");
  const lost = await r.until(s => s.h1?.stale === true, "transport failure publication");
  assertEquals(lost.h1.online, null, "connection loss is neither online nor a confirmed offline reply");
  assertEquals(lost.h1.capabilities.delete, "trash");
}));

Deno.test("source registry: retries respect backoff, explicit refresh bypasses it, and teardown cancels it", () => rig(async r => {
  const { h1, h2 } = r.fakes;
  await r.refresh();
  await r.until(s => s.h1?.online === false && s.h2?.online === false, "two initial offline observations");
  assertEquals(r.clock.remaining(), [1_000, 1_000]);
  await Promise.all(Array.from({ length: 12 }, () => r.read()));
  assertEquals(r.clock.remaining(), [1_000, 1_000], "GET cannot bypass or reset an outstanding backoff");
  assertEquals(r.deadlines.has(h1.address), false);
  assertEquals((await r.json("collections/h1", "DELETE")).status, 200);
  assertEquals(r.clock.remaining(), [1_000], "the last member's removal cancels its retry");

  for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    assertEquals(r.clock.remaining(), [delay]);
    const held = h2.hold(stats);
    r.clock.advance(delay);
    await within(held.entered.promise, "scheduled retry", 3_000);
    // The first retry changes offline -> stale, later retries stay stale. Gate
    // settlement at the scheduling boundary instead of awaiting a new frame.
    const scheduled = r.clock.nextSchedule();
    r.deadlines.get(h2.address)();
    await within(Promise.all([held.aborted.promise, scheduled]), "timeout schedules retry", 3_000);
    held.release();
  }
  assertEquals(h1.calls.filter(path => path === stats).length, 1);
  const forced = h2.hold(stats);
  assertEquals(await r.refresh(), 202);
  await within(forced.entered.promise, "explicit refresh bypasses the pending retry", 3_000);
  assertEquals(r.clock.remaining(), []);
  const scheduled = r.clock.nextSchedule();
  r.deadlines.get(h2.address)();
  await within(Promise.all([forced.aborted.promise, scheduled]), "explicit timeout schedules retry", 3_000);
  assertEquals(r.clock.remaining(), [30_000]);
  await r.context.close();
  assertEquals(r.clock.remaining(), [], "shutdown cancels a pending retry");
  r.clock.advance(60_000);
  assertEquals(h2.calls.filter(path => path === stats).length, 9);
}, fakes => { fakes.h1.online = fakes.h2.online = false; }));
