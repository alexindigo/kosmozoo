import { assertEquals } from "jsr:@std/assert";
import { createEnqueueGate } from "./helpers/enqueue-gate.mjs";

Deno.test("enqueue gate distinguishes recorded jobs from requests waiting for release", async () => {
  const gate = createEnqueueGate({ after: 15 });
  await gate.wait(15);
  assertEquals(gate.snapshot(15), { after: 15, recorded: 15, waiting: 0 });
  const held = [16, 17, 18].map(number => gate.wait(number));
  assertEquals(gate.snapshot(18), { after: 15, recorded: 15, waiting: 3 });
  gate.release();
  await Promise.all(held);
  assertEquals(gate.snapshot(18), { after: 15, recorded: 18, waiting: 0 });
});
