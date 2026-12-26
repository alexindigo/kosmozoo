import { assertEquals, assertRejects, assertMatch } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { CDP, processorClock, processorShare, readProcessorCounters } = require("./e2e/cdp.cjs");

function stat(busy, steal) {
  return `cpu  ${busy} 0 0 90000 80000 0 0 ${steal} 0 0\ncpu0 1 2 3 4`;
}

function fakeClock(busy, steal) {
  let time = 0, reads = 0;
  const now = () => time;
  const read = () => { reads++; return stat(time * busy, time * steal); };
  return { clock: processorClock(now, read), now, read,
    advance: ms => { time += ms; }, reads: () => reads };
}

for (const [name, busy, steal, expected] of [
  ["no steal", 1, 0, 6000], ["half stolen", 1, 1, 3000],
  ["everything stolen", 0, 1, 1000], ["idle without steal", 0, 0, 6000],
]) {
  Deno.test(`processor clock: ${name}`, () => {
    const fake = fakeClock(busy, steal);
    for (let i = 0; i < 6; i++) { fake.advance(1000); fake.clock.now(); }
    assertEquals(Math.round(fake.clock.now()), expected);
    assertEquals(fake.reads(), 7);
    assertEquals(fake.clock.diagnostic(), steal ? ` (processor share ${(expected / 6000).toFixed(3)})` : "");
  });
}

Deno.test("processor counters include all five busy fields, not idle or iowait", () => {
  const a = readProcessorCounters(() => "cpu 10 20 30 10000 20000 40 50 150");
  assertEquals(a, [10, 20, 30, 40, 50, 150]);
  assertEquals(processorShare([0, 0, 0, 0, 0, 0], a), 0.5);
});

Deno.test("processor clock samples at most once per second and is monotone", () => {
  const fake = fakeClock(1, 1);
  fake.advance(1000);
  assertEquals(fake.clock.now(), 500);
  for (let i = 0; i < 9; i++) { fake.advance(100); fake.clock.now(); }
  assertEquals(fake.clock.now(), 950);
  assertEquals(fake.reads(), 2);
  fake.advance(100);
  assertEquals(fake.clock.now(), 1000);
  assertEquals(fake.reads(), 3);
});

Deno.test("processor clock rebases reset counters and resumes measurement", () => {
  let time = 0, text = stat(100, 100);
  const clock = processorClock(() => time, () => text);
  text = stat(10, 10); time = 1000;
  assertEquals(clock.now(), 1000);
  text = stat(20, 20); time = 2000;
  assertEquals(clock.now(), 1500);
  assertEquals(processorShare([10, 20, 30, 40, 50, 100], [20, 10, 40, 50, 60, 110]), 1);
});

Deno.test("processor clock missing or malformed file uses ordinary wall time", () => {
  let time = 0;
  for (const read of [() => { throw new Error("ENOENT"); }, () => "bad", () => "cpu x 0 0 0 0 0 0 0"]) {
    const clock = processorClock(() => time, read);
    time += 2000;
    assertEquals(clock.now(), 2000);
    assertEquals(clock.diagnostic(), "");
  }
});

function fakePage(snapshot, busy = 1, steal = 1) {
  const fake = fakeClock(busy, steal);
  const page = Object.create(CDP.prototype);
  page.pollNow = fake.now;
  page.pollReadStat = fake.read;
  page.pollSleep = async ms => { fake.advance(ms); };
  page.evaluate = async expression => expression === "false" ? false : snapshot;
  return { page, fake };
}

Deno.test("poll opt-out counts stolen-time-adjusted time and reports share", async () => {
  const { page, fake } = fakePage(null);
  const error = await assertRejects(() => page.poll("false", 10000, 1000, { firstLoad: "counts" }), Error, "poll timeout (10000ms)");
  assertEquals(fake.now(), 21000);
  assertMatch(error.message, /processor share 0.500/);
});

for (const [stage, wall, message] of [
  ["modules", 120000, "stalled for 60s"], ["list pending", 600000, "exceeded 5 minutes"],
]) {
  Deno.test(`poll ${stage} guard uses the same processor clock`, async () => {
    const { page, fake } = fakePage({ pending: true, stage, progress: stage });
    const error = await assertRejects(() => page.poll("false", 10000, 1000), Error, message);
    assertEquals(fake.now(), wall);
    assertMatch(error.message, /processor share 0.500/);
  });
}

Deno.test("document readiness uses the processor clock", async () => {
  const { page, fake } = fakePage(false);
  const error = await assertRejects(() => page.waitForDocument(null, "document timeout"), Error, "document timeout");
  // Sub-second observations use the last sampled share (initially 1).
  assertEquals(fake.now(), 39050);
  assertMatch(error.message, /processor share 0.500/);
});
