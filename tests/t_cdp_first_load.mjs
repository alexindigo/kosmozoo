import { assertEquals, assertRejects, assertMatch } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { CDP, firstLoadProbe, firstLoadClock } = require("./e2e/cdp.cjs");

function fakePage(snapshot, condition = () => false) {
  let time = 0, observations = 0;
  const page = Object.create(CDP.prototype);
  page.pollNow = () => time;
  page.pollReadStat = () => { throw new Error("no proc stat in fake page"); };
  page.pollSleep = async ms => { time += ms; };
  page.evaluate = async expression => {
    if (expression === "window.ready") { observations++; return condition(time); }
    return snapshot(time);
  };
  return { page, time: () => time, observations: () => observations };
}

Deno.test("CDP first list may take longer than the wait limit before success", async () => {
  const fake = fakePage(time => ({ pending: time < 120000, stage: "list pending", progress: "list" }), time => time >= 120000 && "ready");
  assertEquals(await fake.page.poll("window.ready", 10000, 1000), "ready");
  assertEquals(fake.time(), 120000);
});

Deno.test("CDP still accepts the original predicate during a pending first list", async () => {
  const fake = fakePage(() => ({ pending: true, stage: "list pending", progress: "list" }), () => "shell ready");
  assertEquals(await fake.page.poll("window.ready", 10000, 1000), "shell ready");
  assertEquals(fake.time(), 0);
});

Deno.test("CDP missing element gets the original limit after first settlement", async () => {
  const fake = fakePage(time => ({ pending: time < 40000, stage: "list pending", progress: "list" }));
  await assertRejects(() => fake.page.poll("window.ready", 10000, 1000), Error, "poll timeout (10000ms)");
  assertEquals(fake.time(), 51000);
});

Deno.test("CDP pending first list has only the five-minute guard", async () => {
  const fake = fakePage(() => ({ pending: true, stage: "list pending", progress: "list" }));
  const error = await assertRejects(() => fake.page.poll("window.ready", 10000, 1000), Error, "exceeded 5 minutes (list pending)");
  assertMatch(error.message, /window.ready/);
  assertEquals(fake.time(), 300000);
});

for (const stage of ["modules", "first request", "rendering"]) {
  Deno.test(`CDP ${stage} retains the 60-second progress guard`, async () => {
    const fake = fakePage(() => ({ pending: true, stage, progress: stage }));
    await assertRejects(() => fake.page.poll("window.ready", 10000, 1000), Error, `stalled for 60s (${stage})`);
    assertEquals(fake.time(), 60000);
  });
}

Deno.test("CDP progressing first load is still bounded by five minutes", async () => {
  const fake = fakePage(time => ({ pending: true, stage: "modules", progress: time }));
  await assertRejects(() => fake.page.poll("window.ready", 10000, 1000), Error, "exceeded 5 minutes (modules)");
  assertEquals(fake.time(), 300000);
});

Deno.test("CDP transient context loss cannot suspend the first-load guard", async () => {
  const fake = fakePage(time => {
    if (time) throw new Error("Execution context was destroyed.");
    return { pending: true, stage: "modules", progress: "modules" };
  });
  const error = await assertRejects(() => fake.page.poll("window.ready", 10000, 1000), Error, "stalled for 60s (modules)");
  assertMatch(error.cause.message, /context was destroyed/);
  assertEquals(fake.time(), 60000);
});

Deno.test("CDP explicit counts preserves the old limit during held first list", async () => {
  const fake = fakePage(() => { throw new Error("probe must not run"); });
  await assertRejects(() => fake.page.poll("window.ready", 10000, 1000, { firstLoad: "counts" }), Error, "poll timeout");
  assertEquals(fake.time(), 11000);
  assertEquals(fake.observations(), 12);
});

function fakeDocument({ app = true, mounted = true, origin = 1 } = {}) {
  const doc = { querySelector: selector => app && (selector !== "#chrome" || mounted) ? {} : null };
  const timing = { timeOrigin: origin, getEntriesByType: () => [] };
  return { doc, timing };
}

function fakeStore({ loading = true, coverage = null, host = "fake", empty = false, chips = [] } = {}) {
  return { state: { inventory: { loading, coverage }, host: () => host, noSources: () => empty, chips } };
}

async function loadProbe(store, options) {
  const { doc, timing } = fakeDocument(options);
  const probe = () => firstLoadProbe(doc, timing, async () => ({ appStore: store }));
  assertEquals(probe().stage, "modules");
  await Promise.resolve();
  return { probe, doc, timing };
}

for (const [name, options] of [
  ["nonempty", { loading: false, coverage: "recursive" }],
  ["empty source", { loading: false, coverage: "recursive" }],
  ["failed list", { loading: false }],
  ["no sources", { host: null, loading: false, empty: true }],
  ["boot error", { host: null, loading: false, chips: [{ kind: "error", msg: "load failed: unavailable" }] }],
]) {
  Deno.test(`CDP first-load probe settles ${name}`, async () => {
    const store = fakeStore(options), { probe } = await loadProbe(store);
    assertEquals(probe().pending, false);
    store.state.inventory = { loading: true, coverage: null };
    assertEquals(probe().pending, false, "later loads do not reopen the latch");
  });
}

Deno.test("CDP non-app document keeps old polling behavior", async () => {
  const { doc, timing } = fakeDocument({ app: false });
  const snapshot = firstLoadProbe(doc, timing, () => { throw new Error("must not import"); });
  const fake = fakePage(() => snapshot);
  await assertRejects(() => fake.page.poll("window.ready", 10000, 1000), Error, "poll timeout");
  assertEquals(fake.time(), 11000);
});

Deno.test("CDP first observation includes its own cost in the old non-app limit", () => {
  const clock = firstLoadClock(0);
  clock.observe({ pending: false, documentId: 1 }, 5000);
  assertEquals(clock.expired(10001, 10000), true);
});

Deno.test("CDP failed store module keeps old polling behavior", async () => {
  const { doc, timing } = fakeDocument();
  const probe = () => firstLoadProbe(doc, timing, async () => { throw new Error("failed module"); });
  assertEquals(probe().pending, true);
  await Promise.resolve();
  assertEquals(probe().pending, false);
});

Deno.test("CDP first-load stages describe modules, rendering, first request and list", async () => {
  const store = fakeStore({ host: null, loading: false });
  const { probe, doc } = await loadProbe(store, { mounted: false });
  assertEquals(probe().stage, "rendering");
  doc.querySelector = () => ({});
  assertEquals(probe().stage, "first request");
  store.state.inventory.loading = true;
  assertEquals(probe().stage, "list pending");
});

Deno.test("CDP reloaded document starts a fresh first-load latch and guard", async () => {
  const { probe } = await loadProbe(fakeStore({ loading: false }));
  assertEquals(probe().pending, false);
  const fresh = await loadProbe(fakeStore(), { origin: 2 });
  assertEquals(fresh.probe().pending, true);
  const clock = firstLoadClock(0);
  assertEquals(clock.observe({ pending: true, documentId: 1, stage: "modules" }, 0), null);
  assertEquals(clock.observe(fresh.probe(), 59000), null);
  assertEquals(clock.observe(fresh.probe(), 300000), null);
  assertMatch(clock.observe(fresh.probe(), 359000), /exceeded 5 minutes/);
});

Deno.test("CDP observes first settlement between polls and retires its observer", async () => {
  const store = fakeStore(), { doc, timing } = fakeDocument();
  let update, disposed = 0;
  const load = async () => ({
    appStore: store,
    createRoot: run => run(() => { disposed++; }),
    createEffect: run => { update = run; run(); },
  });
  const probe = () => firstLoadProbe(doc, timing, load);
  probe();
  await Promise.resolve();
  assertEquals(disposed, 0);
  store.state.inventory = { loading: false, coverage: "recursive" };
  update();
  assertEquals(disposed, 1);
  store.state.inventory = { loading: true, coverage: null };
  assertEquals(probe().pending, false);
});
