import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { assertRunSubmitted } = createRequire(import.meta.url)("./e2e/run-result.cjs");

Deno.test("Run assertion preserves success without another browser command", async () => {
  const result = { status: "submitted", submitted: 7 };
  assertEquals(await assertRunSubmitted({ evaluate() { throw Error("unexpected command"); } }, result), result);
});

Deno.test("Run assertion reports result, reason and visible failure", async () => {
  const error = await assertRejects(() => assertRunSubmitted(
    { evaluate: () => "Original target unavailable (HTTP 499)" },
    { status: "failed", reason: "capture failed", submitted: 0 },
  ));
  for (const text of ['"status":"failed"', '"submitted":0', '"reason":"capture failed"', "HTTP 499"]) {
    assertEquals(error.message.includes(text), true);
  }
});

Deno.test("Run assertion preserves refusal when the browser closes during diagnostics", async () => {
  const error = await assertRejects(() => assertRunSubmitted(
    { evaluate() { throw Error("Target closed"); } }, { status: "blocked" },
  ));
  assertEquals(error.message.includes('"status":"blocked"'), true);
  assertEquals(error.message.includes("Target closed"), true);
});
