import { assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { acceptedFaceRecordForHash } = require("./e2e/resource-readiness.cjs");

Deno.test("face observation waits through absent and previous-content records", () => {
  const previous = { id: "old-record", image: { hash: "old-content" } };
  const current = { id: "new-record", image: { hash: "new-content" } };
  assertEquals([null, previous, null, current].map(record =>
    acceptedFaceRecordForHash(record, "new-content")), [false, false, false, current]);
});

Deno.test("face observation returns the accepted record used for the choice", () => {
  const current = { id: "new-record", image: { hash: "new-content" }, faces: [{ id: "face-0" }] };
  assertStrictEquals(acceptedFaceRecordForHash(current, "new-content"), current);
});

Deno.test("face observation rejects records without matching content identity", () => {
  assertEquals(acceptedFaceRecordForHash({}, "new-content"), false);
  assertEquals(acceptedFaceRecordForHash({ image: {} }, "new-content"), false);
  assertEquals(acceptedFaceRecordForHash({ image: {} }, undefined), false);
  assertEquals(acceptedFaceRecordForHash({ image: { hash: "old-content" } }, "new-content"), false);
});
