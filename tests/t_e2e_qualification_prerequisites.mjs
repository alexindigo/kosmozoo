import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const { scenarioModes, selectScenarios } = require("./e2e/registry.cjs");
const { compileProfile } = require("./e2e/qualification-profile.cjs");
const { discoverSourceBindings, materializeProfile } = require("./e2e/qualification-materialize.cjs");
const { scalingKeys, rectKeys, staticFiles, sha256, checkedPath, readMeasured, validateScaling, inspectTree,
  approvedNames, serviceBase, inspectScenarioInputs, inspectGuestAddress, imageIdentity, inspectImages,
  cleanReceipt, validateCapability, validateBuild, validateInputEvidence, inputJson, probePort, inspectDisk, inspectSetup, createPreflightAdapter } = require("./e2e/qualification-prerequisites.cjs");

function scenario(id) { return selectScenarios({ scenarios: [id] }).selected[0]; }
function clean() { return { remaining: [], unresolved: [], unjoined: [] }; }
function imageId(char) { return "sha256:" + char.repeat(64); }
function supplied(filename, extra = {}) { return { path: filename, provenance: "caller retained receipt", ...extra }; }
function write(filename, bytes = "source bytes") { fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, bytes); }
function clock() {
  const pending = new Map(); let serial = 0;
  return { pending, setTimeout(fn) { const id = ++serial; pending.set(id, fn); return id; }, clearTimeout(id) { pending.delete(id); },
    expire() { for (const fn of [...pending.values()]) fn(); } };
}
function fakeServer({ occupied = false, pending = false, closeError } = {}) {
  const server = new EventEmitter(), events = [];
  server.listening = false;
  server.listen = function(options) {
    server.options = options; events.push("listen");
    if (!pending) {
      if (occupied) server.emit("error", Object.assign(new Error("occupied"), { code: "EADDRINUSE" }));
      else { server.listening = true; server.emit("listening"); }
    }
  };
  server.close = function(callback) { events.push("close-request"); server.listening = false; server.join = () => { events.push("closed"); callback(closeError); }; };
  return { server, events, createServer() { return server; } };
}
function immediateServer() {
  const fake = fakeServer();
  const close = fake.server.close;
  fake.server.close = function(callback) { close(callback); fake.server.join(); };
  return fake.server;
}
function scaling() {
  const rect = Object.fromEntries(rectKeys.map(key => [key, 10]));
  return Object.fromEntries(["1440x900", "600x800"].map(size => [size, { columnGap: 8, text: ["1 image", "estimate"],
    anchors: Object.fromEntries(scalingKeys.map(key => [key, [".vz-cancel-run", ".vz-submitting"].includes(key) ? null : { ...rect }])) }]));
}
async function withFiles(run) {
  // Only the later authorized guest suite executes this; TMPDIR must be disk-backed.
  const root = await Deno.makeTempDir({ prefix: "qualification-prerequisites-" });
  try { await run(root); } finally { await Deno.remove(root, { recursive: true }); }
}

Deno.test("input inspection ignores unrelated inputs and reports missing provenance independently", async () => {
  const face = scenario("face-real-model");
  const result = await inspectScenarioInputs(face, { unrelated: supplied("/must-not-read"), "face-service": { url: "http://model" } }, {}, {
    fs: { lstatSync() { throw new Error("unexpected IO"); } }, fetch() { throw new Error("unexpected HTTP"); },
  });
  assertEquals(result.blocked.map(item => item.id), ["face-service", "face-fixtures"]);
  assert(result.blocked.every(item => item.reason.includes("provenance")));
  assertEquals(result.inputs, {}); assertEquals(result.inputTokens, {});
});

Deno.test("private video requires exact measured bytes/hash and never trusts supplied identity", async () => {
  await withFiles(async root => {
    const file = path.join(root, "video.mp4"); write(file, "unit-only fixture");
    const original = scenario("workbench.e2e:private-video");
    const bytes = fs.readFileSync(file), input = supplied(file, { bytes: 1107010, sha256: original.inputs[0].sha256 });
    const rejected = await inspectScenarioInputs(original, { "private-video": input });
    assertEquals(rejected.blocked[0].id, "private-video");
    // Unit-local declaration proves the successful byte contract without substituting qualification media.
    const unit = { ...original, inputs: [{ ...original.inputs[0], bytes: bytes.length, sha256: sha256(bytes) }] };
    const accepted = await inspectScenarioInputs(unit, { "private-video": input });
    assertEquals(accepted.blocked, []); assertEquals(accepted.inputs["private-video"].bytes, bytes.length);
    assertEquals(accepted.inputTokens, {}); assertEquals(accepted.inputs["private-video"].provenance, input.provenance);
    assertEquals(readMeasured(fs, file).observation.sha256, sha256(bytes));
    assertThrows(() => checkedPath(fs, file, "directory"), Error, "Expected directory");
    const link = path.join(root, "linked"); fs.symlinkSync(file, link);
    assertThrows(() => readMeasured(fs, link), Error, "Symlink");
  });
});

Deno.test("approved face input preserves reference and hashes only explicitly approved regular files", async () => {
  await withFiles(async root => {
    write(path.join(root, "real-b.png"), "face bytes"); write(path.join(root, "private-other.png"), "unapproved");
    const declared = scenario("face-real-model").inputs.find(input => input.id === "face-fixtures");
    const item = { ...scenario("face-real-model"), inputs: [declared] };
    const input = supplied(root, { approved: true, approvedFiles: ["real-b.png"], referenceCommit: declared.referenceCommit });
    const result = await inspectScenarioInputs(item, { "face-fixtures": input });
    assertEquals(result.blocked, []); assertEquals(result.inputs[declared.id].files.map(file => file.name), ["real-b.png"]);
    assertEquals(result.inputs[declared.id].referenceCommit, declared.referenceCommit);
    validateInputEvidence(declared, result.inputs[declared.id], fs);
    assertThrows(() => validateInputEvidence(declared, { ...result.inputs[declared.id], approved: false }, fs));
    assertThrows(() => validateInputEvidence(declared, { ...result.inputs[declared.id], files: [] }, fs));
    for (const invalid of [{ approved: false }, { referenceCommit: "wrong" }, { approvedFiles: ["real-b.png", "missing.png"] }, { approvedFiles: ["../outside"] }]) {
      assertEquals((await inspectScenarioInputs(item, { [declared.id]: { ...input, ...invalid } })).blocked.length, 1);
    }
    assertThrows(() => approvedNames(["real-b.png", "real-b.png"]));
    write(path.join(root, "real-b.png"), "replaced face bytes");
    assertThrows(() => validateInputEvidence(declared, result.inputs[declared.id], fs), Error, "changed after inspection");
  });
});

Deno.test("actual health uses observed readiness/model and keeps supplied version separate", async () => {
  const original = scenario("face-real-model"), item = { ...original, inputs: [original.inputs[0]] };
  const input = { url: "http://retained-model:8471/", model: "anime-face-detector", version: "0.1.0", provenance: "retained model artifact receipt" };
  const timers = clock(), calls = [];
  const result = await inspectScenarioInputs(item, { "face-service": input }, {}, { timers, fetch(url, options) {
    calls.push([url, options.method]); return Promise.resolve(Response.json({ model_ready: true, model: input.model }));
  } });
  assertEquals(result.blocked, []); assertEquals(calls, [["http://retained-model:8471/health", "GET"]]);
  assertEquals(result.inputTokens, { "input.face-service": "http://retained-model:8471" });
  assertEquals(result.inputs["face-service"].supplied.version, "0.1.0");
  assertEquals(result.inputs["face-service"].observed.version, undefined); assertEquals(timers.pending.size, 0);
  validateInputEvidence(item.inputs[0], result.inputs["face-service"], fs);
  assertThrows(() => validateInputEvidence(item.inputs[0], { ...result.inputs["face-service"], supplied: { model: input.model, version: "fake" } }, fs));
  for (const body of [{ model_ready: false, model: input.model }, { model_ready: true, model: "fake" }, { status: "ok" }]) {
    assertEquals((await inspectScenarioInputs(item, { "face-service": input }, {}, { timers, fetch: () => Promise.resolve(Response.json(body)) })).blocked.length, 1);
  }
  assertThrows(() => serviceBase("file:///model")); assertThrows(() => serviceBase("http://user:secret@model"));
  assertEquals((await inspectScenarioInputs(item, { "face-service": { ...input, version: "fake" } })).blocked.length, 1);
});

Deno.test("failed health disposes body; cancellation propagates and deadline is blocked", async () => {
  const original = scenario("face-real-model"), item = { ...original, inputs: [original.inputs[0]] };
  const input = { url: "http://model", model: "anime-face-detector", version: "0.1.0", provenance: "artifact" };
  let cancelled = false;
  const timers = clock(), response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 });
  assertEquals((await inspectScenarioInputs(item, { "face-service": input }, {}, { timers, fetch: () => Promise.resolve(response) })).blocked.length, 1);
  assert(cancelled); assertEquals(timers.pending.size, 0);
  const controller = new AbortController();
  function hanging(_url, { signal }) { return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); }
  const pending = inspectScenarioInputs(item, { "face-service": input }, { signal: controller.signal }, { timers, fetch: hanging });
  controller.abort(new Error("caller stop")); await assertRejects(() => pending, Error, "caller stop");
  const timeout = inspectScenarioInputs(item, { "face-service": input }, {}, { timers, fetch: hanging });
  timers.expire(); assertEquals((await timeout).blocked.length, 1); assertEquals(timers.pending.size, 0);
});

Deno.test("momentum and scaling validate actual consumer fields, nullable geometry and mounted tokens", async () => {
  await withFiles(async root => {
    const momentum = path.join(root, "momentum.json"); write(momentum, JSON.stringify({ atStop: { fraction: 0.5 } }));
    const item = scenario("input-picker-preload:momentum-comparison");
    assertEquals((await inspectScenarioInputs(item, { "momentum-baseline": supplied(momentum) })).inputTokens,
      { "input.momentum-baseline": "/work/inputs/momentum-baseline" });
    for (const value of [{ fraction: 0.5 }, { atStop: { fraction: "0.5" } }, { atStop: { fraction: 2 } }]) {
      write(momentum, JSON.stringify(value)); assertEquals((await inspectScenarioInputs(item, { "momentum-baseline": supplied(momentum) })).blocked.length, 1);
    }
    write(momentum, "{invalid"); assertEquals((await inspectScenarioInputs(item, { "momentum-baseline": supplied(momentum) })).blocked.length, 1);
    const error = assertThrows(() => inputJson(Buffer.from('{"secret":private-bytes')));
    assertEquals(error.message, "Malformed input JSON");
    const value = scaling(); validateScaling(value);
    for (const file of ["off.json", "notice-fixture-off.json", "submitting.json"]) write(path.join(root, file), JSON.stringify(value));
    const accepted = await inspectScenarioInputs(scenario("variations-input-scaling:comparison"), { "scaling-baseline": supplied(root) });
    assertEquals(accepted.blocked, []); assertEquals(accepted.inputs["scaling-baseline"].files.length, 3);
    assertEquals(accepted.inputTokens["input.scaling-baseline"], "/work/inputs/scaling-baseline");
    delete value["600x800"].anchors[".vz-cancel-run"];
    assertThrows(() => validateScaling(value), Error, "Missing comparison anchor");
    const invalid = scaling(); invalid["1440x900"].anchors[".vz-run"].left = Infinity;
    assertThrows(() => validateScaling(invalid), Error, "rectangle");
    const noGap = scaling(); delete noGap["600x800"].columnGap; assertThrows(() => validateScaling(noGap));
  });
});

function tree(root) {
  for (const directory of ["client-solid", "client/vendor"]) fs.mkdirSync(path.join(root, directory), { recursive: true });
  for (const file of ["deno.json", "deno.lock", "build.mjs", "src/main.mjs", ...staticFiles]) write(path.join(root, file));
}
Deno.test("baseline tree requires real source/static files and never invents an identity/build", async () => {
  await withFiles(async root => {
    tree(root);
    const result = await inspectScenarioInputs(scenario("input-picker-preload:baseline"), { "baseline-tree": supplied(root) });
    assertEquals(result.blocked, []); assertEquals(result.inputs["baseline-tree"].type, "tree");
    assertEquals(result.inputs["baseline-tree"].sourceIdentity, undefined); assertEquals(result.inputTokens, {});
    fs.unlinkSync(path.join(root, "deno.lock")); assertThrows(() => inspectTree(fs, root));
  });
});

Deno.test("insecure address must belong to a nonloopback guest IPv4 interface", async () => {
  const interfaces = { eth0: [{ address: "192.0.2.10", family: "IPv4", internal: false }], lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }] };
  const observed = inspectGuestAddress("192.0.2.10", interfaces, 18260);
  assertEquals(observed.interface, "eth0"); assertEquals(observed.insecureEngine, "http://192.0.2.10:18260");
  for (const address of ["127.0.0.1", "0.0.0.0", "192.0.2.11", "::1", "invalid"]) assertThrows(() => inspectGuestAddress(address, interfaces, 18260));
  const item = scenarioModes().find(item => item.profile === "insecure");
  assert(item, "registry insecure profile exists");
  const result = await inspectScenarioInputs(item, {}, { guestAddress: "192.0.2.10" }, { networkInterfaces: () => interfaces });
  assertEquals(result.blocked, []); assertEquals(result.evidence.guestAddress.address, "192.0.2.10");
  const portSettings = { enginePort: 23000 };
  const configured = await inspectScenarioInputs(item, {}, { guestAddress: "192.0.2.10", portSettings }, { networkInterfaces: () => interfaces });
  assertEquals(configured.inputTokens.insecureEngine, "http://192.0.2.10:23000");
  const plan = compileProfile(item, configured.inputTokens, portSettings);
  assertEquals(plan.services.find(spec => spec.role === "engine").env.KOZMOZOO_PORT, "23000");
  assertEquals(plan.browserLegs[0].spec.env.E2E_INSECURE_ENGINE, configured.inputTokens.insecureEngine);
  assertEquals(plan.tokens.engine, "http://127.0.0.1:23000");
});

Deno.test("image inspect uses explicit argv/environment and retains both identity and failure receipts", async () => {
  await withFiles(async root => {
    const calls = [], id = imageId("a"), repoDigest = "registry/image@" + imageId("b");
    async function command(spec) {
      calls.push(spec); write(spec.stdout, JSON.stringify([{ Id: id, RepoDigests: [repoDigest] }])); write(spec.stderr, "daemon unavailable");
      return { ...spec, code: spec.args[2] === "browser:tag" ? 1 : 0, closed: true, signal: null };
    }
    const result = await inspectImages({ deno: "deno:tag", browser: "browser:tag" }, { logDir: root, cwd: root, identity: "inspect-one", env: { PATH: "/bin" } }, { command });
    assertEquals(result.images.deno, { reference: "deno:tag", id, repoDigests: [repoDigest] });
    assertEquals(result.blocked.map(item => item.id), ["image:browser"]); assertEquals(result.commands.length, 2);
    assertEquals(calls.map(call => call.args), [["image", "inspect", "deno:tag"], ["image", "inspect", "browser:tag"]]);
    assertEquals(calls[0].env, { PATH: "/bin" }); assert(calls[0].stdout.startsWith(root + "/inspect-one-"));
    assertEquals(imageIdentity([{ Id: id, RepoDigests: null }], "tag").repoDigests, []);
    assertThrows(() => imageIdentity({ Id: id }, "tag")); assertThrows(() => imageIdentity([{ Id: "assumed" }], "tag"));
  });
});

Deno.test("image inspection preserves interrupted CLI evidence and does not inspect a second image", async () => {
  await withFiles(async root => {
    const controller = new AbortController(); let calls = 0;
    const error = await assertRejects(() => inspectImages({ deno: "deno:tag", browser: "browser:tag" },
      { logDir: root, cwd: root, identity: "interrupted", env: {}, signal: controller.signal }, { command(spec) {
        calls++; controller.abort(new Error("stop images"));
        throw Object.assign(new Error("interrupted CLI"), { result: { ...spec, closed: true, code: null, signal: "SIGTERM" } });
      } }), Error, "stop images");
    assertEquals(calls, 1); assertEquals(error.inspection.commands.length, 1);
    assertEquals(error.inspection.commands[0].signal, "SIGTERM");
  });
});

Deno.test("port probe joins close before free/occupied outcomes and retains errors", async () => {
  for (const occupied of [false, true]) {
    const fake = fakeServer({ occupied }), timers = clock();
    let settled = false;
    const result = probePort({ port: 18260, owner: "engine" }, {}, { ...fake, timers });
    result.then(() => { settled = true; }, () => { settled = true; });
    assertEquals(fake.events, ["listen", "close-request"]); assertEquals(settled, false);
    assertEquals(fake.server.options, { port: 18260, host: "0.0.0.0", exclusive: true });
    fake.server.join();
    if (occupied) { const error = await assertRejects(() => result, Error, "Port unavailable"); assertEquals(error.observation.errors[0].code, "EADDRINUSE"); }
    else assertEquals((await result).closed, true);
    assertEquals(timers.pending.size, 0); assertEquals(fake.server.listenerCount("error"), 0); assertEquals(fake.server.listening, false);
  }
});

Deno.test("port cancellation and deadline while listen is pending still join close", async () => {
  for (const external of [true, false]) {
    const fake = fakeServer({ pending: true, closeError: Object.assign(new Error("not started"), { code: "ERR_SERVER_NOT_RUNNING" }) }), timers = clock();
    const controller = new AbortController();
    const result = probePort({ port: 19455, owner: "browser" }, { signal: controller.signal }, { ...fake, timers });
    if (external) controller.abort(new Error("stop pending")); else timers.expire();
    assertEquals(fake.events, ["listen", "close-request"]);
    fake.server.join();
    const error = await assertRejects(() => result, Error, external ? "stop pending" : "deadline");
    assertEquals(error.observation.closed, true); assertEquals(error.observation.errors, []); assertEquals(timers.pending.size, 0);
  }
});

Deno.test("missing port close callback is a bounded unresolved observation, never a free port", async () => {
  const fake = fakeServer(), timers = clock();
  const result = probePort({ port: 19455, owner: "browser" }, {}, { ...fake, timers });
  timers.expire();
  const error = await assertRejects(() => result, Error, "close was not joined");
  assertEquals(error.observation.closed, false); assertEquals(fake.server.listening, false);
  fake.server.join(); assertEquals(fake.server.listenerCount("error"), 0); assertEquals(timers.pending.size, 0);
});

function capability(id) { return { status: "PASS", imageId: id, nodeMajor: 22, webSocket: true, chromium: { path: "/ms-playwright/chromium-123/chrome-linux/chrome", executable: true }, cleanup: clean() }; }
function build(root, assets, cache) {
  for (const name of ["index.html", "main.js"]) write(path.join(assets, name), name + " output");
  fs.mkdirSync(cache, { recursive: true });
  return { status: "PASS", sourceRoot: root, sourceIdentity: "c".repeat(64), assets, denoCache: cache,
    outputs: ["index.html", "main.js"].map(name => readMeasured(fs, path.join(assets, name)).observation),
    jobs: [{ role: "deps", code: 0 }, { role: "setup", code: 0 }, { role: "build", code: 0 }], cleanup: clean() };
}
Deno.test("capability and build receipts require exact identities, successful jobs, clean ownership and real outputs", async () => {
  const id = imageId("b"), record = capability(id);
  validateCapability(record, id, 22); assert(cleanReceipt(record));
  for (const changes of [{ imageId: imageId("a") }, { nodeMajor: 20 }, { webSocket: false }, { chromium: { path: "/chrome", executable: false } }, { cleanup: { ...clean(), unjoined: ["pid"] } }]) {
    assertThrows(() => validateCapability({ ...record, ...changes }, id, 22));
  }
  assertThrows(() => validateCapability(undefined, id, 22));
  await withFiles(root => {
    const receipt = build(root, path.join(root, "assets"), path.join(root, "cache"));
    validateBuild(receipt, receipt, fs);
    for (const changes of [{ sourceIdentity: "tag" }, { sourceRoot: root + "/wrong" }, { assets: root + "/wrong" }, { denoCache: root + "/wrong" },
      { jobs: [{ role: "deps", code: 0 }, { role: "setup", code: 0 }, { role: "build", code: 1 }] },
      { jobs: [{ role: "deps", code: 0 }, { role: "build", code: 0 }] },
      { cleanup: { ...clean(), remaining: ["container"] } },
      { outputs: receipt.outputs.slice(0, 1) }]) assertThrows(() => validateBuild({ ...receipt, ...changes }, receipt, fs));
    write(path.join(receipt.assets, "main.js"), "changed"); assertThrows(() => validateBuild(receipt, receipt, fs), Error, "byte identity");
  });
});

Deno.test("disk inspection rejects RAM-backed/insufficient space and preserves existing scenario roots", async () => {
  await withFiles(root => {
    const scenarioRoot = path.join(root, "scenario");
    const io = { ...fs, statfsSync: () => ({ type: 0xef53n, bavail: 4_000_000n, bsize: 1000n }) };
    assertEquals(inspectDisk(io, scenarioRoot, 4_000_000_000).freeBytes, "4000000000");
    assertThrows(() => inspectDisk(io, scenarioRoot, 4_000_000_001), Error, "disk space");
    assertThrows(() => inspectDisk({ ...io, statfsSync: () => ({ type: 0x01021994n }) }, scenarioRoot, 0), Error, "RAM-backed");
    write(path.join(scenarioRoot, "keep"), "preserved");
    assertThrows(() => inspectDisk(io, scenarioRoot, 0), Error, "preserved");
    assertEquals(fs.readFileSync(path.join(scenarioRoot, "keep"), "utf8"), "preserved");
  });
});

async function preflightFixture(root, baseline = false, artifact = null) {
  const sourceRoot = path.join(root, "source"); tree(sourceRoot);
  write(path.join(sourceRoot, "tests/fixtures/flux-basic.png"));
  const candidate = build(sourceRoot, path.join(root, "assets"), path.join(root, "cache"));
  const images = { deno: imageId("a"), browser: imageId("b") };
  const item = scenario(baseline ? "input-picker-preload:baseline" : "settings-mutation-failures");
  const options = { sourceRoot, scenarioRoot: path.join(root, "scenario"), identity: "unit-scenario", user: "1000:1000", images,
    assets: candidate.assets, denoCache: candidate.denoCache, bindings: discoverSourceBindings(sourceRoot), inputs: {} };
  const builds = { candidate };
  if (baseline) {
    const baselineRoot = path.join(root, "baseline"); tree(baselineRoot);
    const input = await inspectScenarioInputs(item, { "baseline-tree": supplied(baselineRoot) });
    assertEquals(input.blocked, []); options.inputs = input.inputs;
    builds.baseline = build(baselineRoot, path.join(root, "baseline-assets"), path.join(root, "baseline-cache"));
    options.baseline = { ...builds.baseline, bindings: discoverSourceBindings(baselineRoot, "/engine") };
  }
  if (artifact) { options.engineArtifact = artifact; images.engine = artifact.id; }
  const plan = materializeProfile(compileProfile(item), options);
  const imageInspection = { images: Object.fromEntries(Object.entries(images).map(([kind, id]) => [kind, { reference: kind + ":tag", id, repoDigests: [] }])),
    blocked: [], commands: Object.keys(images).map(kind => ({ imageKind: kind, args: ["image", "inspect", kind + ":tag"], code: 0, closed: true })) };
  const ports = { fs: { ...fs, statfsSync: () => ({ type: 0xef53n, bavail: 9_000_000n, bsize: 1000n }) }, createServer: immediateServer, timers: clock() };
  if (artifact) imageInspection.images.engine = artifact;
  return { plan, options: { imageInspection, capability: capability(images.browser), builds, engineRevision: artifact?.revision }, ports };
}

Deno.test('artifact image inspection requires its configured revision and retains command failures', async () => {
  await withFiles(async root => {
    for (const mode of ['valid', 'missing', 'mismatch', 'failed']) {
      const calls = [], id = imageId('c');
      async function command(spec) {
        calls.push(spec.args[2]);
        write(spec.stdout, JSON.stringify([{ Id: id, RepoDigests: ['registry/image@' + imageId('d')],
          Config: { Env: mode === 'missing' ? [] : ['KOZMOZOO_REVISION=' + (mode === 'mismatch' ? 'other' : 'rev')] } }]));
        return { ...spec, code: mode === 'failed' && spec.args[2] === 'engine:tag' ? 1 : 0, closed: true };
      }
      const result = await inspectImages({ deno: 'deno:tag', browser: 'browser:tag', engine: 'engine:tag' },
        { cwd: root, logDir: root, identity: mode, env: {}, engineRevision: 'rev' }, { command });
      assertEquals(calls, ['deno:tag', 'browser:tag', 'engine:tag']); assertEquals(result.commands.length, 3);
      if (mode === 'valid') assertEquals(result.images.engine, { reference: 'engine:tag', id, revision: 'rev', repoDigests: ['registry/image@' + imageId('d')] });
      else { assertEquals(result.blocked.map(item => item.id), ['image:engine']); assertEquals(result.images.engine, undefined); }
    }
  });
});

Deno.test('artifact preflight independently rejects identity, installed-config and mount drift', async () => {
  await withFiles(async root => {
    const artifact = { reference: 'engine:tag', id: imageId('c'), repoDigests: [], revision: 'rev' };
    const fixture = await preflightFixture(root, false, artifact);
    assertEquals(await createPreflightAdapter(fixture.options, fixture.ports).preflight(fixture.plan), []);
    const engine = fixture.plan.services.find(spec => spec.role === 'engine');
    for (const mutate of [
      spec => { spec.image = 'engine:tag'; }, spec => { spec.cwd = '/work'; },
      spec => { spec.artifact.revision = 'other'; }, spec => { spec.env.DENO_DIR = '/work/.deno'; },
      spec => { spec.env.DENO_SQLITE_PATH = '/other'; }, spec => { spec.env.KOZMOZOO_PLUGINS = '/work/plugins'; },
      spec => { spec.mounts.pop(); }, spec => { spec.mounts.push({ source: '/source', target: '/app', type: 'directory', readOnly: true }); },
    ]) {
      const saved = structuredClone(engine); mutate(engine);
      const reasons = await createPreflightAdapter(fixture.options, fixture.ports).preflight(fixture.plan);
      assert(reasons.some(reason => reason.id === 'image:engine'), JSON.stringify(reasons));
      Object.assign(engine, saved);
    }
    fixture.options.engineRevision = 'wrong';
    assert((await createPreflightAdapter(fixture.options, fixture.ports).preflight(fixture.plan)).some(reason => reason.id === 'image:engine'));
  });
});
Deno.test("preflight composes observed receipts, mounts, disk and every port without acquiring runtime state", async () => {
  await withFiles(async root => {
    const fixture = await preflightFixture(root, true), adapter = createPreflightAdapter(fixture.options, fixture.ports);
    assertEquals(await adapter.preflight(fixture.plan), []);
    assertEquals(adapter.diagnostics().ports.map(item => item.port), fixture.plan.portClaims.map(item => item.port));
    assert(adapter.diagnostics().ports.every(item => item.closed));
    assertEquals(Object.keys(adapter.diagnostics().builds), ["candidate", "baseline"]);
    assertEquals(fs.existsSync(fixture.plan.filesystem.layout.root), false);
    assertEquals(fixture.ports.timers.pending.size, 0);
  });
});
Deno.test("preflight independently blocks missing/mismatched receipts, writable escapes and readonly file types", async () => {
  await withFiles(async root => {
    const fixture = await preflightFixture(root);
    fixture.options.capability = undefined; fixture.options.builds.candidate = undefined;
    fixture.options.imageInspection.commands[0].code = 1;
    fixture.plan.filesystem.mounts.push({ source: root + "/outside", target: "/escape", readOnly: false, type: "directory" },
      { source: fixture.plan.filesystem.layout.sourceRoot, target: "/wrong-type", readOnly: true, type: "file" });
    const adapter = createPreflightAdapter(fixture.options, fixture.ports), reasons = await adapter.preflight(fixture.plan);
    for (const id of ["image:deno", "browser-capability", "build:candidate", "mount:/escape", "mount:/wrong-type"]) assert(reasons.some(item => item.id === id), id);
    assertEquals(adapter.diagnostics().ports.length, fixture.plan.portClaims.length);
    assertEquals(fs.existsSync(fixture.plan.filesystem.layout.root), false);
  });
});

Deno.test("setup preflight checks copy inputs and generated destinations without writing or approving inputs", async () => {
  await withFiles(async root => {
    const fixture = await preflightFixture(root), metadata = fixture.plan.filesystem;
    for (const step of [
      { kind: "copy-file", source: "/work/tests/fixtures/flux-basic.png", destination: "/work/runtime/copied.png" },
      { kind: "browser-fixtures", fixturesDir: "/work/tests/fixtures", outputDir: "/work/runtime/fixtures", runtimeDir: "/work/runtime" },
      { kind: "mkdir", path: "/work/evidence/captures" },
      { kind: "approved-face-copy", destination: "/work/runtime/faces" },
      { kind: "private-video", fixtureName: "e2e-media-real.mp4" },
    ]) inspectSetup(step, metadata, fs);
    assertThrows(() => inspectSetup({ kind: "mkdir", path: "/work/src/overwrite" }, metadata, fs));
    assertThrows(() => inspectSetup({ kind: "unknown" }, metadata, fs));
    write(path.join(metadata.layout.sourceRoot, "tests/fixtures/e2e-media-real.mp4"));
    assertThrows(() => inspectSetup({ kind: "private-video", fixtureName: "e2e-media-real.mp4" }, metadata, fs), Error, "collision");
    assertEquals(fs.existsSync(metadata.layout.root), false);
  });
});
