import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { makePausedRequestGate } = createRequire(import.meta.url)("./e2e/paused-request-gate.cjs");

Deno.test("paused request gate observes arrival without releasing the native request", async () => {
  const calls = [], gate = makePausedRequestGate((...args) => calls.push(args));
  const entered = gate.entered(900);
  gate.hold("native-a");
  assertEquals(await entered, "native-a");
  await Promise.resolve();
  assertEquals(calls, []);
  await gate.release();
  assertEquals(calls, [["Fetch.continueRequest", { requestId: "native-a" }]]);
  await gate.release();
  assertEquals(calls.length, 1);
});

Deno.test("paused request gate timeout does not release a later arrival", async () => {
  const calls = [], gate = makePausedRequestGate((...args) => calls.push(args));
  await assertRejects(() => gate.entered(0), Error, "pause gate");
  gate.hold("late");
  assertEquals(await gate.entered(900), "late");
  assertEquals(calls, []);
  await gate.release();
});

Deno.test("paused request cleanup tolerates a native cancellation and releases other held requests", async () => {
  const calls = [], gate = makePausedRequestGate(async (_, { requestId }) => {
    calls.push(requestId);
    if (requestId === "cancelled") throw new Error("interception already retired");
  });
  gate.hold("cancelled"); gate.hold("still-held");
  await gate.release();
  assertEquals(calls, ["cancelled", "still-held"]);
});
