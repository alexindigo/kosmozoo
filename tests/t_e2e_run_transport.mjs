import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { classifyRunRequest: classify, mutateRunJson, createRunTransport, installRunTransport } = createRequire(import.meta.url)("./e2e/run-transport.cjs");
const root = "http://localhost/api/features/variations/history";
const target = `${root}/run%20one/targets/2/run`;
const { waitForUploadGate } = createRequire(import.meta.url)("./e2e/variations-lifecycle.cjs");

Deno.test("Lifecycle gate wait: only reached upstream receipt releases the waiter", async () => {
  const signal = new AbortController().signal, calls = [], gate = { reached: true, receipt: { name: "lifecycle-handoff.png" } };
  let reads = 0;
  const result = await waitForUploadGate("http://fake", {
    signal,
    read: (url, options) => { assertEquals(url, "http://fake/__fixture/upload-gate"); assert(options.signal === signal); calls.push("read"); return Response.json(++reads === 3 ? gate : { reached: false }); },
    pause: (_delay, _value, options) => { assert(options.signal === signal); calls.push("pause"); },
  });
  assertEquals(result, gate); assertEquals(calls, ["read", "pause", "read", "pause", "read"]);
  await assertRejects(() => waitForUploadGate("http://fake", { signal, read: () => new Response("failure", { status: 500 }) }));
});

Deno.test("Run classifier: exact routes, methods, Request/URL inputs and proof indices", () => {
  assertEquals(classify(root, { method: "POST" }), { kind: "capture", runId: null });
  assertEquals(classify(new URL(target), { method: "post" }), { kind: "target", runId: "run one", targetIndex: 2 });
  assertEquals(classify(new Request(target, { method: "POST" })), { kind: "target", runId: "run one", targetIndex: 2 });
  assertEquals(classify(new Request(target, { method: "POST" }), { method: "GET" }), null);
  assertEquals(classify(`${root}/r/resources/file%20one`, { method: "PUT" }), { kind: "resource", runId: "r", resourceId: "file one" });
  for (const kind of ["prepare", "finish"]) assertEquals(classify(`${root}/r/${kind}`, { method: "POST" }), { kind, runId: "r" });
  assertEquals(classify(`${root}/r/targets/0/proof?offset=65536`), { kind: "proof-header", runId: "r", targetIndex: 0, offset: "65536" });
  assertEquals(classify(`${root}/r/targets/1/proof?job=3`), { kind: "proof-job", runId: "r", targetIndex: 1, jobIndex: 3, offset: "0" });
  for (const path of ["/api/features/variations/run", `${root}/r/targets/2/run/extra`, `${root}/r/targets/02/run`, `${root}/r/targets/9007199254740992/run`]) assertEquals(classify(path, { method: "POST" }), null);
  assertEquals(classify(`${root}/r/targets/1/proof?job=-1`), null);
  assertEquals(classify(`${root}/r/resources/%XX`, { method: "PUT" }), null);
});

Deno.test("Run capture: string identity is correlated without reserializing the recipe", async () => {
  const scope = { fetch: async () => Response.json({ ok: true }) }, owner = createRunTransport(scope);
  const id = owner.add({ kind: "capture" });
  const raw = '{"runId":"captured","recipe":{"seed":18446744073709551615}}';
  try {
    await (await scope.fetch(root, { method: "POST", body: new Blob([raw]) })).text();
    const event = await owner.waitForMatch(id);
    assertEquals(event.runId, "captured"); assertEquals(event.requestText, raw);
  } finally { owner.restore(); }
});

Deno.test("Run mutation: cloned actual JSON retains exact uint64 and fails on missing paths", () => {
  const raw = '{"seed":18446744073709551615,"ack":{"requestId":"real","operations":[1,2]}}';
  assertEquals(mutateRunJson(raw, { name: "set", path: ["ack", "requestId"], value: "foreign" }), '{"seed":18446744073709551615,"ack":{"requestId":"foreign","operations":[1,2]}}');
  assertEquals(mutateRunJson(raw, { name: "splice", path: ["ack", "operations"], index: 0, count: 1 }), '{"seed":18446744073709551615,"ack":{"requestId":"real","operations":[2]}}');
  assertEquals(mutateRunJson(raw, { name: "delete", path: ["ack", "requestId"] }), '{"seed":18446744073709551615,"ack":{"operations":[1,2]}}');
  assertThrows(() => mutateRunJson(raw, { name: "set", path: ["missing"], value: 1 }), Error, "Missing");
  assertThrows(() => mutateRunJson(raw, { name: "set", path: ["__proto__", "x"], value: 1 }), Error, "own-data");
});

Deno.test("Run observer: raw capture and actual held receipt, count, restoration of earlier wrapper", async () => {
  let sends = 0;
  const raw = '{"seed":18446744073709551615}';
  const previous = async () => { sends++; return new Response(raw); };
  const scope = { fetch: previous }, owner = createRunTransport(scope);
  const id = owner.add({ kind: "target", targetIndex: 2, action: "hold" });
  let delivered = false;
  const pending = scope.fetch(new Request(target, { method: "POST", body: raw })).then(response => { delivered = true; return response.text(); });
  const event = await owner.waitForMatch(id);
  assertEquals(sends, 1); assertEquals(delivered, false);
  assertEquals(event.requestText, raw); assertEquals(event.responseText, raw); assert(event.held);
  assertEquals(owner.snapshot().rules, [{ id, matches: 1 }]);
  owner.restore(); assert(scope.fetch === previous);
  assertEquals(await pending, raw); assertEquals(delivered, true);
});

Deno.test("Run insert: only absent object fields, preserving real receipt and exact uint64", () => {
  const raw = '{"id":"real","state":"confirmed","seed":18446744073709551615,"effectCounts":{"confirmed":1},"jobs":[],"empty":null}';
  const problem = { code: "run-receipt", message: "controlled problem" };
  assertEquals(mutateRunJson(raw, { name: "insert", path: ["problem"], value: problem }), raw.slice(0, -1) + ',"problem":{"code":"run-receipt","message":"controlled problem"}}');
  for (const path of [["state"], ["jobs", "0"], ["empty", "problem"]]) assertThrows(() => mutateRunJson(raw, { name: "insert", path, value: problem }), Error, "Insert requires");
  assertThrows(() => mutateRunJson(raw, { name: "insert", path: ["missing", "problem"], value: problem }), Error, "Missing mutation path");
  for (const key of ["__proto__", "constructor", "prototype"]) assertThrows(() => mutateRunJson(raw, { name: "insert", path: [key], value: problem }), Error, "own-data");
});

Deno.test("Run observer: request gate precedes dispatch, explicit failure never dispatches", async () => {
  let sends = 0;
  const scope = { fetch: async () => { sends++; return Response.json({ ok: true }); } }, owner = createRunTransport(scope);
  const id = owner.add({ kind: "target", action: "fail", phase: "request", hold: true, status: 400, body: "long error" });
  const pending = scope.fetch(target, { method: "POST" });
  await owner.waitForMatch(id); assertEquals(sends, 0);
  owner.release(id);
  const response = await pending;
  assertEquals(response.status, 400); assertEquals(await response.text(), "long error"); assertEquals(sends, 0);
  owner.restore();
});

Deno.test("Run observer: actual response mutation, unrelated routes and target filters", async () => {
  const raw = '{"seed":18446744073709551615,"count":1}'; let sends = 0;
  const scope = { fetch: async () => { sends++; return new Response(raw, { headers: { "content-length": "42", etag: "old" } }); } };
  const owner = createRunTransport(scope), id = owner.add({ kind: "target", targetIndex: 2, action: "mutate", mutation: { name: "set", path: ["count"], value: 0 } });
  try {
    for (const path of ["http://localhost/api/features/variations/run", target.replace("/2/", "/1/")]) assertEquals(await (await scope.fetch(path, { method: "POST" })).text(), raw);
    const response = await scope.fetch(target, { method: "POST" });
    assertEquals(response.headers.get("content-length"), null); assertEquals(response.headers.get("etag"), null);
    assertEquals(await response.text(), '{"seed":18446744073709551615,"count":0}');
    assertEquals(owner.snapshot().events[0].responseText, raw);
    assertEquals(owner.snapshot().rules, [{ id, matches: 1 }]); assertEquals(sends, 3);
  } finally { owner.restore(); }
});

Deno.test("Run observer: abort and restore settle gates and absent-match waiters", async () => {
  const scope = { fetch: async () => Response.json({ ok: true }) }, owner = createRunTransport(scope);
  const id = owner.add({ kind: "target", action: "hold", phase: "request" });
  const controller = new AbortController(), pending = scope.fetch(target, { method: "POST", signal: controller.signal });
  const rejected = assertRejects(() => pending, DOMException);
  await owner.waitForMatch(id); controller.abort(); await rejected;
  const absent = assertRejects(() => owner.waitForMatch(id, 2), Error, "restored");
  owner.restore(); await absent;
});

Deno.test("Run CDP adapter: serialized owner exposes the same install/release/restore API", async () => {
  // Evaluate in an isolated JS realm, not a browser; no product API involved.
  const { runInNewContext } = await import("node:vm");
  const context = { URL, Request, Response, Headers, JSON, fetch: async () => Response.json({ count: 1 }) };
  const previous = context.fetch;
  const page = { evaluate: code => runInNewContext(code, context), poll: async code => { assert(await runInNewContext(code, context)); } };
  const owner = await installRunTransport(page, [{ id: "receipt", kind: "target", action: "observe" }]);
  try {
    await (await context.fetch(target, { method: "POST" })).text();
    assertEquals((await owner.waitForMatch("receipt")).rules[0].matches, 1);
    await owner.release("receipt");
  } finally { await owner.restore(); }
  assert(context.fetch === previous);
});
