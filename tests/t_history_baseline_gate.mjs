import { assertEquals } from "jsr:@std/assert";
import { makeHistoryBaselineGate } from "./helpers/history-baseline-gate.mjs";

Deno.test("history baseline gate holds the selected bounded read until publication is released", async () => {
  const gate = makeHistoryBaselineGate(), events = [];
  gate.arm("127.0.0.2");
  for (const path of ["http://127.0.0.1/api/history?max_items=64",
    "http://127.0.0.2/api/history", "http://127.0.0.2/api/queue"]) {
    await gate.hold(new URL(path));
  }
  const read = gate.hold(new URL("http://127.0.0.2/api/history?max_items=64"))
    .then(() => events.push("snapshot"));
  await gate.entered();
  assertEquals(events, []);
  events.push("publication");
  gate.release();
  await read;
  assertEquals(events, ["publication", "snapshot"]);
  await gate.hold(new URL("http://127.0.0.2/api/history?max_items=64"));
});

Deno.test("history baseline gate replacement and reset retire old waiters", async () => {
  const gate = makeHistoryBaselineGate();
  gate.arm("127.0.0.2");
  const old = gate.hold(new URL("http://127.0.0.2/api/history?max_items=64"));
  await gate.entered();
  gate.arm("127.0.0.3");
  await old;
  const entered = gate.entered();
  gate.release();
  await entered;
});
