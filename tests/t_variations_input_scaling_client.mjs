import { assert, assertEquals } from "jsr:@std/assert";
import { editorRig } from "./helpers/variation-editor.mjs";
import { preparedRun, targetEffectCounts } from "./helpers/variation-history-stream.mjs";
import { runStatus } from "../client-solid/features/variations/run-status.js";
import { readInputScaling, writeInputScaling } from "../client-solid/features/variations/input-scaling.js";
import { historyPresentation } from "../client-solid/features/variations/problem-presentation.js";

Deno.test("input scaling preferences: invalid data defaults off and writes preserve other sources", () => {
  const off = { down: false, up: false }, on = { down: true, up: true };
  for (const raw of [null, undefined, "broken", "[]", "true", '{"fake":false}']) assertEquals(readInputScaling(raw, "fake"), off);
  const raw = '{"fake":{"down":true,"up":false,"future":5},"removed":{"down":false,"up":true}}';
  assertEquals(readInputScaling(raw, "fake"), { down: true, up: false });
  assertEquals(readInputScaling(raw, "unknown"), off);
  assertEquals(readInputScaling(raw, "__proto__"), off);
  const next = writeInputScaling(raw, "__proto__", on);
  assertEquals(readInputScaling(next, "__proto__"), on);
  assertEquals(readInputScaling(next, "removed"), { down: false, up: true });
  assertEquals(JSON.parse(next).fake, JSON.parse(raw).fake);
  assertEquals(readInputScaling(writeInputScaling("broken", "fake", on), "fake"), on);
});

Deno.test("input scaling: plan and frozen capture agree even when storage writes fail", async () => {
  let plan, capture, writes = 0;
  let stored = '{"fake":{"down":true,"up":false}}';
  const gate = Promise.withResolvers();
  const services = {
    inputScalingStorage: {
      getItem: () => stored,
      setItem(_key, raw) {
        if (++writes === 1) throw new DOMException("Storage blocked", "QuotaExceededError");
        stored = raw;
      },
    },
    plan: async input => {
      plan = input;
      return [{ index: 0, count: 1, inputScaling: { skipped: { "dimensions-unknown": 2 } } }];
    },
    history: {
      async capture(ticket) {
        capture = ticket;
        await gate.promise;
        return preparedRun(ticket.runId, 1, 1);
      },
      stream: ticket => [{ target: ticket.targets[0], count: 1 }],
      finish: () => ({ submitted: 1, total: 1, effects: targetEffectCounts(1), inputScaling: { skipped: { "mask-consumed": 1 } } }),
    },
  };
  const { editor, timers } = editorRig(services);
  const revision = editor.revision();
  assertEquals(editor.inputScaling?.(), { down: true, up: false });
  assertEquals(editor.setInputScaling("up", true), true);
  assertEquals([writes, editor.revision(), editor.dirty()], [1, revision, false]);
  const timer = timers.findLast(timer => timer.active && timer.ms === 150);
  assert(timer); timer.active = false; await timer.callback();
  const status = () => runStatus({ preview: editor.preview(), result: editor.result() }).fullText;
  assertEquals(plan.inputScaling, { down: true, up: true });
  assert(status().includes("2 inputs not scaled: dimensions unknown"));
  assert(editor.canRun());
  const running = editor.run();
  assertEquals(editor.setInputScaling("down", false), true);
  assertEquals(editor.inputScaling(), { down: false, up: true });
  assert(Object.isFrozen(capture.inputScaling));
  assertEquals(capture.inputScaling, plan.inputScaling);
  assert(!capture.snapshot.inputScaling);
  gate.resolve();
  const disposition = await running;
  assertEquals([disposition.status, disposition.adopted], ["submitted", true]);
  assert(!status().includes("dimensions unknown"));
  assert(status().includes("1 input not scaled: mask in use"));
  // An adopted run has no more draft work to plan. Open a fresh editor reading
  // the preference successfully saved while the first capture was paused.
  const reopened = editorRig(services);
  const next = reopened.timers.findLast(timer => timer.active && timer.ms === 150);
  assert(next); next.active = false; await next.callback();
  assertEquals(plan.inputScaling, { down: false, up: true });
  assert(reopened.editor.canRun());
  assertEquals((await reopened.editor.run()).status, "submitted");
  assertEquals(capture.inputScaling, plan.inputScaling);
  reopened.editor.dispose();
  assertEquals(editor.setInputScaling("up", false), true);
  assert(!status().includes("mask in use"));
  editor.dispose();
});

Deno.test("input scaling advisory shares status presentation behind blocking messages", () => {
  const advisory = "2 inputs not scaled: dimensions unknown";
  const status = runStatus({ unavailable: "Source unavailable", preview: {
    status: "ready", message: "Ready", uncheckedMessage: "Unchecked inputs", inputScalingNotice: advisory,
    stepWarning: { text: "Step warning" },
  } });
  assertEquals(status.items, [
    { text: "Source unavailable", class: "vz-readiness-error" },
    { text: "Unchecked inputs", class: "vz-field-help" },
    { text: advisory, class: "vz-field-help" },
    { text: "Ready", class: "vz-field-help" },
  ]);
  assertEquals(status.warnings, [{ text: "Step warning", red: false }]);
  assertEquals(status.fullText, `Source unavailable\nUnchecked inputs\n${advisory}\nReady\nStep warning`);
});

Deno.test("history projects saved toggle states and per-job input dimensions, not editor state", () => {
  const legacy = { id: "saved", createdAt: 0, summary: { targets: [], parameters: [] }, effects: [{ id: "job-0-0", kind: "permutation", state: "confirmed" }] };
  assert(!Object.hasOwn(historyPresentation(legacy), "inputScaling"));
  assert(!Object.hasOwn(historyPresentation(legacy).details[0], "inputScaling"));
  const saved = historyPresentation({ ...legacy, inputScaling: { down: true, up: false }, effects: [{ ...legacy.effects[0], inputScaling: {
    scaled: [{ nodeId: "1", image: "wide.png", original: { width: 2048, height: 512 }, target: { width: 1024, height: 256 } }],
    skips: [{ nodeId: "2", reason: "dimensions-unknown" }],
  } }] });
  assertEquals(saved.inputScaling, "Downscale to 1024: On; Upscale to 1024: Off");
  assertEquals(saved.details[0].inputScaling, ["wide.png (node 1): 2048 × 512 → 1024 × 256", "Node 2 not scaled: dimensions unknown"]);
});
