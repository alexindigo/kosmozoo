import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { settledParameterEntries, readMatchedMetadata, parameterRecordsMatch } = require("./e2e/filter-menu.cjs");
const parameter = { name: "FluxGuidance.guidance", value: "3.5" };

function filterState({ pending = 0, model = {}, indices = [1, 0] } = {}) {
  return {
    feedFilter: () => ({ parameter: parameter.name, parameterMode: "equals", parameterValue: parameter.value, ...model }),
    filterLoading: () => pending,
    entriesWithKnownSize: () => indices,
    images: [{ host: "fake", filename: "one.png", meta: {} }, { host: "other source", filename: "dir/two.png" }],
  };
}

Deno.test("parameter snapshot does not enumerate the retained old list while the exact filter is pending", () => {
  for (const pending of [1, 2981]) {
    const state = filterState({ pending });
    state.entriesWithKnownSize = () => { throw new Error("must not enumerate a pending list"); };
    assertEquals(settledParameterEntries(state, parameter), false);
  }
});

Deno.test("parameter snapshot rejects a settled result for another condition", () => {
  for (const model of [
    { parameter: "Other.guidance" }, { parameterMode: "contains" }, { parameterValue: "4" },
  ]) assertEquals(settledParameterEntries(filterState({ model }), parameter), false);
});

Deno.test("parameter snapshot preserves exactly the settled match identities and their order", () => {
  assertEquals(settledParameterEntries(filterState(), parameter), [
    { host: "other source", filename: "dir/two.png" }, { host: "fake", filename: "one.png" },
  ]);
  assertEquals(settledParameterEntries(filterState({ indices: [] }), parameter), []);
});

Deno.test("metadata reads request every captured match exactly once with encoded identities", async () => {
  const entries = settledParameterEntries(filterState(), parameter), urls = [];
  const records = await readMatchedMetadata(entries, url => {
    urls.push(url);
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ url }) });
  });
  assertEquals(urls, [
    "/api/collections/other%20source/entries/dir%2Ftwo.png/meta",
    "/api/collections/fake/entries/one.png/meta",
  ]);
  assertEquals(records, urls.map(url => ({ url })));
});

Deno.test("a failed metadata request is not retried", async () => {
  let calls = 0;
  await assertRejects(() => readMatchedMetadata([{ host: "fake", filename: "one.png" }], () => {
    calls++;
    return Promise.reject(new TypeError("Failed to fetch"));
  }), TypeError, "Failed to fetch");
  assertEquals(calls, 1);
});

Deno.test("a non-successful metadata reply fails without reading its body or retrying", async () => {
  let calls = 0;
  await assertRejects(() => readMatchedMetadata([{ host: "fake", filename: "one.png" }], () => {
    calls++;
    return Promise.resolve({ ok: false, json() { throw new Error("must not read an error reply"); } });
  }), Error, "Matched entry metadata read failed: one.png");
  assertEquals(calls, 1);
});

function record(value = 3.5, type = "FluxGuidance", key = "guidance") {
  return { meta: { nodes: [{ type, inputs: { [key]: value } }] } };
}

Deno.test("parameter proof requires a nonempty list and the real parameter/value on every match", () => {
  assertEquals(parameterRecordsMatch([record(), record("3.5")], parameter), true);
  for (const records of [
    [], [record(), record(4)], [record(3.5, "Other")], [record(3.5, "FluxGuidance", "other")], [{}],
  ]) assertEquals(parameterRecordsMatch(records, parameter), false);
});
