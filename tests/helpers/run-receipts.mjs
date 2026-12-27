// Loopback-only test fixture. One owner for actual backend effects and controls.
import { uploadCandidate } from "../../src/features/variations/shared.mjs";
import { parseExactJson, stringifyExactJson } from "../../src/parameters.mjs";
import { createEnqueueGate } from "./enqueue-gate.mjs";

export const RUN_RECEIPT_HOSTS = ["127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4"];

export function typedDeclarations() {
  return {
    TypedSource: { input: { required: { label: ["STRING", {}] } }, output: ["IMAGE"], output_name: ["image"] },
    TypedUI: { input: { required: { flag: ["BOOLEAN", {}], nullable: ["CUSTOM", {}], object: ["CUSTOM", {}], array: ["CUSTOM", {}], wrapped: ["CUSTOM", {}],
      choice: [[false, null, 0, "0"], {}], connection: ["IMAGE", {}], peer: ["IMAGE", {}], image: ["IMAGE", {}], text: ["STRING", {}],
      seed: ["INT", { min: 0, max: 18446744073709551615n }] } }, output: ["IMAGE"], output_name: ["image"] },
  };
}

export function replaceReceiptJson(response, value) {
  const headers = new Headers(response.headers);
  for (const key of ["content-length", "content-encoding", "etag"]) headers.delete(key);
  headers.set("content-type", "application/json");
  return new Response(stringifyExactJson(value), { status: response.status, statusText: response.statusText, headers });
}

function closeReceiptSocket(socket) {
  if (socket.readyState < 2) {
    try { socket.close(1000, "Receipt bridge closed"); }
    catch { socket.addEventListener("open", () => socket.close(1000, "Receipt bridge closed"), { once: true }); }
  }
}

// Queue only during connection establishment. Both directions retain event order.
export function bridgeWebSockets(left, right, onDispose = () => {}) {
  const pending = new Map([[left, []], [right, []]]), listeners = [];
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [socket, type, listener] of listeners) socket.removeEventListener(type, listener);
    for (const socket of [left, right]) { pending.get(socket).length = 0; closeReceiptSocket(socket); }
    onDispose();
  }
  function listen(socket, type, listener) { socket.addEventListener(type, listener); listeners.push([socket, type, listener]); }
  function send(socket, data) {
    if (disposed) return;
    if (socket.readyState === 0) pending.get(socket).push(data);
    else if (socket.readyState === 1) { try { socket.send(data); } catch { dispose(); } }
    else dispose();
  }
  function flush(socket) {
    const queue = pending.get(socket);
    while (!disposed && queue.length) send(socket, queue.shift());
  }
  for (const [socket, peer] of [[left, right], [right, left]]) {
    socket.binaryType = "arraybuffer";
    listen(socket, "message", event => send(peer, event.data));
    listen(socket, "open", () => flush(socket));
    listen(socket, "error", dispose); listen(socket, "close", dispose);
  }
  return dispose;
}

export function createRunReceipts({ upstreamPort, typed = false, evidenceDirectory = null,
  fetch: fetchUpstream = globalThis.fetch, upgradeWebSocket = request => Deno.upgradeWebSocket(request),
  connectWebSocket = url => new WebSocket(url), now = () => performance.now(),
  delay: sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  writeEvidence = (path, text) => Deno.writeTextFile(path, text) } = {}) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw new Error("Explicit upstreamPort required");
  const requests = [], uploadReceipts = [], bridges = new Set(), controllers = new Set();
  let acceptance = "confirmed", delay = 0, gate = null, orderedGate = null, bodyGate = null, disposed = false;
  let enqueueGate = null, promptSequence = 0;
  let orderedForwardTail = Promise.resolve();
  function orderedForwardTurn() {
    const previous = orderedForwardTail, turn = Promise.withResolvers();
    orderedForwardTail = turn.promise;
    return { previous, release: turn.resolve };
  }
  function releaseBody() { bodyGate?.resolve(); bodyGate = null; }
  function controlOrdered(value) {
    if (value.action === "release") { orderedGate?.resolve(); orderedGate = null; releaseBody(); }
    if (value.action === "release-body") releaseBody();
    if (value.hold === true && !orderedGate) orderedGate = Promise.withResolvers();
    if (value.holdBodyAbove !== undefined) {
      releaseBody();
      bodyGate = { ...Promise.withResolvers(), above: value.holdBodyAbove, reached: 0 };
    }
    if (value.delay !== undefined) delay = value.delay;
  }
  async function waitForBody(request) {
    const held = bodyGate;
    if (!held || Number(request.headers.get("content-length")) <= held.above) return;
    held.reached++;
    const abort = () => held.resolve();
    request.signal.addEventListener("abort", abort, { once: true });
    try { if (request.signal.aborted) abort(); await held.promise; request.signal.throwIfAborted(); }
    finally { request.signal.removeEventListener("abort", abort); }
  }
  function snapshot() { return { requests: requests.map(item => ({ ...item })), uploads: uploadReceipts.length, uploadReceipts: uploadReceipts.map(item => ({ ...item })),
    bodyGate: bodyGate ? { above: bodyGate.above, reached: bodyGate.reached } : null }; }
  function gateState() { return gate ? { name: gate.name, reached: gate.receipt !== null, released: gate.released, receipt: gate.receipt } : null; }
  function releaseUpload() { if (gate) { gate.released = true; gate.release(); gate.reached.resolve(gate.receipt); } }
  function waitForUpload() {
    if (!gate) return Promise.reject(new Error("No upload gate armed"));
    return gate.reached.promise;
  }
  function armUpload(name) {
    if (typeof name !== "string" || !name) throw new Error("Upload gate requires a filename");
    releaseUpload();
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    let reached;
    const reachedPromise = new Promise(resolve => { reached = resolve; });
    gate = { name, receipt: null, released: false, promise, release, reached: { promise: reachedPromise, resolve: reached } };
  }
  function dispose() {
    disposed = true; releaseUpload(); orderedGate?.resolve(); orderedGate = null; releaseBody();
    enqueueGate?.release(); enqueueGate = null;
    for (const close of bridges) close();
    for (const controller of controllers) controller.abort();
    controllers.clear();
  }
  function upstreamUrl(url, websocket = false) {
    return new URL(url.pathname + url.search, `${websocket ? "ws" : "http"}://${url.hostname}:${upstreamPort}`);
  }
  // Keep cancellation live until the downstream consumes or cancels the stream.
  async function forward(request, url, body) {
    if (disposed) throw new Error("Receipt service disposed");
    const controller = new AbortController(); controllers.add(controller);
    function abort() { controller.abort(request.signal.reason); }
    function finish() { request.signal.removeEventListener("abort", abort); controllers.delete(controller); }
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    try {
      const headers = new Headers(request.headers); headers.delete("host");
      if (body) { headers.delete("content-type"); headers.delete("content-length"); }
      const outbound = new Request(upstreamUrl(url), { method: request.method, headers,
        body: body ?? request.body, signal: controller.signal, duplex: "half", redirect: "manual" });
      const response = await fetchUpstream(outbound);
      if (!response.body) { finish(); return response; }
      const reader = response.body.getReader();
      const stream = new ReadableStream({
        async pull(destination) {
          try {
            const item = await reader.read();
            if (item.done) { finish(); destination.close(); }
            else destination.enqueue(item.value);
          } catch (error) { finish(); destination.error(error); }
        },
        async cancel(reason) { controller.abort(reason); try { await reader.cancel(reason); } finally { finish(); } },
      });
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) { finish(); throw error; }
  }
  async function upload(request, url) {
    const form = await request.formData(), original = form.get("image");
    if (!(original instanceof File)) return Response.json({ error: "Missing image" }, { status: 400 });
    const held = gate?.name === original.name ? gate : null;
    for (let index = 0;; index++) {
      request.signal.throwIfAborted();
      if (disposed) throw new Error("Receipt service disposed");
      const body = new FormData();
      for (const [key, value] of form) body.append(key, key === "image" ? new File([original], uploadCandidate(original.name, index), { type: original.type }) : value);
      const response = await forward(request, url, body);
      if (response.status === 409) { await response.arrayBuffer(); continue; }
      if (!response.ok) return response;
      const text = await response.clone().text();
      const receipt = { name: original.name, size: original.size, response: JSON.parse(text), responseText: text,
        status: response.status, host: url.hostname, arrived: now() };
      uploadReceipts.push(receipt);
      if (evidenceDirectory) await writeEvidence(`${evidenceDirectory}/upload-${uploadReceipts.length}.json`, JSON.stringify(receipt));
      if (held && !held.released && !disposed) {
        held.receipt = receipt; held.reached.resolve(receipt);
        const abort = () => held.release();
        request.signal.addEventListener("abort", abort, { once: true });
        try { if (request.signal.aborted) abort(); await held.promise; request.signal.throwIfAborted(); }
        finally { request.signal.removeEventListener("abort", abort); }
      }
      return response;
    }
  }
  async function control(request, path) {
    if (path === "/__fixture/enqueue-gate") {
      if (request.method === "POST") {
        const value = await request.json();
        if (!Number.isSafeInteger(value.after) || value.after < 0)
          return Response.json({ error: "Invalid enqueue threshold" }, { status: 400 });
        enqueueGate?.release();
        enqueueGate = createEnqueueGate({ after: value.after });
      } else if (request.method === "DELETE") {
        enqueueGate?.release(); enqueueGate = null;
      } else if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(enqueueGate?.snapshot(promptSequence) ?? null);
    }
    if (path === "/__ordered") {
      if (request.method === "POST") {
        const value = await request.json();
        if (value.delay !== undefined && (!Number.isFinite(value.delay) || value.delay < 0))
          return Response.json({ error: "Invalid delay" }, { status: 400 });
        if (value.holdBodyAbove !== undefined && (!Number.isSafeInteger(value.holdBodyAbove) || value.holdBodyAbove < 0))
          return Response.json({ error: "Invalid body threshold" }, { status: 400 });
        if (value.delay === undefined && value.hold !== true && value.holdBodyAbove === undefined && !["release", "release-body"].includes(value.action))
          return Response.json({ error: "Invalid ordered control" }, { status: 400 });
        controlOrdered(value);
      } else if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(snapshot());
    }
    if (path === "/__fixture/acceptance") {
      if (request.method === "POST") {
        const mode = (await request.json()).mode;
        if (!["confirmed", "rejected", "partial", "uncertain"].includes(mode)) return Response.json({ error: "Invalid acceptance" }, { status: 400 });
        acceptance = mode;
      } else if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json({ mode: acceptance });
    }
    if (path === "/__fixture/upload-gate") {
      if (request.method === "POST") {
        const value = await request.json();
        if (value.action === "release") releaseUpload();
        else if (value.action === "arm" && typeof value.name === "string" && value.name) armUpload(value.name);
        else return Response.json({ error: "Invalid upload gate control" }, { status: 400 });
      } else if (request.method === "DELETE") { releaseUpload(); gate = null; }
      else if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(gateState());
    }
    return null;
  }
  async function handle(request) {
    if (disposed) return new Response("Receipt service disposed", { status: 503 });
    const url = new URL(request.url);
    if (!RUN_RECEIPT_HOSTS.includes(url.hostname)) return new Response("Loopback fixture only", { status: 403 });
    const controlled = await control(request, url.pathname);
    if (controlled) return controlled;
    if (disposed) return new Response("Receipt service disposed", { status: 503 });
    if (url.pathname === "/ws" && request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const { socket, response } = upgradeWebSocket(request);
      try {
        const upstream = connectWebSocket(upstreamUrl(url, true).href);
        const close = bridgeWebSockets(socket, upstream, () => bridges.delete(close));
        bridges.add(close);
      } catch (error) { closeReceiptSocket(socket); throw error; }
      return response;
    }
    if (request.method === "POST" && url.pathname === "/api/upload/image") return upload(request, url);
    const prompt = request.method === "POST" && url.pathname === "/api/prompt";
    const admission = prompt ? { gate: enqueueGate, number: ++promptSequence } : null;
    const mode = acceptance, replyDelay = delay, heldReply = orderedGate;
    // Every prompt takes a forwarding turn, independently of the reply gate.
    // Neither cloned-body reading nor concurrent upstream connections may
    // reorder handler arrivals. Release on upstream receipt, before any held reply.
    const turn = prompt ? orderedForwardTurn() : null;
    let record = null;
    try {
      // Count held arrivals before the serial forwarding turn. A gate behind
      // that turn can see only its first request until an upstream timeout.
      if (admission?.gate) await admission.gate.wait(admission.number);
      if (turn) await turn.previous;
      if (prompt) await waitForBody(request);
      record = prompt ? { body: await request.clone().text(), arrived: now(), mode, forwarded: false } : null;
      if (record) requests.push(record);
      let response;
      if (prompt && mode === "rejected") response = Response.json({ error: "Controlled rejection" }, { status: 400 });
      else { if (record) record.forwarded = true; response = await forward(request, url); }
      if (record?.forwarded) { record.upstreamResponseText = await response.clone().text(); record.upstreamStatus = response.status; }
      turn?.release();
      if (prompt && response.ok && mode !== "confirmed") {
        const receipt = parseExactJson(await response.text());
        if (mode === "uncertain") delete receipt.prompt_id;
        else if (mode === "partial") receipt.node_errors = { "9": { errors: [{ message: "Controlled partial acceptance" }] } };
        response = replaceReceiptJson(response, receipt);
      }
      if (typed && url.pathname === "/api/object_info" && response.ok) response = replaceReceiptJson(response, { ...parseExactJson(await response.text()), ...typedDeclarations() });
      if (record) {
        record.responseText = await response.clone().text(); record.status = response.status;
        if (heldReply) {
          const release = () => heldReply.resolve();
          request.signal.addEventListener("abort", release, { once: true });
          try { if (request.signal.aborted) release(); await heldReply.promise; request.signal.throwIfAborted(); }
          finally { request.signal.removeEventListener("abort", release); }
        }
        if (replyDelay) await sleep(replyDelay);
        record.replied = now();
      }
      return response;
    } catch (error) { if (record) { record.error = String(error); record.replied = now(); } throw error; }
    finally { turn?.release(); }
  }
  return { handle, snapshot, gateState, armUpload, waitForUpload, releaseUpload, dispose };
}

export function receiptServiceOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--typed") options.typed = true;
    else if (["--port", "--upstream-port", "--evidence-dir"].includes(key) && args[i + 1]) {
      const value = args[++i];
      if (key === "--port") options.port = Number(value);
      else if (key === "--upstream-port") options.upstreamPort = Number(value);
      else options.evidenceDirectory = value;
    } else throw new Error(`Unknown or incomplete argument: ${key}`);
  }
  for (const key of ["port", "upstreamPort"]) if (!Number.isInteger(options[key]) || options[key] < 1 || options[key] > 65535) throw new Error(`Explicit ${key} required`);
  if (options.port === options.upstreamPort) throw new Error("Listen and upstream ports must differ");
  return options;
}

if (import.meta.main) {
  const options = receiptServiceOptions(Deno.args);
  if (options.evidenceDirectory) await Deno.mkdir(options.evidenceDirectory, { recursive: true });
  const owner = createRunReceipts(options), servers = [];
  async function shutdown() { owner.dispose(); await Promise.all(servers.map(server => server.shutdown())); }
  Deno.addSignalListener("SIGTERM", shutdown); Deno.addSignalListener("SIGINT", shutdown);
  try {
    for (const hostname of RUN_RECEIPT_HOSTS) servers.push(Deno.serve({ hostname, port: options.port }, owner.handle));
    await Promise.all(servers.map(server => server.finished));
  } finally { await shutdown(); }
}
