import { assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { METADATA_BYTES, orderedGraph } = createRequire(import.meta.url)("./e2e/ordered-fixture.cjs");

Deno.test("ordered graph fills the accepted metadata budget without altering the six-job axes", () => {
  const graph = orderedGraph("second", METADATA_BYTES);
  assertEquals(new TextEncoder().encode(JSON.stringify(graph)).length, 8 * 1024 * 1024);
  assertEquals(graph.n.inputs.choice, "a");
  assertEquals(graph.save.inputs, { images: ["n", 0], filename_prefix: "ordered/second" });
  assertEquals(orderedGraph("first").n.inputs.text, "small");
  assertThrows(() => orderedGraph("second", 1), RangeError);
});
