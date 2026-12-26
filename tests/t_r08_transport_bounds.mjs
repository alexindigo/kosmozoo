import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as comfy from "../src/backings/comfy.mjs";
import { buildContext } from "../src/context.mjs";
import { makePexelsClient } from "../src/features/variations/pexels.mjs";
import * as lifetimeModule from "../src/lifetime.mjs";
import { stringifyExactJson } from "../src/parameters.mjs";
import { testZip } from "./helpers/zip.mjs";

const { EngineLifetime } = lifetimeModule;
const address = "fixture.invalid:8188";
const old = { n: { class_type: "Seed", inputs: { seed: 1 } } };
const newest = { n: { class_type: "Seed", inputs: { seed: 9007199254740993n } } };

async function waitForEvent(promise) {
  let timeout;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Fixture event was not observed")), 5000);
    })]);
  } finally { clearTimeout(timeout); }
}

function output(filename, subfolder = "set", type = "output") {
  return { filename, subfolder, type };
}

function historyEntry(queue, prompt, items) {
  return { prompt: [queue, `prompt-${queue}`, prompt], outputs: { node: { archive_results: items } } };
}

function archiveBytes(name, prompt) {
  return testZip([{ name: "member.txt", text: name }], prompt ? stringifyExactJson({ prompt }) : "");
}

Deno.test("R08: concurrent stale archive ingests and telemetry share one full history read", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-r08-archive-" });
  const lifetime = new EngineLifetime();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), atLookup = Promise.withResolvers();
  const names = Array.from({ length: 16 }, (_, index) => `archive-${index}.zip`);
  const items = names.map(name => output(name));
  const history = {
    old: historyEntry(12, old, items),
    latest: historyEntry(-3, newest, items),
    temp: historyEntry(14, old, names.map(name => output(name, "set", "temp"))),
    otherFolder: historyEntry(15, old, names.map(name => output(name, "elsewhere"))),
    invalidPath: historyEntry(16, old, [output(`set/${names[0]}`, "")]),
    invalidPrompt: historyEntry(17, { n: { inputs: {} } }, items),
  };
  let engine, historyGets = 0, sourceHeads = 0, work = [];
  lifetime.fetch = async function fakeHistory(url, options) {
    if (options.method === "HEAD") {
      const parsed = new URL(url);
      assertEquals(parsed.origin, `http://${address}`);
      assertEquals(parsed.pathname, "/api/view");
      assertEquals(parsed.searchParams.get("type"), "output");
      assertEquals(parsed.searchParams.get("subfolder"), "set");
      const leaf = parsed.searchParams.get("filename");
      assert(names.includes(leaf));
      sourceHeads++;
      return new Response(null, { headers: {
        etag: `"${leaf}"`, "content-length": String(archiveBytes(`set/${leaf}`).length),
      } });
    }
    assertEquals(String(url), `http://${address}/api/history`);
    assertEquals(options.method ?? "GET", "GET");
    historyGets++;
    entered.resolve();
    await release.promise;
    return new Response(stringifyExactJson(history));
  };
  try {
    engine = await buildContext({ lifetime, start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
      KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=${address},alias=${address}`, KOZMOZOO_PLUGINS: `${dir}/plugins` } });
    const { comfy: binding, ingest, store } = engine.ctx;
    // Neither ZIP parsing nor a later Store assertion should need this mock.
    const embedded = archiveBytes("embedded.zip", old);
    await ingest.ingest("fake", "embedded.zip", "output", { bytes: embedded });
    assertEquals(await ingest.graph(store.hashFor("fake", "embedded.zip"), { bytes: embedded }), old);
    assertEquals(historyGets, 0);

    const hashFor = store.hashFor.bind(store);
    const pendingNames = new Set(names.map(name => `set/${name}`));
    store.hashFor = function observeLookup(collection, name) {
      if (pendingNames.delete(name) && pendingNames.size === 0) atLookup.resolve();
      return hashFor(collection, name);
    };
    const telemetry = binding("fake").history();
    work = [telemetry];
    await waitForEvent(entered.promise);
    const archives = names.map((leaf, index) => {
      const name = `set/${leaf}`;
      return ingest.ingest(index % 2 ? "alias" : "fake", name, "output", {
        bytes: archiveBytes(name), stamp: `"${leaf}"`,
      });
    });
    work.push(...archives);
    await waitForEvent(atLookup.promise);
    release.resolve();
    const hashes = await Promise.all(archives);
    assertEquals((await telemetry).length, Object.keys(history).length);
    for (const hash of hashes) assertEquals(store.contentGraph(hash), newest);
    assertEquals(historyGets, 1);
    assertEquals(sourceHeads, names.length);
  } finally {
    release.resolve();
    await Promise.allSettled(work);
    await engine?.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("R08: cancelling a history waiter preserves the shared read; disposal retires the result", async () => {
  const entered = Promise.withResolvers(), response = Promise.withResolvers();
  const caller = new AbortController();
  let calls = 0, requestSignal;
  const binding = comfy.comfyClient(address, { fetcher: function holdHistory(_url, { signal }) {
    calls++;
    requestSignal = signal;
    entered.resolve();
    return response.promise;
  } });
  const cancelled = binding.historyPromptForOutput?.("set/a.zip", { signal: caller.signal });
  const retired = binding.historyPromptForOutput?.("set/b.zip");
  try {
    assert(cancelled && retired, "address binding must offer archive history");
    await waitForEvent(entered.promise);
    caller.abort();
    assertEquals(await waitForEvent(cancelled), null);
    assertEquals(calls, 1);
    assertEquals(requestSignal.aborted, false);
    const disposing = binding.disposeInventory();
    assertEquals(requestSignal.aborted, true);
    response.resolve(Response.json({ latest: historyEntry(1, old, [output("b.zip")]) }));
    assertEquals(await retired, null);
    await disposing;
    assertEquals(await binding.historyPromptForOutput("set/b.zip"), null);
    assertEquals(calls, 1);
  } finally {
    response.resolve(Response.json({}));
    await binding.disposeInventory();
  }
});

Deno.test("R08: ZIP lookup cannot publish after its collection incarnation is replaced", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-r08-retired-" });
  const entered = Promise.withResolvers(), response = Promise.withResolvers();
  const lifetime = new EngineLifetime();
  let historySignal, engine, result;
  lifetime.fetch = function holdOldHistory(url, { signal } = {}) {
    if (new URL(url).pathname !== "/api/history") return Promise.resolve(new Response(null, { status: 404 }));
    historySignal = signal;
    entered.resolve();
    return response.promise;
  };
  try {
    engine = await buildContext({ lifetime, start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
      KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=${address}`, KOZMOZOO_PLUGINS: `${dir}/plugins` } });
    const { ingest, inventory, store } = engine.ctx;
    const token = inventory.capture("fake"), name = "set/a.zip";
    result = assertRejects(() => ingest.ingest("fake", name, "output", { bytes: archiveBytes(name), token }),
      Error, "Source incarnation changed");
    // Observe rejection now, including on the unpatched tree.
    result.catch(() => {});
    await waitForEvent(entered.promise);
    const hash = store.hashFor("fake", name);
    store.collectionRemove("fake");
    store.collectionAdd("fake", address);
    assert(!inventory.isCurrent(token));
    response.resolve(Response.json({ latest: historyEntry(1, old, [output("a.zip")]) }));
    await result;
    assertEquals(store.contentGraph(hash), null);
    assertEquals(historySignal.aborted, true);
  } finally {
    response.resolve(Response.json({}));
    await Promise.allSettled([result]);
    await engine?.close();
    await Deno.remove(dir, { recursive: true });
  }
});

function spiedResponse(status, cancellationError) {
  let calls = 0;
  return { status, ok: status >= 200 && status < 300, headers: new Headers(),
    body: { async cancel() { calls++; if (cancellationError) throw cancellationError; } },
    cancelled: () => calls };
}

const cases = {
  async list(fetcher) { await assertRejects(() => comfy.list(address, "input", { fetcher }), Error, "503"); },
  async stat(fetcher) { assertEquals(await comfy.stat(address, "a.zip", "output", { fetcher }), null); },
  async read(fetcher) { assertEquals(await comfy.read(address, "a.zip", "output", { fetcher }), { status: 503 }); },
  async hasAssetsPlus(fetcher) { assertEquals(await comfy.hasAssetsPlus(address, undefined, { fetcher }), false); },
  async remove(fetcher) { assertEquals((await comfy.remove(address, "a.zip", { fetcher })).detail, "host returned 503"); },
  async historyPromptForOutput(fetcher) { assertEquals(await comfy.historyPromptForOutput(address, "a.zip", { fetcher }), null); },
  async historyDelete(fetcher) { assertEquals(await comfy.historyDelete(address, "a.zip", { fetcher }), false); },
  async objectInfo(fetcher) { assertEquals((await comfy.objectInfo(address, undefined, { fetcher })).schemaError, "ComfyUI object_info returned HTTP 503"); },
  async telemetry(fetcher) {
    const binding = comfy.comfyClient(address, { fetcher });
    try { await assertRejects(() => binding.queue(), Error, "503"); }
    finally { await binding.disposeInventory(); }
  },
  async enqueue(fetcher) {
    const outcome = await comfy.enqueue(address, { prompt: old }, { fetcher });
    assertEquals(outcome.status, 503);
    assertEquals(outcome.failure.reason, "backend reason");
  },
};

for (const [name, run] of Object.entries(cases)) {
  Deno.test(`R08: ${name} disposes its unread non-ok body`, async () => {
    const failed = spiedResponse(503);
    // A transport adapter can return pre-read text without owning the stream.
    failed.text = async function errorDetail() { return "backend reason"; };
    await run(() => Promise.resolve(failed));
    assertEquals(failed.cancelled(), 1);
  });
}

Deno.test("R08: objectInfo waits for unread body disposal before reporting the HTTP error", async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let disposed = false;
  async function cancel() {
    started.resolve();
    await release.promise;
    disposed = true;
  }
  const response = { status: 503, ok: false, body: { cancel } };
  const observed = comfy.objectInfo(address, undefined, { fetcher: () => response }).then(function observe(result) {
    return { disposed, error: result.schemaError };
  });
  try {
    await waitForEvent(started.promise);
    // Advance the event loop once while the cancel operation remains held.
    await new Promise(resolve => setTimeout(resolve, 0));
  } finally { release.resolve(); }
  assertEquals(await observed, { disposed: true, error: "ComfyUI object_info returned HTTP 503" });
});

Deno.test("R08: status-only replies dispose bodies on success and disposal failure preserves the result", async () => {
  const head = spiedResponse(200);
  head.headers.set("ETag", '"stable"');
  assertEquals(await comfy.stat(address, "a.zip", "output", { fetcher: () => head }), { stamp: '"stable"', size: null });
  assertEquals(head.cancelled(), 1);
  for (const status of [200, 503]) {
    const discarded = spiedResponse(status, new Error("body already closed"));
    const history = Response.json({ job: { outputs: { node: { images: [output("a.zip", "")] } } } });
    function fetcher(_url, options) { return options.method === "POST" ? discarded : history; }
    assertEquals(await comfy.historyDelete(address, "a.zip", { fetcher }), status === 200);
    assertEquals(discarded.cancelled(), 1);
  }
});

Deno.test("R08: an unread photo service error preserves the HTTP status if body disposal rejects", async () => {
  const failed = spiedResponse(503, new Error("body already closed"));
  const client = makePexelsClient({ fetch: () => failed });
  await assertRejects(() => client.photos({ id: "fixture", name: "fixture", url: `http://${address}` },
    { query: "tree" }), Error, "503");
  assertEquals(failed.cancelled(), 1);
});

function loopback(handler, signal) {
  return Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {}, signal }, handler);
}

function origin(server) {
  return `http://127.0.0.1:${server.addr.port}`;
}

function openFds() {
  return [...Deno.readDirSync("/proc/self/fd")].length;
}

Deno.test("R08: 100 failed loopback telemetry polls keep file descriptors flat", async () => {
  const stop = new AbortController();
  let replies = 0;
  const upstream = loopback(function failedPoll() {
    replies++;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([0])); },
    }), { status: 503 });
  }, stop.signal);
  const binding = comfy.comfyClient(`127.0.0.1:${upstream.addr.port}`);
  try {
    await assertRejects(() => binding.queue({ signal: stop.signal }), Error, "503");
    const baseline = openFds();
    let peak = baseline;
    for (let poll = 0; poll < 100; poll++) {
      await assertRejects(() => binding.queue({ signal: stop.signal }), Error, "503");
      peak = Math.max(peak, openFds());
    }
    assertEquals(replies, 101);
    console.log(`R08 telemetry FDs: warm=${baseline}, peak=${peak}, final=${openFds()}`);
    // One warmed request plus allowance for closure on each loopback socket end.
    assert(peak <= baseline + 2, `failed telemetry accumulated FDs: ${baseline} -> ${peak}`);
  } finally {
    stop.abort();
    await upstream.finished;
    await binding.disposeInventory();
  }
});

function controlledFetch(paths) {
  const calls = [];
  const gates = new Map(paths.map(path => [path, { entered: Promise.withResolvers(), result: Promise.withResolvers() }]));
  async function fetcher(path, options) {
    const gate = gates.get(path);
    calls.push(path);
    gate.entered.resolve(options.signal);
    return await gate.result.promise;
  }
  return { calls, fetcher,
    entered(path) { return waitForEvent(gates.get(path).entered.promise); },
    release(path) { gates.get(path).result.resolve(new Response(null)); },
    releaseAll() { for (const path of paths) this.release(path); },
  };
}

Deno.test("R08: boundedFetch aborts queued callers and never releases active capacity before settlement", async () => {
  const rig = controlledFetch(["other-host/A", "B", "C", "D"]);
  const active = new AbortController(), queued = new AbortController();
  const boundedFetch = lifetimeModule.boundedFetch;
  assertEquals(typeof boundedFetch, "function");
  const fetcher = boundedFetch(rig.fetcher, { maxInFlight: 2 });
  const first = fetcher("other-host/A", { signal: active.signal }), second = fetcher("B");
  const skipped = fetcher("C", { signal: queued.signal }), last = fetcher("D");
  const observed = Promise.allSettled([first, second, skipped, last]);
  try {
    const activeSignal = await rig.entered("other-host/A");
    await rig.entered("B");
    assertEquals(rig.calls, ["other-host/A", "B"]);
    queued.abort();
    await waitForEvent(assertRejects(() => skipped, DOMException, "aborted"));
    active.abort();
    await waitForEvent(assertRejects(() => first, DOMException, "aborted"));
    assert(activeSignal.aborted);
    assertEquals(rig.calls, ["other-host/A", "B"]);
    rig.release("other-host/A");
    await rig.entered("D");
    rig.release("D");
    await last;
    assertEquals(rig.calls, ["other-host/A", "B", "D"]);
  } finally {
    rig.releaseAll();
    await observed;
  }
});

Deno.test("R08: lifetime.stop aborts active and queued fetches; drain observes unsettled base promises", async () => {
  const rig = controlledFetch(["active", "queued"]);
  const original = globalThis.fetch;
  globalThis.fetch = rig.fetcher;
  const lifetime = new EngineLifetime({ maxOutboundFetches: 1 });
  const active = lifetime.fetch("active"), queued = lifetime.fetch("queued");
  const observed = Promise.allSettled([active, queued]);
  try {
    const signal = await rig.entered("active");
    assertEquals(rig.calls, ["active"]);
    lifetime.stop();
    assert(signal.aborted);
    await waitForEvent(assertRejects(() => queued, DOMException, "Engine stopping"));
    await waitForEvent(assertRejects(() => active, DOMException, "Engine stopping"));
    let drained = false;
    const drain = lifetime.drain().then(function markDrained() { drained = true; });
    await Promise.resolve();
    assert(!drained);
    rig.release("active");
    await waitForEvent(drain);
    assertEquals(rig.calls, ["active"]);
    await assertRejects(() => lifetime.fetch("queued"), DOMException, "Engine stopping");
  } finally {
    rig.releaseAll();
    await observed;
    lifetime.stop();
    await lifetime.drain();
    globalThis.fetch = original;
  }
});

Deno.test("R08: an aborted caller's late response is discarded and a rejected fetch releases its slot", async () => {
  const aborted = new AbortController();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), discarded = Promise.withResolvers();
  function baseFetch(path) {
    if (path === "late") {
      entered.resolve();
      return release.promise;
    }
    if (path === "error") throw new Error("transport failure");
    return new Response(null, { status: 204 });
  }
  const fetcher = lifetimeModule.boundedFetch(baseFetch, { maxInFlight: 1 });
  const late = fetcher("late", { signal: aborted.signal });
  const error = fetcher("error");
  const last = fetcher("last");
  const results = Promise.allSettled([late, error, last]);
  try {
    await waitForEvent(entered.promise);
    aborted.abort();
    await waitForEvent(assertRejects(() => late, DOMException));
  } finally {
    release.resolve({ body: { async cancel() { discarded.resolve(); } } });
  }
  await waitForEvent(discarded.promise);
  const [, rejected, success] = await waitForEvent(results);
  assertEquals(rejected.reason.message, "transport failure");
  assertEquals(success.value.status, 204);
});

async function staticFixture(dir) {
  const root = new URL("../", import.meta.url);
  // The staged hook runs tests before the client build. Serve the checked-in
  // HTML from an isolated dist path so the test never writes into that tree.
  for (const [name, target] of [["client", "client"], ["client-solid-dist", "client-solid"]]) {
    await Deno.symlink(fileURLToPath(new URL(target, root)), `${dir}/${name}`, { type: "dir" });
  }
  await Deno.mkdir(`${dir}/src`);
  await Deno.copyFile(new URL("src/version.mjs", root), `${dir}/src/version.mjs`);
  const asyncRead = pathToFileURL(`${dir}/src/async-read.mjs`).href;
  const entry = pathToFileURL(`${dir}/src/static.mjs`).href;
  const source = await Deno.readTextFile(new URL("src/static.mjs", root));
  // Substitute only the async fs import. If the handler invokes it, the
  // tripwire records the invocation and denies the read instead of delaying.
  await Deno.writeTextFile(new URL(asyncRead), `export let reads = 0;
export async function readFile() { reads++; throw new Error("Async filesystem read"); }`);
  await Deno.writeTextFile(new URL(entry), source.replaceAll(/(['"])node:fs\/promises\1/g, JSON.stringify(asyncRead)));
  return { handler: (await import(entry)).serveStatic, asyncRead: await import(asyncRead) };
}

Deno.test("R08: real HTTP static routes read exact content without the async filesystem pool at the outbound limit", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kz-r08-static-" });
  const lifetime = new EngineLifetime({ maxOutboundFetches: 2 });
  const stop = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const outbound = [];
  let server, held = 0;
  try {
    const { handler, asyncRead } = await staticFixture(dir);
    server = loopback(async function serve(req) {
      const path = new URL(req.url).pathname;
      if (path !== "/hold") return handler(path);
      if (++held === 2) entered.resolve();
      try { await release.promise; return new Response(null, { status: 204 }); }
      finally { held--; }
    }, stop.signal);
    const base = origin(server);
    for (let index = 0; index < 2; index++) outbound.push(lifetime.fetch(`${base}/hold`));
    await waitForEvent(entered.promise);
    for (const [route, file, mime] of [
      ["/", "client-solid-dist/index.html", "text/html"],
      ["/css/app.css", "client/css/app.css", "text/css"],
      ["/shared/version.mjs", "src/version.mjs", "text/javascript"],
    ]) {
      const response = await fetch(base + route, { signal: AbortSignal.timeout(5000) });
      const received = new Uint8Array(await response.arrayBuffer());
      assertEquals(response.status, 200, route);
      assertEquals(response.headers.get("content-type"), `${mime}; charset=utf-8`);
      assertEquals(response.headers.get("cache-control"), "no-cache");
      assertEquals(received, await Deno.readFile(`${dir}/${file}`));
      assertEquals(held, 2);
    }
    assertEquals(asyncRead.reads, 0);
    assertEquals((await handler("/missing.css")).status, 404);
    assertEquals((await handler("/../static.mjs")).status, 403);
  } finally {
    release.resolve();
    await Promise.allSettled(outbound);
    lifetime.stop();
    await lifetime.drain();
    stop.abort();
    await server?.finished;
    await Deno.remove(dir, { recursive: true });
  }
});
