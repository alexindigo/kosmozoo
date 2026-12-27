import { assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { reportFailure } = createRequire(import.meta.url)("./e2e/failure-report.cjs");

Deno.test("failure reporting preserves the original and continues after absent DOM and lost CDP", async () => {
  const original = new Error("original assertion"), records = [], completed = [];
  const result = await reportFailure(original, [
    () => { completed.push("DOM"); return null.getBoundingClientRect(); },
    () => Promise.reject(new Error("CDP disconnected")),
    () => { completed.push("last diagnostic"); },
  ], (...args) => records.push(args));
  assertStrictEquals(result, original);
  assertStrictEquals(records[0][1], original);
  assertEquals(records.length, 3);
  assertEquals(completed, ["DOM", "last diagnostic"]);
});

Deno.test("failure reporting cannot throw even when its logger fails", async () => {
  const original = new Error("original");
  assertStrictEquals(await reportFailure(original, [() => { throw Error("secondary"); }],
    () => { throw Error("logger"); }), original);
});
