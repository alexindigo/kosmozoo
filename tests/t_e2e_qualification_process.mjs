import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { Buffer } from "node:buffer";
const require = createRequire(import.meta.url);
const { labelKey, positive, deadline, progressDeadline, waitTick, runCommand, requireCommand, createArguments, exists,
  missingContainer, containerIdentity, waitResult, httpObservation, readyInstance, requestIdentity,
  sameRequest, restartPorts, createProcessAdapter } = require("./e2e/qualification-process.cjs");
const { OwnedStack, runOwnedScenario, restartFiles } = require("./e2e/qualification-stack.cjs");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fakeTimers() {
  const pending = new Map();
  let serial = 0;
  return { pending,
    setTimeout(fn, ms) { const id = ++serial; pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    fire(ms) {
      const pair = [...pending].find(([, timer]) => timer.ms === ms);
      assert(pair, `Missing timer ${ms}`);
      pending.delete(pair[0]); pair[1].fn();
    },
  };
}

function memoryFS() {
  const files = new Map(), handles = new Map();
  let serial = 10;
  function error(code) { return Object.assign(new Error(code), { code }); }
  function node(file) {
    const value = typeof file === "number" ? handles.get(file) : files.get(file);
    if (!value) throw error("ENOENT");
    return value;
  }
  function write(file, data) {
    files.set(file, { bytes: Buffer.from(data), dev: 1n, ino: BigInt(++serial), size: BigInt(Buffer.byteLength(data)),
      mtimeNs: BigInt(serial), ctimeNs: BigInt(serial), isFile() { return true; } });
  }
  const io = {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2 }, files, handles, write,
    openSync(file, flags) {
      if (flags === "wx") { if (files.has(file)) throw error("EEXIST"); write(file, ""); }
      const value = node(file), fd = ++serial;
      handles.set(fd, value); return fd;
    },
    closeSync(fd) { handles.delete(fd); },
    lstatSync(file) { return { ...node(file) }; },
    fstatSync(fd) { return { ...node(fd) }; },
    readFileSync(file, encoding) { const bytes = node(file).bytes; return encoding ? bytes.toString(encoding) : bytes; },
    writeFileSync(file, data, options) {
      if (options?.flag === "wx" && files.has(file)) throw error("EEXIST");
      write(file, data);
    },
    linkSync(source, destination) {
      if (files.has(destination)) throw error("EEXIST");
      const value = node(source); value.ctimeNs = BigInt(++serial); files.set(destination, value);
    },
    unlinkSync(file) { node(file); files.delete(file); },
  };
  return io;
}

function materialized(overrides = {}) {
  return { role: "engine", kind: "service", name: "owned-engine-unique", ownership: "acquisition-unique",
    cidfile: "/run/engine.cid", logDir: "/run/logs", image: "image@sha256:fixture", user: "1000:1000", cwd: "/work",
    entrypoint: "node", args: ["/work/service.cjs", "literal; argument"],
    env: { HOME: "/work/runtime/home", TMPDIR: "/work/runtime/tmp" },
    mounts: [{ source: "/source tree", target: "/work", readOnly: true }],
    caps: { memory: "4g", memorySwap: "4g", pids: 256, cpus: 2 },
    ready: [{ url: "http://fixture/health", status: 200 }], epochUrl: "http://fixture/api/runtime", ...overrides };
}

function dockerHarness(overrides = {}) {
  const io = memoryFS(), timers = fakeTimers(), calls = [], states = new Map(), waiters = new Map();
  const id = "a".repeat(64), control = { exit: 0, ...overrides };
  function finishWait() {
    const state = states.get(id);
    if (state) Object.assign(state.State, { Running: false, Status: "exited", ExitCode: control.exit });
    waiters.get(id)?.();
  }
  async function command(spec, { signal } = {}) {
    calls.push(spec.args);
    io.write(spec.stdout, ""); io.write(spec.stderr, "");
    const result = { command: spec.command, args: spec.args, stdout: spec.stdout, stderr: spec.stderr,
      code: 0, signal: null, closed: true };
    const [verb] = spec.args, reference = spec.args.at(-1);
    if (signal?.aborted) throw Object.assign(signal.reason, { result: { ...result, error: "aborted" } });
    if (control.fail === verb || (Array.isArray(control.fail) && control.fail.includes(verb))) {
      result.code = 1; io.write(spec.stderr, "injected failure"); return result;
    }
    if (verb === "inspect") {
      if (control.inspectFailure) { result.code = 1; io.write(spec.stderr, "Cannot connect to Docker daemon"); }
      else {
        const state = [...states.values()].find(value => value.Id === reference || value.Name === "/" + reference);
        if (state) io.write(spec.stdout, JSON.stringify([state]));
        else { result.code = 1; io.write(spec.stderr, `Error response from daemon: No such container: ${reference}\n`); }
      }
    } else if (verb === "create") {
      const field = name => spec.args[spec.args.indexOf(name) + 1];
      const ownership = field("--label").slice(labelKey.length + 1);
      states.set(id, { Id: id, Name: "/" + field("--name"), Config: { Labels: { [labelKey]: ownership } },
        State: { Running: false, Status: "created", ExitCode: 0 } });
      if (!control.noCid) io.write(field("--cidfile"), control.wrongCid ?? id);
      io.write(spec.stdout, control.noStdout ? "" : id + "\n");
      if (control.wrongLabel) states.get(id).Config.Labels[labelKey] = "foreign";
      control.onCreate?.();
      if (control.createNoContainer) states.delete(id);
      if (control.createFailure) {
        result.code = 1;
        if (control.createUnjoined) result.closed = false;
        throw Object.assign(new Error("create interrupted"), { result });
      }
    } else if (verb === "start" || verb === "restart") {
      Object.assign(states.get(id).State, { Running: true, Status: "running" });
    } else if (verb === "stop") finishWait();
    else if (verb === "wait") {
      if (states.get(id).State.Running) {
        await new Promise((resolve, reject) => {
          function finish() { signal?.removeEventListener("abort", abort); waiters.delete(id); resolve(); }
          function abort() { waiters.delete(id); reject(Object.assign(signal.reason, { result: { ...result, error: "aborted" } })); }
          signal?.addEventListener("abort", abort, { once: true });
          waiters.set(id, finish); control.waitEntered?.resolve();
        });
      }
      io.write(spec.stdout, String(control.exit) + "\n");
    } else if (verb === "logs") io.write(spec.stdout, "container output\n");
    else if (verb === "rm") { states.delete(id); if (control.failAbsence) control.inspectFailure = true; }
    else throw new Error("Unexpected command " + verb);
    return result;
  }
  const fetchPort = control.fetch ?? (async () => ({ status: 200, bodyUsed: false, body: { async cancel() {} } }));
  const adapter = createProcessAdapter({ cwd: "/run", env: { PATH: "/bin", TMPDIR: "/run/tmp" }, restartDirectory: "/run/restart" },
    { fs: io, timers, command, fetch: fetchPort });
  return { adapter, io, timers, calls, states, id, control, finishWait, waiters };
}

Deno.test("process jobs reap finished children while services retain their own lifecycle", () => {
  for (const kind of ["job", "service"]) {
    const args = createArguments({ ...materialized(), kind });
    assertEquals(args.includes("--init"), kind === "job");
    assertEquals(args[args.indexOf("--pids-limit") + 1], "256");
  }
});

Deno.test("process argv preserves literal arguments, caps, explicit env and bind mounts", () => {
  const args = createArguments(materialized());
  assertEquals(args.slice(0, 9), ["create", "--pull", "never", "--name", "owned-engine-unique", "--cidfile", "/run/engine.cid", "--label", `${labelKey}=acquisition-unique`]);
  for (const [flag, value] of [["--memory", "4g"], ["--memory-swap", "4g"], ["--pids-limit", "256"], ["--cpus", "2"]]) assertEquals(args[args.indexOf(flag) + 1], value);
  assert(args.includes("type=bind,src=/source tree,dst=/work,readonly"));
  assertEquals(args.at(-1), "literal; argument"); assert(!args.includes("--rm"));
  for (const change of [{ env: {} }, { kind: "unknown" }, { name: "--bad" }, { args: "sh -c anything" },
    { caps: { memory: "4g", memorySwap: "4g", pids: 0, cpus: 2 } }, { mounts: [{ source: "/a,b", target: "/work" }] }]) {
    assertThrows(() => createArguments(materialized(change)));
  }
  assertThrows(() => positive(0, "budget"));
});

Deno.test("command owner joins close, records exact argv and sends TERM then KILL only to its child", async () => {
  for (const cancel of [false, true]) {
    const io = memoryFS(), timers = fakeTimers(), child = new EventEmitter(), controller = new AbortController(), killed = [];
    child.pid = 321; child.kill = signal => { killed.push(signal); return true; };
    let spawnOptions, completed = false;
    const task = runCommand({ command: "docker", args: ["wait", "immutable-id"], cwd: "/run", env: { PATH: "/bin" }, stdout: "/run/out", stderr: "/run/err" },
      { signal: controller.signal }, { fs: io, timers, spawn(_command, _args, options) { spawnOptions = options; return child; } });
    const observed = task.then(value => { completed = true; return value; }, error => { completed = true; return error; });
    child.emit("exit", 0, null);
    await Promise.resolve(); assertEquals(completed, false);
    if (cancel) {
      controller.abort(new Error("cancelled")); assertEquals(killed, ["SIGTERM"]);
      timers.fire(3000); assertEquals(killed, ["SIGTERM", "SIGKILL"]);
      await Promise.resolve(); assertEquals(completed, false);
    }
    child.emit("close", cancel ? null : 0, cancel ? "SIGKILL" : null);
    const value = await observed, result = cancel ? value.result : value;
    assertEquals(result.closed, true); assertEquals(result.args, ["wait", "immutable-id"]);
    assertEquals(result.signal, cancel ? "SIGKILL" : null);
    assertEquals(spawnOptions.shell, false); assertEquals(spawnOptions.detached, false);
    assertEquals(spawnOptions.env, { PATH: "/bin" }); assertEquals(typeof spawnOptions.stdio[1], "number");
    assertEquals(io.handles.size, 0); assertEquals(timers.pending.size, 0);
    assertEquals(child.listenerCount("error"), 0); assertEquals(child.listenerCount("close"), 0);
  }
});

Deno.test("spawn error still waits for close; unjoined CLI reports unresolved PID rather than success", async () => {
  for (const unjoined of [false, true]) {
    const io = memoryFS(), timers = fakeTimers(), child = new EventEmitter();
    child.pid = 123; child.kill = () => true;
    const task = runCommand({ command: "docker", args: [], stdout: "/out", stderr: "/err", env: {} }, {},
      { fs: io, timers, spawn() { return child; } });
    const observed = task.catch(error => error);
    if (unjoined) { timers.fire(30000); timers.fire(3000); timers.fire(3000); }
    else { child.emit("error", new Error("ENOENT")); child.emit("close", -2, null); }
    const value = await observed;
    if (unjoined) {
      assertEquals(value.result.closed, false); assertEquals(value.result.pid, 123);
      child.emit("close", null, "SIGKILL");
    } else assertThrows(() => requireCommand(value), Error, "ENOENT");
    assertEquals(timers.pending.size, 0); assertEquals(io.handles.size, 0);
  }
});

Deno.test("deadlines and tick cancellation clear owned timers without elapsed-time assertions", async () => {
  const timers = fakeTimers(), controller = new AbortController(), scope = deadline(controller.signal, 42, timers);
  timers.fire(42); assert(scope.signal.aborted); scope.close();
  const task = waitTick({ signal: controller.signal }, timers);
  const rejected = assertRejects(() => task, Error, "stop"); controller.abort(new Error("stop")); await rejected;
  assertEquals(timers.pending.size, 0);
  const next = waitTick({ ms: 19 }, timers); timers.fire(19); await next;
  assertEquals(timers.pending.size, 0);
});

Deno.test("job progress extends idle waiting, a stall aborts, and the outer guard remains", () => {
  for (const ending of ["stall", "outer", "cancel"]) {
    const timers = fakeTimers(), controller = new AbortController();
    let bytes = 0;
    const scope = progressDeadline(controller.signal,
      { idleMs: 600000, outerMs: 2700000, readProgress: () => bytes, tickMs: 1000 }, timers);
    const originalIdle = [...timers.pending].find(([, timer]) => timer.ms === 600000)[0];
    for (let i = 0; i < 20; i++) {
      bytes++; timers.fire(1000);
      assert(!scope.signal.aborted);
      assertEquals([...timers.pending.values()].filter(timer => timer.ms === 600000).length, 1);
    }
    assert(!timers.pending.has(originalIdle));
    timers.fire(1000); // No output does not reset idle.
    if (ending === "stall") {
      timers.fire(600000);
      assert(scope.signal.reason.message.includes("no new output"));
    } else if (ending === "outer") {
      timers.fire(2700000);
      assert(scope.signal.reason.message.includes("deadline exceeded"));
    } else controller.abort(new Error("cancel"));
    assert(scope.signal.aborted);
    scope.close(); assertEquals(timers.pending.size, 0);
  }
});

Deno.test("existing cidfiles and containers are preserved; daemon errors never authorize creation", async () => {
  const withFile = dockerHarness(); withFile.io.write("/run/engine.cid", "older");
  await assertRejects(() => withFile.adapter.create(materialized()), Error, "Existing cidfile");
  assertEquals(withFile.calls, []); assertEquals(withFile.io.readFileSync("/run/engine.cid", "utf8"), "older");
  const withName = dockerHarness();
  withName.states.set(withName.id, { Id: withName.id, Name: "/owned-engine-unique" });
  await assertRejects(() => withName.adapter.create(materialized()), Error, "Existing container");
  assertEquals(withName.calls.map(args => args[0]), ["inspect"]);
  const unavailable = dockerHarness({ inspectFailure: true });
  await assertRejects(() => unavailable.adapter.create(materialized()), Error, "Docker command failed");
  assertEquals(unavailable.calls.map(args => args[0]), ["inspect"]);
});

Deno.test("ambiguous create reconciles exact ownership, records ID before cancellation, and never launches after failure", async () => {
  const h = dockerHarness({ createFailure: true, noCid: true, noStdout: true });
  const owner = new OwnedStack(h.adapter);
  await assertRejects(() => owner.acquire(materialized()), Error, "create interrupted");
  assertEquals(owner.resources.map(resource => resource.id), [h.id]);
  assert(!h.calls.some(args => args[0] === "start"));
  await owner.close(); assertEquals(h.states.size, 0);
  assertEquals(h.adapter.diagnostics().acquisitions[0].error, "create interrupted");
  await assertRejects(() => h.adapter.create(materialized()), Error, "cannot be reused");
  const controller = new AbortController(), cancelled = dockerHarness({ onCreate() { controller.abort(new Error("interrupted")); } });
  const cancelledOwner = new OwnedStack(cancelled.adapter);
  await assertRejects(() => cancelledOwner.acquire(materialized(), controller.signal), Error, "interrupted");
  assertEquals(cancelledOwner.resources.length, 1);
  await cancelledOwner.close(); assertEquals(cancelled.states.size, 0);
  assert(!cancelled.calls.some(args => args[0] === "start"));
});

Deno.test("conflicting or wrong-label acquisition stays unresolved in the receipt, without destructive commands", async () => {
  for (const failure of [{ wrongLabel: true }, { wrongCid: "b".repeat(64) }]) {
    const h = dockerHarness(failure);
    const ports = { ...h.adapter, async preflight() { return []; }, async prepare() {}, async afterReady() {} };
    const receipt = await runOwnedScenario({ id: "case", mode: "default", legs: [{ spec: materialized() }] }, ports);
    assertEquals(receipt.status, "FAIL"); assertEquals(receipt.remaining, []);
    assertEquals(receipt.unresolvedAcquisitions.length, 1);
    assertEquals(receipt.process.acquisitions[0].status, "unresolved");
    assert(h.states.has(h.id)); assert(!h.calls.some(args => ["start", "stop", "rm"].includes(args[0])));
  }
});

Deno.test("unjoined create forbids reconciliation; missing ambiguous acquisition preserves both failures", async () => {
  for (const unjoined of [true, false]) {
    const h = dockerHarness({ createFailure: true, createUnjoined: unjoined, createNoContainer: !unjoined, noCid: true, noStdout: true });
    const error = await assertRejects(() => h.adapter.create(materialized()), Error, "create interrupted");
    assertEquals(error.acquisition.status, "unresolved");
    assertEquals(h.adapter.diagnostics().acquisitions[0].error, "create interrupted");
    assertEquals(h.calls.map(args => args[0]), unjoined ? ["inspect", "create"] : ["inspect", "create", "inspect"]);
    if (!unjoined) assert(error.acquisition.reconciliation.includes("Docker command failed"));
  }
});

Deno.test("admission and label checks protect every exact-ID operation", async () => {
  const h = dockerHarness(), spec = materialized();
  const id = await h.adapter.create(spec);
  const state = h.states.get(id);
  assertEquals(containerIdentity(state, spec, id), state);
  state.Config.Labels[labelKey] = "foreign";
  for (const action of [() => h.adapter.start(id), () => h.adapter.restart(id), () => h.adapter.wait(id),
    () => h.adapter.collect(id), () => h.adapter.remove(id)]) await assertRejects(action, Error);
  await assertRejects(() => h.adapter.remove("not-owned"), Error, "Unadmitted");
  assert(!h.calls.some(args => ["start", "restart", "wait", "stop", "logs", "rm"].includes(args[0])));
});

Deno.test("docker wait CLI exit and printed container exit are preserved separately", async () => {
  const cli = { code: 0, signal: null, closed: true };
  assertEquals(waitResult(cli, "7\n"), { code: 7, signal: null, cli });
  assertThrows(() => waitResult({ ...cli, code: 1 }, "0\n"), Error, "Docker command failed");
  assertThrows(() => waitResult(cli, "0\n7\n"), Error, "Invalid docker wait");
  const h = dockerHarness({ exit: 7 }), id = await h.adapter.create(materialized({ kind: "job" }));
  h.finishWait(); const result = await h.adapter.wait(id);
  assertEquals(result.code, 7); assertEquals(result.cli.code, 0);
  await h.adapter.collect(id); await h.adapter.remove(id); assertEquals(h.states.size, 0);
});

Deno.test("HTTP observations dispose unsuccessful bodies and require a ready nonempty instance", async () => {
  const timers = fakeTimers(); let cancelled = 0;
  const observation = await httpObservation({ url: "http://fixture" }, {}, { timers,
    async fetch() { return { status: 503, bodyUsed: false, body: { async cancel() { cancelled++; } } }; } });
  assertEquals(observation.ready, false); assertEquals(cancelled, 1); assertEquals(timers.pending.size, 0);
  const ready = await httpObservation({ url: "http://fixture/api/runtime", json: true }, {}, { timers,
    async fetch() { return { status: 200, bodyUsed: true, async json() { return { status: "ready", instance: "uuid-2" }; } }; } });
  assertEquals(readyInstance(ready), "uuid-2");
  for (const body of [{ status: "starting", instance: "id" }, { status: "ready", epoch: "invented" }, { status: "ready", instance: " " }]) {
    assertThrows(() => readyInstance({ ready: true, body }), Error, "instance missing");
  }
});

Deno.test("readiness owns and joins its wait CLI on success, service exit and cancellation", async () => {
  for (const mode of ["ready", "exit", "cancel"]) {
    const entered = deferred(), waitEntered = deferred(), controller = new AbortController();
    const h = dockerHarness({ waitEntered,
      async fetch(_url, { signal }) {
        entered.resolve();
        if (mode === "ready") return { status: 200, bodyUsed: false, body: { async cancel() {} } };
        return await new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const spec = materialized(), id = await h.adapter.create(spec); await h.adapter.start(id);
    const task = h.adapter.ready(id, spec, { signal: controller.signal });
    const observed = task.then(() => null, error => error);
    await entered.promise; await waitEntered.promise;
    if (mode === "exit") h.finishWait();
    if (mode === "cancel") controller.abort(new Error("cancel probe"));
    const error = await observed;
    if (mode === "ready") assertEquals(error, null);
    else assert(error.message.includes(mode === "exit" ? "Service exited" : "cancel probe"));
    assertEquals(h.waiters.size, 0); assertEquals(h.timers.pending.size, 0);
  }
});

Deno.test("runtime epoch port reads instance and lifecycle requires a changed ready instance", async () => {
  let instance = "uuid-before";
  const h = dockerHarness({ async fetch() { return { status: 200, bodyUsed: true, async json() { return { status: "ready", instance }; } }; } });
  const owner = new OwnedStack(h.adapter), spec = materialized({ ready: [] });
  await owner.acquire(spec);
  assertEquals(await h.adapter.epoch(h.id, spec), "uuid-before");
  await assertRejects(() => owner.restart(), Error, "did not change");
  instance = "uuid-after";
  assertEquals(await h.adapter.epoch(h.id, spec), "uuid-after");
  await owner.close();
});

Deno.test("restart handshakes bind regular-file identity and bytes, preserve old acknowledgments and handle both protocols", async () => {
  for (const protocol of ["request-done", "cap-request-handled"]) {
    const io = memoryFS(), ports = restartPorts("/restart", { fs: io }), files = restartFiles(protocol);
    assertEquals(await ports.readRestart(files), null);
    const request = "/restart/" + files.request, ack = "/restart/" + files.acknowledgment;
    io.write(request, "restart\n");
    const token = await ports.readRestart(files);
    assert(sameRequest(token, requestIdentity(io, request)));
    io.write(request, "replacement\n");
    await assertRejects(() => ports.acknowledgeRestart(files, token), Error, "replaced");
    assertEquals(exists(io, ack), false);
    const replacement = await ports.readRestart(files);
    io.write(ack, "previous evidence");
    await assertRejects(() => ports.acknowledgeRestart(files, replacement), Error, "EEXIST");
    assertEquals(io.readFileSync(ack, "utf8"), "previous evidence");
    io.unlinkSync(ack);
    await ports.acknowledgeRestart(files, replacement);
    assertEquals(await ports.readRestart(files), null);
    assertEquals(exists(io, request), protocol === "request-done");
    if (protocol === "cap-request-handled") assertEquals(io.readFileSync(ack, "utf8"), "replacement\n");
    assertEquals(io.handles.size, 0);
  }
  const io = memoryFS(); io.write("/request", "bytes"); io.files.get("/request").isFile = () => false;
  assertThrows(() => requestIdentity(io, "/request"), Error, "regular file"); assertEquals(io.handles.size, 0);
});

Deno.test("collection saves logs and final inspect before removal, and evidence failure still permits owner cleanup", async () => {
  for (const fail of [undefined, "logs", "stop"]) {
    const h = dockerHarness(), owner = new OwnedStack(h.adapter);
    await owner.acquire(materialized()); h.control.fail = fail === "stop" ? ["stop", "wait"] : fail;
    await owner.close();
    const verbs = h.calls.map(args => args[0]);
    assert(verbs.indexOf("logs") < verbs.indexOf("rm"));
    assertEquals(verbs.slice(verbs.indexOf("rm") - 1), ["inspect", "rm", "inspect"]);
    assertEquals(h.states.size, 0);
    assertEquals(owner.failures.length > 0, !!fail);
    for (const args of h.calls.filter(args => ["stop", "wait", "logs", "rm"].includes(args[0]))) assertEquals(args.at(-1), h.id);
  }
});

Deno.test("unexpected service exit zero fails collection, and failed absence verification is not successful removal", async () => {
  const h = dockerHarness(), owner = new OwnedStack(h.adapter);
  await owner.acquire(materialized()); h.finishWait(); await owner.close();
  assert(owner.failures.some(failure => failure.message.includes("Unexpected service exit: 0")));
  assertEquals(h.states.size, 0);
  const unavailable = dockerHarness({ failAbsence: true }), id = await unavailable.adapter.create(materialized());
  await assertRejects(() => unavailable.adapter.remove(id), Error, "Docker command failed");
  assertEquals(unavailable.adapter.diagnostics().remaining, [id]);
  const result = { code: 1, signal: null, closed: true };
  assert(missingContainer(result, id, `Error response from daemon: No such container: ${id}`));
  assert(!missingContainer(result, id, "Cannot connect to Docker daemon"));
  assert(!missingContainer({ ...result, closed: false }, id, `Error response from daemon: No such container: ${id}`));
});
