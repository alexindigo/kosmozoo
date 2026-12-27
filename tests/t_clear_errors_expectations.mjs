import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { expectedScopedMessage } = createRequire(import.meta.url)("./e2e/clear-errors-expectations.cjs");
Deno.test("clear-errors expectations retain qualifiers and unscoped wording", () => {
  const context = { parameter: { id: "n.steps" } };
  assertEquals(expectedScopedMessage({ context, code: "numeric-text", message: 'b.png, Steps, Value: Enter a number for Value; "1e" is incomplete.' }), 'Enter a number for Value; "1e" is incomplete.');
  assertEquals(expectedScopedMessage({ context, code: "value-type", message: "b.png, Steps, candidate 2: BOOLEAN requires true or false." }), "candidate 2: BOOLEAN requires true or false.");
  assertEquals(expectedScopedMessage({ context, code: "drop-skipped", message: "Steps: added 0 images; skipped 1 unsupported files." }), "added 0 images; skipped 1 unsupported files.");
  assertEquals(expectedScopedMessage({ context, code: "naming", message: "b.png: Run unavailable: Unresolved naming token." }), "b.png: Run unavailable: Unresolved naming token.");
  assertEquals(expectedScopedMessage({ context, code: "schema-incomplete", message: "b.png, Steps: declarations are incomplete (invalid autogrow template). These inputs cannot be fully prechecked." }), "declarations are incomplete (invalid autogrow template). These inputs cannot be fully prechecked.");
  assertEquals(expectedScopedMessage({ context, code: "output-type", message: "Output name: filename_prefix requires text; received 42." }), "filename_prefix requires text; received 42.");
  assertEquals(expectedScopedMessage({ context, code: "output-type", message: "b.png, Output name: filename_prefix requires text; received 42." }), "filename_prefix requires text; received 42.");
  assertEquals(expectedScopedMessage({ context, code: "dynamic-option", message: 'b.png, Output name, node n: Unknown dynamic option "invalid".' }), 'node n: Unknown dynamic option "invalid".');
  assertEquals(expectedScopedMessage({ context, code: "dynamic-option", message: 'Output name, node n: Unknown dynamic option "invalid".' }), 'node n: Unknown dynamic option "invalid".');
  assertEquals(expectedScopedMessage({ context, code: "comparison-reply", message: "picked.png, Image: comparison reply has no valid hash/collision list." }), "picked.png: comparison reply has no valid hash/collision list.");
  assertEquals(expectedScopedMessage({ context, code: "drop-skipped", message: "Image: added 2 images; skipped 1 unsupported files." }), "added 2 images; skipped 1 unsupported files.");
});
