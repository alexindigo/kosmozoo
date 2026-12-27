import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { failure, checkSignal, requireExit, requireReleased, resolveTokens, scenarioEnvironment, restartFiles, validateOwnedPlan,
  OwnedStack, runOwnedScenario, qualificationResult } = createRequire(import.meta.url)("./e2e/qualification-stack.cjs");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function untilAborted(signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function harness(overrides = {}) {
  const calls = [], resources = new Map();
  let serial = 0, epoch = 1;
  const ports = {
    async preflight(plan) { calls.push(["preflight", plan.id]); return []; },
    async prepare(plan) { calls.push(["prepare", plan.id]); },
    async create(spec) {
      const id = `owned-${++serial}`;
      resources.set(id, spec);
      calls.push(["create", id, spec.role]);
      return id;
    },
    async start(id) { calls.push(["start", id]); },
    async ready(id) { calls.push(["ready", id]); },
    async afterReady(plan) { calls.push(["afterReady", plan.id]); },
    async wait(id) { calls.push(["wait", id]); return { code: 0, signal: null }; },
    async epoch(id) { calls.push(["epoch", id, String(epoch)]); return String(epoch); },
    async restart(id) { calls.push(["restart", id]); epoch++; },
    async readRestart() { return null; },
    async acknowledgeRestart(files, request) { calls.push(["ack", files.acknowledgment, request]); },
    async waitTick({ signal }) { await untilAborted(signal); },
    async collect(id) { calls.push(["collect", id]); return { log: `${id}.log`, code: 0 }; },
    async remove(id) { calls.push(["remove", id]); resources.delete(id); },
    ...overrides,
  };
  return { calls, resources, ports };
}

function ordinaryPlan(overrides = {}) {
  return { id: "ordinary", mode: "default", services: [{ role: "fake" }, { role: "engine" }],
    legs: [{ spec: { role: "browser" } }], ...overrides };
}

Deno.test("qualification environment resolves the declared tokens without inheriting mode flags", () => {
  assertEquals(resolveTokens("@engine/api/@input.name", { engine: "http://127.0.0.1:18260", "input.name": "file" }), "http://127.0.0.1:18260/api/file");
  assertEquals(resolveTokens("literal", {}), "literal");
  assertThrows(() => resolveTokens("@missing/path", {}), Error, "Unresolved qualification token");
  assertThrows(() => resolveTokens("@engine", { engine: "" }), Error, "Unresolved");
  assertThrows(() => resolveTokens(4, {}), Error, "must be strings");
  const env = scenarioEnvironment({ env: { E2E_ENGINE: "@engine", E2E_PHASE: "old" } }, { engine: "url" }, { env: { E2E_PHASE: "recall" } });
  assertEquals(env, { E2E_ENGINE: "url", E2E_PHASE: "recall" });
  assertEquals(Object.keys(scenarioEnvironment({ env: {} }, {})), []);
  assertEquals(restartFiles("request-done"), { request: "request", acknowledgment: "done" });
  assertEquals(restartFiles("cap-request-handled"), { request: "cap-request", acknowledgment: "cap-request.handled" });
  assertThrows(() => restartFiles("other"), Error, "Unknown restart protocol");
});

Deno.test("exit and cancellation helpers reject signals, missing results and nonzero exits", () => {
  assertEquals(failure("read", new Error("bad")), { stage: "read", message: "bad" });
  assertEquals(failure("read", "bad"), { stage: "read", message: "bad" });
  checkSignal(undefined);
  const controller = new AbortController();
  checkSignal(controller.signal);
  controller.abort(new Error("stopped"));
  assertThrows(() => checkSignal(controller.signal), Error, "stopped");
  assertEquals(requireExit({ code: 0 }, "job"), { code: 0 });
  for (const result of [undefined, {}, { code: 1 }, { code: 0, signal: "SIGTERM" }]) {
    assertThrows(() => requireExit(result, "job"), Error, "did not exit successfully");
  }
  requireReleased({ collected: true, removed: true });
  assertThrows(() => requireReleased({ role: "job", id: "id", collected: true, removed: false }), Error, "Incomplete cleanup");
  assertThrows(() => requireReleased({ role: "job", id: "id", collected: false, removed: true }), Error, "Incomplete cleanup");
});

Deno.test("lifecycle plans cannot claim qualification without a browser leg or with an unknown action", async () => {
  validateOwnedPlan(ordinaryPlan());
  for (const plan of [ordinaryPlan({ legs: [] }), ordinaryPlan({ mode: "" }), ordinaryPlan({ legs: [{ action: "restart-engine" }] }),
    ordinaryPlan({ legs: [{ action: "invented", spec: { role: "browser" } }] }), ordinaryPlan({ services: [{}] }),
    ordinaryPlan({ legs: [{ spec: { role: "browser" }, restartProtocol: "invented" }] })]) {
    assertThrows(() => validateOwnedPlan(plan));
    const h = harness();
    assertEquals((await runOwnedScenario(plan, h.ports)).status, "FAIL");
    assertEquals(h.calls, []);
  }
});

Deno.test("owned scenario collects each acquired ID before reverse-order removal", async () => {
  const h = harness();
  const result = await runOwnedScenario(ordinaryPlan(), h.ports);
  assertEquals(result.status, "PASS");
  assertEquals(result.remaining, []);
  assertEquals(h.resources.size, 0);
  assertEquals(h.calls, [
    ["preflight", "ordinary"], ["prepare", "ordinary"],
    ["create", "owned-1", "fake"], ["start", "owned-1"], ["ready", "owned-1"],
    ["create", "owned-2", "engine"], ["start", "owned-2"], ["ready", "owned-2"], ["afterReady", "ordinary"],
    ["create", "owned-3", "browser"], ["start", "owned-3"], ["wait", "owned-3"],
    ["collect", "owned-3"], ["remove", "owned-3"], ["collect", "owned-2"], ["remove", "owned-2"],
    ["collect", "owned-1"], ["remove", "owned-1"],
  ]);
  assertEquals(result.events.filter(event => event.action === "exit").map(event => event.result.code), [0]);
});

Deno.test("missing prerequisites block acquisition; exclusive directory failure is not a pass", async () => {
  const h = harness({ async preflight() { return ["browser image missing", "port occupied"]; } });
  const result = await runOwnedScenario(ordinaryPlan(), h.ports);
  assertEquals(result.status, "BLOCKED");
  assertEquals(result.blocked, ["browser image missing", "port occupied"]);
  assertEquals(h.calls, []);
  const existing = harness({ async prepare() { throw new Error("EEXIST: preserve evidence"); } });
  const failed = await runOwnedScenario(ordinaryPlan(), existing.ports);
  assertEquals(failed.status, "FAIL");
  assert(failed.failures[0].message.includes("preserve evidence"));
  assertEquals(existing.calls, [["preflight", "ordinary"]]);
});

Deno.test("partial launch/start/readiness failures remove only successfully acquired resources", async () => {
  for (const failedPort of ["create", "start", "ready"]) {
    const h = harness(), original = h.ports[failedPort];
    h.ports[failedPort] = async (...args) => {
      const isEngine = failedPort === "create" ? args[0].role === "engine" : args[0] === "owned-2";
      if (isEngine) throw new Error(`${failedPort} failed`);
      return await original(...args);
    };
    const result = await runOwnedScenario(ordinaryPlan(), h.ports);
    assertEquals(result.status, "FAIL");
    assert(result.failures.some(item => item.message.includes(`${failedPort} failed`)));
    assertEquals(h.resources.size, 0);
    const removed = h.calls.filter(call => call[0] === "remove").map(call => call[1]);
    assertEquals(removed, failedPort === "create" ? ["owned-1"] : ["owned-2", "owned-1"]);
    assert(!h.calls.some(call => call[2] === "browser"));
  }
});

Deno.test("cancellation racing create still records and removes the acquired ID", async () => {
  const controller = new AbortController(), h = harness(), create = h.ports.create;
  h.ports.create = async spec => {
    const id = await create(spec);
    controller.abort(new Error("interrupted during acquisition"));
    return id;
  };
  const result = await runOwnedScenario(ordinaryPlan(), h.ports, { signal: controller.signal });
  assertEquals(result.status, "FAIL");
  assertEquals(h.resources.size, 0);
  assertEquals(h.calls.filter(call => ["start", "remove"].includes(call[0])), [["remove", "owned-1"]]);
});

Deno.test("browser failure, interruption and deadline all collect descendants before services", async () => {
  for (const mode of ["exit", "interrupt", "timeout"]) {
    const controller = new AbortController(), h = harness();
    h.ports.wait = async () => {
      if (mode === "exit") return { code: 7, signal: null };
      controller.abort(new Error(mode));
      throw controller.signal.reason;
    };
    const result = await runOwnedScenario(ordinaryPlan(), h.ports, { signal: controller.signal });
    assertEquals(result.status, "FAIL");
    assertEquals(h.resources.size, 0);
    assertEquals(h.calls.filter(call => call[0] === "remove").map(call => call[1]), ["owned-3", "owned-2", "owned-1"]);
    assert(result.failures[0].message.includes(mode === "exit" ? "7" : mode));
  }
});

Deno.test("evidence or cleanup failure remains a failure and does not stop independent teardown", async () => {
  const h = harness(), collect = h.ports.collect, remove = h.ports.remove;
  h.ports.collect = async id => {
    if (id === "owned-2") throw new Error("log unavailable");
    return await collect(id);
  };
  h.ports.remove = async id => {
    if (id === "owned-2") throw new Error("remove refused");
    await remove(id);
  };
  const result = await runOwnedScenario(ordinaryPlan(), h.ports);
  assertEquals(result.status, "FAIL");
  assertEquals(result.remaining, ["owned-2"]);
  assert(result.failures.some(item => item.message === "log unavailable"));
  assert(result.failures.some(item => item.message === "remove refused"));
  assertEquals([...h.resources.keys()], ["owned-2"]);
  assert(h.calls.some(call => call[0] === "remove" && call[1] === "owned-1"));
});

Deno.test("browser cleanup failure is reported once without blind retry at stack close", async () => {
  const h = harness(), remove = h.ports.remove;
  let browserRemovals = 0;
  h.ports.remove = async id => {
    if (id === "owned-3") { browserRemovals++; throw new Error("browser removal failed"); }
    await remove(id);
  };
  const result = await runOwnedScenario(ordinaryPlan({ legs: [{ spec: { role: "browser" } }, { action: "restart-engine" }, { spec: { role: "recall" } }] }), h.ports);
  assertEquals(result.status, "FAIL");
  assertEquals(browserRemovals, 1);
  assertEquals(result.remaining, ["owned-3"]);
  assertEquals(result.failures.filter(item => item.message === "browser removal failed").length, 1);
  assertEquals([...h.resources.keys()], ["owned-3"]);
  assert(!h.calls.some(call => call[0] === "restart" || call[2] === "recall"));
});

Deno.test("history record/restart/recall retains engine and fakes with browsers closed between legs", async () => {
  const h = harness();
  const result = await runOwnedScenario(ordinaryPlan({ preparations: [{ role: "fixtures" }], legs: [
    { spec: { role: "record" } }, { action: "restart-engine" }, { spec: { role: "recall" } },
  ] }), h.ports);
  assertEquals(result.status, "PASS");
  const restart = h.calls.findIndex(call => call[0] === "restart");
  assertEquals(h.calls[restart], ["restart", "owned-3"]);
  assert(h.calls.findIndex(call => call[0] === "remove" && call[1] === "owned-4") < restart);
  assert(h.calls.findIndex(call => call[0] === "create" && call[2] === "recall") > restart);
  assert(h.calls.findIndex(call => call[0] === "remove" && call[1] === "owned-2") > restart);
  assertEquals(result.events.filter(event => event.action === "restarted"), [{ action: "restarted", id: "owned-3", before: "1", after: "2" }]);
});

Deno.test("same or missing runtime epoch rejects recall and never acknowledges restart", async () => {
  for (const epoch of [undefined, "same"]) {
    const h = harness({ async epoch() { return epoch; } });
    const result = await runOwnedScenario(ordinaryPlan({ legs: [{ action: "restart-engine" }, { spec: { role: "recall" } }] }), h.ports);
    assertEquals(result.status, "FAIL");
    assert(!h.calls.some(call => call[0] === "ack" || call[2] === "recall"));
    assertEquals(h.resources.size, 0);
  }
});

Deno.test("restart requests serialize on the one acquired engine ID", async () => {
  const h = harness(), owner = new OwnedStack(h.ports), first = deferred(), entered = deferred();
  await owner.acquire({ role: "engine" });
  const restart = h.ports.restart;
  let count = 0;
  h.ports.restart = async id => {
    count++;
    if (count === 1) { entered.resolve(); await first.promise; }
    await restart(id);
  };
  const a = owner.restart(), b = owner.restart();
  await entered.promise;
  assertEquals(count, 1);
  first.resolve();
  await Promise.all([a, b]);
  assertEquals(h.calls.filter(call => call[0] === "restart"), [["restart", "owned-1"], ["restart", "owned-1"]]);
  await owner.close();
  await owner.close();
  assertEquals(h.calls.filter(call => call[0] === "remove"), [["remove", "owned-1"]]);
  await assertRejects(() => owner.acquire({ role: "late" }), Error, "closed");
});

Deno.test("both handshake protocols acknowledge only a changed epoch and join watcher before cleanup", async () => {
  for (const protocol of ["request-done", "cap-request-handled"]) {
    const h = harness(), acknowledged = deferred();
    let requestRead = false, watching = false;
    h.ports.readRestart = async () => {
      watching = true;
      if (requestRead) return null;
      requestRead = true;
      return "request-token";
    };
    h.ports.acknowledgeRestart = async (files, request) => {
      h.calls.push(["ack", files.acknowledgment, request]);
      acknowledged.resolve();
    };
    h.ports.wait = async () => { await acknowledged.promise; return { code: 0 }; };
    h.ports.waitTick = async ({ signal }) => {
      try { await untilAborted(signal); } finally { watching = false; }
    };
    const remove = h.ports.remove;
    h.ports.remove = async id => { assertEquals(watching, false); await remove(id); };
    const result = await runOwnedScenario(ordinaryPlan({ legs: [{ spec: { role: "browser" }, restartProtocol: protocol }] }), h.ports);
    assertEquals(result.status, "PASS");
    assertEquals(h.calls.filter(call => call[0] === "restart"), [["restart", "owned-2"]]);
    assertEquals(h.calls.filter(call => call[0] === "ack"), [["ack", restartFiles(protocol).acknowledgment, "request-token"]]);
    const restarted = result.events.findIndex(event => event.action === "restarted");
    assert(restarted < result.events.findIndex(event => event.action === "restart-acknowledged"));
  }
});

Deno.test("watcher errors cancel browser and failed restart is never acknowledged", async () => {
  const h = harness();
  h.ports.readRestart = async () => "request-token";
  h.ports.restart = async () => { throw new Error("engine restart failed"); };
  h.ports.wait = async (_, { signal }) => await untilAborted(signal);
  const result = await runOwnedScenario(ordinaryPlan({ legs: [{ spec: { role: "browser" }, restartProtocol: "request-done" }] }), h.ports);
  assertEquals(result.status, "FAIL");
  assertEquals(result.failures[0].message, "engine restart failed");
  assert(!h.calls.some(call => call[0] === "ack"));
  assertEquals(h.resources.size, 0);
});

Deno.test("interruption during an engine restart joins the watcher before removing its engine", async () => {
  const h = harness(), entered = deferred(), controller = new AbortController();
  let restartActive = false;
  h.ports.readRestart = async () => "request-token";
  h.ports.restart = async (_, { signal }) => {
    restartActive = true;
    entered.resolve();
    try { await untilAborted(signal); } finally { restartActive = false; }
  };
  h.ports.wait = async (_, { signal }) => await untilAborted(signal);
  const remove = h.ports.remove;
  h.ports.remove = async id => { assertEquals(restartActive, false); await remove(id); };
  const running = runOwnedScenario(ordinaryPlan({ legs: [{ spec: { role: "browser" }, restartProtocol: "request-done" }] }), h.ports, { signal: controller.signal });
  await entered.promise;
  controller.abort(new Error("interrupted restart"));
  const result = await running;
  assertEquals(result.status, "FAIL");
  assertEquals(result.failures[0].message, "interrupted restart");
  assert(!h.calls.some(call => call[0] === "ack"));
  assertEquals(h.resources.size, 0);
});

Deno.test("failed preparation owns cleanup and prevents service startup", async () => {
  const h = harness({ async wait() { return { code: 2 }; } });
  const result = await runOwnedScenario(ordinaryPlan({ preparations: [{ role: "fixtures" }] }), h.ports);
  assertEquals(result.status, "FAIL");
  assertEquals(h.calls.filter(call => call[0] === "create").map(call => call[2]), ["fixtures"]);
  assertEquals(h.resources.size, 0);
});

Deno.test("receipts distinguish focused success, blocked/failing cases and absent results", async () => {
  const selection = { group: "automated", partial: false, selected: [{ id: "a" }, { id: "b" }], unselected: ["external"] };
  const pass = [{ id: "a", status: "PASS" }, { id: "b", status: "PASS" }];
  assertEquals(qualificationResult(selection, pass).status, "PASS");
  assertEquals(qualificationResult({ ...selection, partial: true }, pass).status, "PARTIAL");
  assertEquals(qualificationResult(selection, [pass[0], { id: "b", status: "PARTIAL" }]).status, "PARTIAL");
  for (const receipts of [pass.slice(1), [...pass].reverse(), [...pass, pass[0]], [pass[0], { id: "b", status: "BLOCKED" }], [pass[0], { id: "b", status: "FAIL" }]]) {
    assertEquals(qualificationResult(selection, receipts).exitCode, 1);
  }
  assertEquals(qualificationResult(selection, pass).unselected, ["external"]);
  const h = harness();
  const receipt = await runOwnedScenario(ordinaryPlan({ partial: true }), h.ports);
  assertEquals(receipt.status, "PARTIAL");
});
