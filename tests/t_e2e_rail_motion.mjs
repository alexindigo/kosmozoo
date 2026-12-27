import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { judgeRailMotion } = require("./e2e/rail-motion.cjs");

function settledFrame(id = "a") {
  return {
    activity: "settled", marker: id, target: id,
    current: id, trail: `trail-${id}`, url: `url-${id}`, memory: `memory-${id}`, name: id,
  };
}

function scrollingFrames(reference, markers = ["b", "b", "c"]) {
  return markers.map(marker => ({ ...reference, activity: "scrolling", marker, target: marker }));
}

function recording(frames, times = [0, 50, 100, 150]) {
  return { frames, events: times.map(at => ({ at })) };
}

Deno.test("rail motion: one stretch follows live targets with deferred consumers", () => {
  const reference = settledFrame();
  const record = recording([reference, ...scrollingFrames(reference), settledFrame("c")]);
  const before = JSON.stringify(record);
  const result = judgeRailMotion(record);
  assertEquals(result.ok, true);
  assertEquals(result.reasons, []);
  assertEquals(result.stretches, [{ start: 1, frames: 3, movingFrames: 3, markers: ["b", "c"] }]);
  assertEquals(JSON.stringify(record), before);
});

Deno.test("rail motion: a settle between stretches establishes a fresh reference regardless of gaps", () => {
  const first = settledFrame(), second = settledFrame("c");
  const result = judgeRailMotion(recording([
    first, ...scrollingFrames(first), second, ...scrollingFrames(second, ["d", "d", "e"]),
  ], [0, 175, 400, 1200]));
  assertEquals(result.ok, true);
  assertEquals(result.stretches.length, 2);
  assertEquals(result.maxGap, 800);
});

for (const field of ["current", "trail", "url", "memory", "name"]) {
  Deno.test(`rail motion: rejects ${field} changing in any marked scrolling frame`, () => {
    const reference = settledFrame(), second = settledFrame("c");
    // The violation returns to the reference marker in a short second stretch:
    // it must not be skipped by checking only moved markers or the long stretch.
    const bad = { ...second, activity: "scrolling", [field]: "changed" };
    const result = judgeRailMotion(recording([reference, ...scrollingFrames(reference), second, bad]));
    assertEquals(result.ok, false);
    assertEquals(result.reasons, [`frame 5: ${field} changed while scrolling`]);
  });
}

Deno.test("rail motion: rejects a marker not following the target", () => {
  const reference = settledFrame(), moving = scrollingFrames(reference);
  moving[1].target = "elsewhere";
  const result = judgeRailMotion(recording([reference, ...moving]));
  assertEquals(result.ok, false);
  assertEquals(result.reasons, ["frame 2: marker does not follow target"]);
});

Deno.test("rail motion: rejects no movement, too few frames, and only one distinct marker", () => {
  const reference = settledFrame();
  for (const markers of [["a", "a", "a"], ["b", "c"], ["b", "b", "b"]]) {
    const result = judgeRailMotion(recording([reference, ...scrollingFrames(reference, markers)]));
    assertEquals(result.ok, false);
    assertEquals(result.reasons, ["no stretch has three moving frames and two different markers"]);
  }
});

Deno.test("rail motion: movement cannot be combined across separate stretches", () => {
  const first = settledFrame(), second = settledFrame("b");
  const result = judgeRailMotion(recording([
    first, ...scrollingFrames(first, ["b", "b"]), second, ...scrollingFrames(second, ["c", "d"]),
  ]));
  assertEquals(result.ok, false);
});

Deno.test("rail motion: requires a settled reference and four events", () => {
  const reference = settledFrame();
  assertEquals(judgeRailMotion(recording(scrollingFrames(reference))).ok, false);
  const result = judgeRailMotion(recording([reference, ...scrollingFrames(reference)], [0, 50, 100]));
  assertEquals(result.reasons, ["fewer than four scroll events"]);
});

Deno.test("rail motion: unmarked frames do not establish movement", () => {
  const reference = settledFrame();
  const result = judgeRailMotion(recording([reference, ...scrollingFrames(reference, [null, null, null])]));
  assertEquals(result.ok, false);
});

function betweenFrameRecording(withSettle) {
  const first = settledFrame(), next = settledFrame("c");
  return {
    ...recording([
      first, ...scrollingFrames(first),
      ...scrollingFrames(next, ["d", "e", "f", "f"]),
    ].map((frame, index) => ({ ...frame, at: index * 100 }))),
    transitions: [
      { at: 0, activity: "settled" }, { at: 50, activity: "scrolling" },
      ...(withSettle ? [{ at: 350, activity: "settled" }, { at: 375, activity: "scrolling" }] : []),
    ],
  };
}

Deno.test("rail motion: a recorded settle between frames starts a new first-frame reference", () => {
  const result = judgeRailMotion(betweenFrameRecording(true));
  assertEquals(result.ok, true);
  assertEquals(result.stretches, [
    { start: 1, frames: 3, movingFrames: 3, markers: ["b", "c"] },
    { start: 4, frames: 4, movingFrames: 3, markers: ["e", "f"] },
  ]);
});

Deno.test("rail motion: the same between-frame current change without a recorded settle fails", () => {
  const result = judgeRailMotion(betweenFrameRecording(false));
  assertEquals(result.ok, false);
  assertEquals(result.reasons.includes("frame 4: current changed while scrolling"), true);
  assertEquals(result.stretches.length, 1);
});

Deno.test("rail motion: consumers must remain frozen after the between-frame stretch reference", () => {
  const record = betweenFrameRecording(true);
  record.frames[5].current = "changed-again";
  assertEquals(judgeRailMotion(record).reasons, ["frame 5: current changed while scrolling"]);
});
