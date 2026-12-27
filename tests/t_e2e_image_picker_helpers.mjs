import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { matchesJudgment, holdJudgment, inputWindowReady } = createRequire(import.meta.url)("./e2e/image-picker-helpers.cjs");

Deno.test("idle picker window requires exact mounted range and retains optional keyboard focus proof", () => {
  const state = { ready: true, focus: false, visible: false, mounted: 99 };
  assertEquals(inputWindowReady(state, false), state);
  assertEquals(inputWindowReady({ ...state, ready: false }, false), null);
  assertThrows(() => inputWindowReady(state, true), Error, "Picker focus changed");
  assertEquals(inputWindowReady({ ...state, focus: true }, true), null);
  const focused = { ...state, focus: true, visible: true };
  assertEquals(inputWindowReady(focused, true), focused);
  assertEquals(inputWindowReady({ ...focused, ready: false }, true), null);
});

Deno.test("judgment hold matches encoded paths and arbitrary query order but fences exact identity", () => {
  const expected = { collection: "fake", name: "nested/a #?.png", origin: { source: "fake", address: "http://source", kind: "comfy", incarnation: "one" }, outputRevision: 7 };
  const url = new URL("http://engine/api/collections/fake/entries/" + encodeURIComponent(expected.name) + "/judgment");
  url.searchParams.set("extra", "allowed");
  url.searchParams.set("outputRevision", "7");
  url.searchParams.set("origin", JSON.stringify(expected.origin));
  const request = { method: "PATCH", url: url.href };
  assertEquals(matchesJudgment(request, expected), true);
  assertEquals(matchesJudgment({ ...request, method: "GET" }, expected), false);
  assertEquals(matchesJudgment(request, { ...expected, name: "another.png" }), false);
  assertThrows(() => matchesJudgment(request, { ...expected, outputRevision: 8 }));
  assertThrows(() => matchesJudgment(request, { ...expected, origin: { ...expected.origin, incarnation: "two" } }));
  url.searchParams.delete("origin");
  assertThrows(() => matchesJudgment({ ...request, url: url.href }, expected));
  url.searchParams.set("origin", "{invalid");
  assertThrows(() => matchesJudgment({ ...request, url: url.href }, expected));
});

function judgmentCdp() {
  const identity = { origin: { source: "fake", address: "http://source", kind: "comfy", incarnation: "one" }, outputRevision: 7 };
  const calls = [], listeners = new Set();
  const cdp = {
    evaluate: () => identity,
    ws: {
      addEventListener: (_, listener) => listeners.add(listener),
      removeEventListener: (_, listener) => listeners.delete(listener),
    },
    send: async (method, params) => { calls.push({ method, params }); },
  };
  async function pause(id, method, name, revision = 7) {
    const url = new URL(`http://engine/api/collections/fake/entries/${name}/judgment`);
    url.searchParams.set("origin", JSON.stringify(identity.origin));
    url.searchParams.set("outputRevision", String(revision));
    for (const listener of listeners) await listener({ data: JSON.stringify({
      method: "Fetch.requestPaused", params: { requestId: id, request: { method, url: url.href } },
    }) });
  }
  return { cdp, calls, listeners, pause };
}

Deno.test("judgment hold continues unrelated traffic, holds exact PATCH and removes its listener", async () => {
  const fake = judgmentCdp(), hold = await holdJudgment(fake.cdp, "fake", "a.png");
  await fake.pause("get", "GET", "a.png");
  await fake.pause("other", "PATCH", "b.png");
  await fake.pause("held", "PATCH", "a.png");
  assertEquals((await hold.wait()).requestId, "held");
  assertEquals(fake.calls.filter(call => call.method === "Fetch.continueRequest").map(call => call.params.requestId), ["get", "other"]);
  await hold.close();
  assertEquals(fake.calls.at(-1).method, "Fetch.disable");
  assertEquals(fake.listeners.size, 0);
});

Deno.test("judgment hold surfaces identity mismatch and duplicate mutations instead of silently accepting them", async () => {
  for (const duplicate of [false, true]) {
    const fake = judgmentCdp(), hold = await holdJudgment(fake.cdp, "fake", "a.png");
    if (duplicate) await fake.pause("first", "PATCH", "a.png");
    await fake.pause("bad", "PATCH", "a.png", duplicate ? 7 : 8);
    await assertRejects(() => hold.wait());
    assertEquals(fake.calls.at(-1), { method: "Fetch.continueRequest", params: { requestId: "bad" } });
    await assertRejects(() => hold.close());
    assertEquals(fake.listeners.size, 0);
  }
});
