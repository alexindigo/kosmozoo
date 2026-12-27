import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { acceptedRunMessages, assertAcceptedRun, waitForAcceptedRun } =
  createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");

Deno.test("accepted Run checks both the heading and exact effect counts", async () => {
  assertEquals(acceptedRunMessages(1), ["Run accepted: 1 of 1 jobs sent",
    "1 confirmed, 0 partial, 0 unknown, 0 unsent; 1 sent."]);
  const expected = acceptedRunMessages(80);
  await assertAcceptedRun({ evaluate: () => expected }, 80);
  for (const lines of [expected.slice(0, 1), expected.slice(1), acceptedRunMessages(79), [...expected, expected[1]]]) {
    await assertRejects(() => assertAcceptedRun({ evaluate: () => lines }, 80));
  }
});

Deno.test("accepted Run waits for both rendered lines then rechecks the outcome", async () => {
  const calls = [];
  await waitForAcceptedRun({
    poll(expression, timeout) { calls.push({ expression, timeout }); },
    evaluate(expression) { calls.push({ expression }); return acceptedRunMessages(3); },
  }, 3);
  assertEquals(calls.length, 2);
  assertEquals(calls[0].expression.includes('Run accepted: 3 of 3 jobs sent'), true);
  assertEquals(calls[0].expression.includes('3 confirmed, 0 partial, 0 unknown, 0 unsent; 3 sent.'), true);
  assertEquals(calls[0].timeout, 90000);
});
