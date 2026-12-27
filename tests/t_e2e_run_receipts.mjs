import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { bridgeWebSockets, createRunReceipts, receiptServiceOptions, replaceReceiptJson, RUN_RECEIPT_HOSTS, typedDeclarations } from "./helpers/run-receipts.mjs";

function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }
function request(path, body, method = body === undefined ? "GET" : "POST") {
  return new Request(`http://127.0.0.1:19912${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function control(owner, path, body, method) { const response = await owner.handle(request(path, body, method)); return response.json(); }
function uploadRequest(name, signal) {
  const body = new FormData(); body.append("image", new File(["actual bytes"], name, { type: "image/png" })); body.append("type", "input");
  return new Request("http://127.0.0.1:19912/api/upload/image", { method: "POST", body, signal });
}

Deno.test("receipt JSON replacement: exact values and body-consistent headers retain status", async () => {
  const response = replaceReceiptJson(new Response("old", { status: 202,
    headers: { "content-length": "3", "content-encoding": "gzip", etag: "old", "x-fixture": "kept" } }), { seed: 18446744073709551615n });
  assertEquals(response.status, 202); assertEquals(response.headers.get("x-fixture"), "kept");
  for (const key of ["content-length", "content-encoding", "etag"]) assertEquals(response.headers.get(key), null);
  assertEquals(await response.text(), '{"seed":18446744073709551615}');
});

Deno.test("ordered reply gate: explicit release, atomic re-arm and disposal drain held replies", async () => {
  let forwarded = 0;
  const entered = [deferred(), deferred(), deferred()];
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: () => {
    entered[forwarded].resolve(); return Response.json({ prompt_id: String(++forwarded) });
  } });
  const replies = [];
  try {
    await control(owner, "/__ordered", { hold: true });
    const first = owner.handle(request("/api/prompt", { n: 1 })).then(r => { replies.push(1); return r; });
    const second = owner.handle(request("/api/prompt", { n: 2 })).then(r => { replies.push(2); return r; });
    await Promise.all(entered.slice(0, 2).map(item => item.promise));
    assertEquals(replies, []);
    assertEquals(owner.snapshot().requests.length, 2);
    await control(owner, "/__ordered", { action: "release", hold: true });
    assertEquals((await Promise.all([first, second])).map(r => r.status), [200, 200]);
    const third = owner.handle(request("/api/prompt", { n: 3 })).then(r => { replies.push(3); return r; });
    await entered[2].promise;
    assertEquals(replies.sort(), [1, 2], "the next target uses the new latch");
    owner.dispose();
    assertEquals((await third).status, 200);
    assertEquals(replies.sort(), [1, 2, 3]);
  } finally { owner.dispose(); }
});

Deno.test("enqueue admission gate observes three held requests before serial upstream forwarding", async () => {
  const forwarded = [];
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: async req => {
    forwarded.push((await req.json()).n);
    return Response.json({ prompt_id: String(forwarded.length) });
  } });
  let held = [];
  try {
    await (await owner.handle(request("/api/prompt", { n: 0 }))).text();
    await control(owner, "/__fixture/enqueue-gate", { after: 1 });
    held = [1, 2, 3].map(n => owner.handle(request("/api/prompt", { n })));
    // Let the async control-dispatch boundary admit the three request handlers.
    await Promise.resolve();
    assertEquals(await control(owner, "/__fixture/enqueue-gate"), { after: 1, recorded: 1, waiting: 3 });
    assertEquals(forwarded, [0], "waiting requests have not been enqueued upstream");
    await control(owner, "/__fixture/enqueue-gate", undefined, "DELETE");
    await Promise.all((await Promise.all(held)).map(response => response.text()));
    assertEquals(forwarded, [0, 1, 2, 3], "all held requests drain exactly once in order");
  } finally { owner.dispose(); await Promise.allSettled(held); }
});

for (const hold of [false, true]) Deno.test(`receipt forwarding preserves slow-body order with reply gate=${hold}`, async () => {
  const forwarded = [], bothForwarded = deferred();
  let controller, first, second;
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: async req => {
    forwarded.push(await req.text());
    if (forwarded.length === 2) bothForwarded.resolve();
    return Response.json({ prompt_id: String(forwarded.length) });
  } });
  try {
    if (hold) await control(owner, "/__ordered", { hold: true });
    const body = new ReadableStream({ start(value) { controller = value; } });
    first = owner.handle(new Request("http://127.0.0.1:19912/api/prompt", { method: "POST", body, duplex: "half" }));
    second = owner.handle(request("/api/prompt", { n: 2 }));
    await control(owner, "/__ordered");
    await new Promise(resolve => setTimeout(resolve, 0));
    assertEquals(forwarded, []);
    controller.enqueue(new TextEncoder().encode('{"n":1}')); controller.close();
    await bothForwarded.promise;
    assertEquals(forwarded, ['{"n":1}', '{"n":2}']);
    assertEquals(owner.snapshot().requests.map(item => item.body), forwarded);
    if (hold) assert(owner.snapshot().requests.every(item => item.replied === undefined));
    await control(owner, "/__ordered", { action: "release" });
    assertEquals((await Promise.all([first, second])).map(response => response.status), [200, 200]);
  } finally {
    try { controller?.close(); } catch { /* already closed */ }
    owner.dispose(); await Promise.allSettled([first, second].filter(Boolean));
  }
});

Deno.test("receipt forwarding waits for upstream acceptance even without a reply gate", async () => {
  const entered = deferred(), release = deferred(), forwarded = [];
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: async req => {
    const body = await req.json(); forwarded.push(body.n);
    if (body.n === 1) { entered.resolve(); await release.promise; }
    return Response.json({ prompt_id: String(body.n) });
  } });
  let first, second;
  try {
    first = owner.handle(request("/api/prompt", { n: 1 })); await entered.promise;
    second = owner.handle(request("/api/prompt", { n: 2 }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assertEquals(forwarded, [1]);
    release.resolve();
    assertEquals((await Promise.all([first, second])).map(r => r.status), [200, 200]);
    assertEquals(forwarded, [1, 2]);
  } finally { release.resolve(); owner.dispose(); await Promise.allSettled([first, second].filter(Boolean)); }
});

for (const release of ["release-body", "release", "dispose"]) Deno.test(`ordered body gate: ${release} resumes only after explicit release`, async () => {
  let reads = 0, forwards = 0, pending, small;
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: async req => {
    await req.text(); forwards++; return Response.json({ prompt_id: String(forwards) });
  } });
  try {
    await control(owner, "/__ordered", { holdBodyAbove: 4 });
    const large = new Request("http://127.0.0.1:19912/api/prompt",
      { method: "POST", headers: { "content-length": "5" }, body: "12345" });
    large.clone = function recordRead() { reads++; return Request.prototype.clone.call(large); };
    pending = owner.handle(large);
    await control(owner, "/__ordered");
    assertEquals(owner.snapshot().bodyGate.reached, 1);
    assertEquals(reads, 0);
    assertEquals(forwards, 0);
    assertEquals(owner.snapshot().requests.length, 0);
    // Smaller prompts keep their forwarding position behind the held body.
    small = owner.handle(request("/api/prompt", {}));
    await control(owner, "/__ordered");
    assertEquals(forwards, 0);
    if (release === "dispose") {
      owner.dispose();
      await assertRejects(() => pending, Error, "disposed");
      await assertRejects(() => small, Error, "disposed");
    } else {
      await control(owner, "/__ordered", { action: release });
      assertEquals((await pending).status, 200);
      assertEquals((await small).status, 200);
      assertEquals(reads, 1);
      assertEquals(forwards, 2);
    }
  } finally { owner.dispose(); await Promise.allSettled([pending, small].filter(Boolean)); }
});

Deno.test("receipt fixture: modes record actual forwarded effects and exact prompt bodies", async () => {
  const bodies = []; let clock = 0;
  const owner = createRunReceipts({ upstreamPort: 19914, now: () => ++clock, fetch: async req => {
    bodies.push(await req.text()); return Response.json({ prompt_id: `real-${bodies.length}`, node_errors: {} });
  } });
  const raw = '{"prompt":{"seed":18446744073709551615}}';
  try {
    for (const mode of ["confirmed", "rejected", "partial", "uncertain"]) {
      await control(owner, "/__fixture/acceptance", { mode });
      const response = await owner.handle(new Request("http://127.0.0.1:19912/api/prompt", { method: "POST", body: raw }));
      const receipt = await response.json();
      assertEquals(response.status, mode === "rejected" ? 400 : 200);
      if (mode === "uncertain") assertEquals(receipt.prompt_id, undefined);
      if (mode === "partial") assert(receipt.prompt_id && receipt.node_errors["9"]);
    }
    assertEquals(bodies, [raw, raw, raw]);
    const observed = await control(owner, "/__ordered");
    assertEquals(observed.requests.map(item => item.forwarded), [true, false, true, true]);
    assertEquals(JSON.parse(observed.requests[3].upstreamResponseText).prompt_id, "real-3");
    assert(observed.requests.every(item => item.body === raw && item.replied > item.arrived));
  } finally { owner.dispose(); }
});

Deno.test("receipt fixture: arrival order is independent of replies and mode captured per request", async () => {
  const first = deferred(), entered = deferred(); let calls = 0, clock = 0;
  const owner = createRunReceipts({ upstreamPort: 19914, now: () => ++clock, fetch: async () => {
    return Response.json({ prompt_id: String(++calls) });
  }, delay: async () => { entered.resolve(); await first.promise; } });
  try {
    await control(owner, "/__ordered", { delay: 1 });
    const a = owner.handle(request("/api/prompt", { n: 1 })); await entered.promise;
    await control(owner, "/__ordered", { delay: 0 });
    await control(owner, "/__fixture/acceptance", { mode: "uncertain" });
    const b = await owner.handle(request("/api/prompt", { n: 2 })); assertEquals(await b.json(), {});
    first.resolve(); assertEquals(await (await a).json(), { prompt_id: "1" });
    const records = owner.snapshot().requests;
    assert(records[0].arrived < records[1].arrived); assert(records[0].replied > records[1].replied);
  } finally { first.resolve(); owner.dispose(); }
});

Deno.test("receipt fixture: upload collision, saved evidence, reached-after-effect and one-shot release", async () => {
  const names = [], evidence = [], stored = deferred(), allowEvidence = deferred();
  const owner = createRunReceipts({ upstreamPort: 19914, evidenceDirectory: "/evidence", fetch: async req => {
    const form = await req.formData(), image = form.get("image"); names.push(image.name);
    assertEquals(await image.text(), "actual bytes"); assertEquals(form.get("type"), "input");
    return names.length === 1 ? new Response("collision", { status: 409 }) : Response.json({ name: image.name, type: "input" });
  }, writeEvidence: async (path, text) => { evidence.push({ path, receipt: JSON.parse(text) }); stored.resolve(); await allowEvidence.promise; } });
  let delivered = false;
  try {
    await control(owner, "/__fixture/upload-gate", { action: "arm", name: "lifecycle-handoff.png" });
    const pending = owner.handle(uploadRequest("lifecycle-handoff.png")).then(response => { delivered = true; return response; });
    await stored.promise;
    assertEquals(owner.gateState().reached, false); assertEquals(owner.snapshot().uploads, 1); assertEquals(delivered, false);
    allowEvidence.resolve();
    await owner.waitForUpload();
    assertEquals(owner.gateState().reached, true);
    assertEquals(evidence[0].receipt.name, "lifecycle-handoff.png"); assertEquals(evidence[0].receipt.size, 12);
    assertEquals(evidence[0].receipt.response.name, names[1]); assert(names[1] !== names[0]);
    await control(owner, "/__fixture/upload-gate", { action: "release" });
    assertEquals((await (await pending).json()).name, names[1]); assertEquals(names.length, 2);
    assertEquals(owner.snapshot().uploads, 1);
    await control(owner, "/__fixture/upload-gate", undefined, "DELETE"); assertEquals(owner.gateState(), null);
  } finally { allowEvidence.resolve(); owner.dispose(); }
});

Deno.test("receipt fixture: filename scope and disposal release held successful uploads", async () => {
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: async req => Response.json({ name: (await req.formData()).get("image").name }) });
  owner.armUpload("held.png");
  assertEquals((await (await owner.handle(uploadRequest("other.png"))).json()).name, "other.png");
  assertEquals(owner.gateState().reached, false);
  const pending = owner.handle(uploadRequest("held.png"));
  await owner.waitForUpload();
  owner.dispose();
  assertEquals((await (await pending).json()).name, "held.png");
  assertEquals((await owner.handle(request("/__ordered"))).status, 503);
});

Deno.test("receipt fixture: ordinary HTTP forwards method, query, alias, raw body, range and cancellation", async () => {
  let outbound, cancelled = false;
  const owner = createRunReceipts({ upstreamPort: 19914, fetch: async req => {
    outbound = req; assertEquals(await req.text(), "raw body");
    return new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array([1, 2])); }, cancel() { cancelled = true; } }),
      { status: 206, headers: { "content-range": "bytes 0-1/12", "content-type": "video/mp4", "x-original": "yes" } });
  } });
  try {
    const response = await owner.handle(new Request("http://127.0.0.3:19912/api/view?filename=x", { method: "POST", body: "raw body", headers: { range: "bytes=0-1", "x-input": "kept" } }));
    assertEquals(outbound.url, "http://127.0.0.3:19914/api/view?filename=x"); assertEquals(outbound.method, "POST");
    assertEquals(outbound.headers.get("range"), "bytes=0-1"); assertEquals(outbound.headers.get("x-input"), "kept");
    assertEquals(response.status, 206); assertEquals(response.headers.get("content-range"), "bytes 0-1/12");
    const reader = response.body.getReader(); assertEquals((await reader.read()).value, new Uint8Array([1, 2]));
    await reader.cancel(); assert(cancelled); assert(outbound.signal.aborted);
  } finally { owner.dispose(); }
});

Deno.test("receipt fixture: request abort reaches upstream; delay and typed schemas are optional", async () => {
  let signal, delayValue;
  const abort = new AbortController(), owner = createRunReceipts({ upstreamPort: 19914, typed: true,
    delay: async value => { delayValue = value; }, fetch: async req => { signal = req.signal; return Response.json({ stock: true, prompt_id: "actual" }); } });
  try {
    const response = await owner.handle(new Request("http://127.0.0.1:19912/api/view", { signal: abort.signal }));
    abort.abort(); assert(signal.aborted); await response.text();
    await control(owner, "/__ordered", { delay: 23 });
    await (await owner.handle(request("/api/prompt", {}))).text(); assertEquals(delayValue, 23);
    const typed = await (await owner.handle(request("/api/object_info"))).text();
    assert(typed.includes('"max":18446744073709551615'));
    assertEquals(JSON.parse(typed).TypedUI.input.required.choice[0], [false, null, 0, "0"]);
    assertEquals(JSON.parse(typed).stock, true);
    assertEquals(Object.keys(typedDeclarations()), ["TypedSource", "TypedUI"]);
  } finally { owner.dispose(); }
});

class Socket extends EventTarget {
  readyState = 0; sent = []; closes = 0;
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  message(data) { this.dispatchEvent(new MessageEvent("message", { data })); }
  send(data) { if (this.readyState !== 1) throw new Error("not open"); this.sent.push(data); }
  close() { this.closes++; this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

for (const terminal of ["error", "close", "dispose"]) Deno.test(`receipt websocket: ordered text/binary queue and paired ${terminal}`, () => {
  const left = new Socket(), right = new Socket(); let disposed = 0;
  const dispose = bridgeWebSockets(left, right, () => disposed++);
  left.open(); left.message("first"); const binary = new Uint8Array([3, 4]).buffer; left.message(binary);
  assertEquals(right.sent, []); right.open(); assertEquals(right.sent, ["first", binary]);
  right.message("reply"); assertEquals(left.sent, ["reply"]); assertEquals(left.binaryType, "arraybuffer");
  if (terminal === "dispose") dispose(); else left.dispatchEvent(new Event(terminal));
  assertEquals(disposed, 1); assertEquals(left.closes, 1); assertEquals(right.closes, 1);
  left.message("late"); assertEquals(right.sent.length, 2); dispose(); assertEquals(disposed, 1);
});

Deno.test("receipt websocket: handler bridges /ws on the same alias and disposes both sockets", async () => {
  const left = new Socket(), right = new Socket(); let url;
  const owner = createRunReceipts({ upstreamPort: 19914,
    upgradeWebSocket: () => ({ socket: left, response: new Response("upgrade port") }),
    connectWebSocket: value => { url = value; return right; } });
  await (await owner.handle(new Request("http://127.0.0.4:19912/ws?clientId=test", { headers: { upgrade: "websocket" } }))).text();
  assertEquals(url, "ws://127.0.0.4:19914/ws?clientId=test");
  owner.dispose(); assertEquals(left.closes, 1); assertEquals(right.closes, 1);
});

Deno.test("receipt websocket: upstream construction failure closes the upgraded peer", async () => {
  const socket = new Socket();
  const owner = createRunReceipts({ upstreamPort: 19914,
    upgradeWebSocket: () => ({ socket, response: new Response("upgrade port") }),
    connectWebSocket: () => { throw new Error("connect failed"); } });
  try {
    await assertRejects(() => owner.handle(new Request("http://127.0.0.1:19912/ws", { headers: { upgrade: "websocket" } })), Error, "connect failed");
    assertEquals(socket.closes, 1);
  } finally { owner.dispose(); }
});

Deno.test("receipt service options require explicit distinct ports and preserve four aliases", () => {
  assertEquals(receiptServiceOptions(["--port", "19912", "--upstream-port", "19914", "--typed", "--evidence-dir", "/disk/evidence"]),
    { port: 19912, upstreamPort: 19914, typed: true, evidenceDirectory: "/disk/evidence" });
  assertThrows(() => receiptServiceOptions([]), Error, "Explicit");
  assertThrows(() => receiptServiceOptions(["--port", "19912", "--upstream-port", "19912"]), Error, "differ");
  assertThrows(() => createRunReceipts(), Error, "Explicit");
  assertEquals(RUN_RECEIPT_HOSTS, ["127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4"]);
});
