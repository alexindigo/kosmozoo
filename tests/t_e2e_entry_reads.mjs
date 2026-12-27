import { assertEquals, assertThrows, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { canonicalEntryUrl, entryReadCallers, recordEntryRead, assertExactEntryReads, assertExplicitFileInspections, waitForEntryReads, createEntryReplyHold, installEntryReplyHold, holdNativeEntryReplies } = createRequire(import.meta.url)("./e2e/entry-read-helpers.cjs");
const url = "http://engine/api/collections/fake/entries/a.png/bytes?kind=input&origin=fake&outputRevision=r1";

function recorded(method = "GET", type = "Fetch", caller = "readBurnItem", address = url) {
  const network = new Map();
  recordEntryRead(network, "Network.requestWillBeSent", { requestId: "one", request: { url: address, method }, type,
    initiator: { stack: { callFrames: [{ functionName: caller }] } } }, "selected");
  recordEntryRead(network, "Network.responseReceived", { requestId: "one", response: { status: 200, headers: { "Content-Length": "123" } } });
  recordEntryRead(network, "Network.loadingFinished", { requestId: "one" });
  return network;
}
const expected = [{ phase: "selected", url, bytes: 123, caller: "readBurnItem" }];

Deno.test("entry attribution retains synchronous and asynchronous parent consumers", () => {
  assertEquals(entryReadCallers(undefined), []);
  assertEquals(entryReadCallers({ callFrames: [{ functionName: "readInput" }], parent: {
    callFrames: [{ functionName: "readBurnItem" }], parent: { callFrames: [] },
  } }), ["readInput", "readBurnItem"]);
});

Deno.test("entry accounting waits for lifecycle settlement but still rejects wrong reads", async () => {
  const network = recorded();
  delete network.get("one").settled;
  let waits = 0;
  await waitForEntryReads(network, expected, { wait() { waits++; network.get("one").settled = "finished"; } });
  assertEquals(waits, 1);
  await assertRejects(() => waitForEntryReads(recorded("GET", "Fetch", "wrong"), expected));
  let clock = 0;
  await assertRejects(() => waitForEntryReads(new Map(), expected, { timeout: 2, now: () => clock++, wait() {} }), Error, "did not settle");
});

Deno.test("entry reads preserve qualified identity and remove only transport priority and refresh", () => {
  assertEquals(canonicalEntryUrl(url + "&priority=visible&_r=1"), url);
  assertEquals(canonicalEntryUrl(url.replace("kind=input", "kind=temp")), url.replace("kind=input", "kind=temp"));
});
Deno.test("entry reads separate native images, HEAD metadata and exact advisory GET", () => {
  assertExactEntryReads(recorded(), expected);
  assertEquals(assertExactEntryReads(recorded("HEAD"), []).map(read => read.method), ["HEAD"]);
  assertEquals(assertExactEntryReads(recorded("GET", "Image"), []), []);
});
Deno.test("entry reads reject unexpected, repeated, wrongly addressed or misattributed GETs", () => {
  assertThrows(() => assertExactEntryReads(recorded(), []));
  assertThrows(() => assertExactEntryReads(recorded("GET", "Fetch", "badgeRead"), expected));
  assertThrows(() => assertExactEntryReads(recorded("GET", "Fetch", "readBurnItem", url.replace("origin=fake", "origin=foreign")), expected));
  const repeated = recorded();
  repeated.set("two", { ...repeated.get("one"), id: "two" });
  assertThrows(() => assertExactEntryReads(repeated, expected));
  assertThrows(() => assertExactEntryReads(recorded("PUT"), []));
  assertThrows(() => assertExactEntryReads(recorded("POST", "Fetch", "inspect", "http://engine/inspect-image/local"), []));
});
Deno.test("entry reads retain failure and settlement evidence", () => {
  const network = recorded();
  recordEntryRead(network, "Network.loadingFailed", { requestId: "one", errorText: "cancelled" });
  assertEquals(network.get("one").settled, "failed");
  assertEquals(network.get("one").error, "cancelled");
  assertThrows(() => assertExactEntryReads(network, expected));
  assertExactEntryReads(network, [{ ...expected[0], settled: "failed" }]);
});

Deno.test("explicit File inspections require exact phases, endpoint, consumer, multipart and successful settlement", () => {
  const address = "http://engine/api/features/variations/inspect-image/fake";
  const expectedFiles = [{ phase: "selected", url: address }];
  const network = recorded("POST", "Fetch", "inspectImage", address);
  network.get("one").contentType = "multipart/form-data; boundary=native-file";
  assertEquals(assertExplicitFileInspections(network, expectedFiles).length, 1);
  assertThrows(() => assertExplicitFileInspections(network, []));
  for (const [key, value] of Object.entries({ phase: "reference selection", url, method: "PUT", type: "Image", status: 500, settled: "failed", callers: ["readBurnItem"], contentType: "application/json" })) {
    const changed = new Map([["one", { ...network.get("one"), [key]: value }]]);
    assertThrows(() => assertExplicitFileInspections(changed, expectedFiles));
  }
  const repeated = new Map([...network, ["two", { ...network.get("one"), id: "two" }]]);
  assertThrows(() => assertExplicitFileInspections(repeated, expectedFiles));
});

Deno.test("entry reply hold lets metadata finish before selected bytes are released", async () => {
  const calls = [], response = new Response("image");
  const original = (input, init) => { calls.push({ input, init }); return Promise.resolve(response); };
  const scope = { fetch: original, location: { href: "http://engine/" } };
  const hold = createEntryReplyHold(scope);
  let consumed = false;
  const get = scope.fetch(url).then(value => { consumed = true; return value; });
  assertEquals(await scope.fetch(url, { method: "HEAD" }), response);
  assertEquals(await scope.fetch("/api/collections/fake/meta"), response);
  assertEquals(consumed, false);
  assertEquals(hold.snapshot(), [{ url, ready: true, released: false }]);
  assertEquals(calls.length, 3);
  hold.release();
  assertEquals(await get, response);
  assertEquals(hold.snapshot()[0].released, true);
  hold.restore();
  assertEquals(scope.fetch, original);
});

Deno.test("entry reply hold releases late replies and observes Request methods", async () => {
  let finish;
  const scope = { fetch: () => new Promise(resolve => { finish = resolve; }), location: { href: "http://engine/" } };
  const hold = createEntryReplyHold(scope);
  const request = scope.fetch(new Request(url));
  hold.release();
  finish("late");
  assertEquals(await request, "late");
  assertEquals(hold.snapshot(), [{ url, ready: true, released: true }]);
  hold.restore();
});

Deno.test("entry reply hold browser adapter installs and forwards lifecycle", async () => {
  const expressions = [];
  const hold = await installEntryReplyHold({ evaluate(expression) { expressions.push(expression); return Promise.resolve([]); } });
  await hold.snapshot(); await hold.release(); await hold.restore();
  assertEquals(expressions.length, 4);
  assertEquals(expressions[0].includes("function createEntryReplyHold(scope)"), true);
  assertEquals(expressions.slice(1), ["window.__entryReplyHold.snapshot()", "window.__entryReplyHold.release();true", "window.__entryReplyHold.restore();true"]);
});

Deno.test("native reply gate retains responses until explicit release and scopes interception to entry images", async () => {
  const listeners = new Set(), calls = [];
  const cdp = {
    ws: { addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) },
    send: (method, params) => { calls.push({ method, params }); return Promise.resolve(); },
  };
  const gate = await holdNativeEntryReplies(cdp, "http://engine", 2);
  assertEquals(calls[0], { method: "Fetch.enable", params: { patterns: [{
    urlPattern: "http://engine/api/collections/*/entries/*/bytes*", resourceType: "Image", requestStage: "Response",
  }] } });
  let ready = false;
  const waiting = gate.ready.then(() => { ready = true; });
  for (const listener of listeners) listener({ data: JSON.stringify({ method: "Fetch.requestPaused", params: { requestId: "one" } }) });
  await Promise.resolve();
  assertEquals(ready, false);
  assertEquals(gate.count(), 1);
  for (const listener of listeners) listener({ data: JSON.stringify({ method: "Fetch.requestPaused", params: { requestId: "two" } }) });
  await waiting;
  assertEquals(gate.count(), 2);
  assertEquals(calls.length, 1);
  await gate.release();
  assertEquals(calls[1].method, "Fetch.disable");
  assertEquals(listeners.size, 0);
});
