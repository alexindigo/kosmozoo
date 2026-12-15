import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const runner = require("./e2e/qualify.cjs");
const registry = require("./e2e/registry.cjs");

function scenario(id, inputs = []) {
  return { id, mode: "default", assertions: ["observed behavior"], inputs, profile: "ordinary" };
}

function selection(cases, partial = false) {
  return { selected: cases, unselected: ["unselected:mode"], partial, group: "automated" };
}

function cleanProcess() { return { acquisitions: [], commands: [], remaining: [] }; }
function cleanPreparation(extra = {}) {
  return { status: "PASS", cleanup: { remaining: [], unresolved: [], unjoined: [] }, process: cleanProcess(), failures: [], ...extra };
}

function harness(hooks = {}) {
  const events = [], files = new Map();
  const options = { sourceRoot: "/source", runRoot: "/owned/run", runId: "unit-run", cwd: "/source", env: { PATH: "/usr/bin" },
    user: "1000:1000", nodeMajor: 22, images: { deno: "deno-ref", browser: "browser-ref" } };
  let active;
  const operations = {
    allocateRun(input) { events.push("allocate"); return input.runRoot; },
    readInputs() { events.push("inputs"); return hooks.inputs ?? {}; },
    writeJson(filename, value) {
      hooks.write?.(filename, value);
      if (files.has(filename)) throw new Error("duplicate receipt");
      files.set(filename, structuredClone(value));
    },
    async inspectScenarioInputs(item) {
      events.push("input:" + item.id);
      return hooks.inspect?.(item) ?? { blocked: [], inputs: item.inputs.length ? { "baseline-tree": { path: hooks.baselineRoot ?? "/baseline", type: "tree", provenance: "explicit" } } : {}, inputTokens: {}, evidence: { approved: "measured" } };
    },
    async discoverSource(input) {
      events.push("source:" + input.sourceRoot + ":" + input.identity);
      const descriptor = { status: "PASS", sourceRoot: input.sourceRoot, files: ["main.mjs"],
        sourceIdentity: "a".repeat(64), sourceManifest: [{ path: "main.mjs", bytes: 1, sha256: "b".repeat(64) }], commands: [], failures: [] };
      return hooks.discover?.(input, descriptor) ?? descriptor;
    },
    async inspectImages() { events.push("images"); return { images: { deno: { id: "deno-id" }, browser: { id: "browser-id" } }, commands: [], blocked: [] }; },
    async buildTree(descriptor) {
      events.push("build:" + descriptor.sourceRoot);
      return hooks.build?.(descriptor) ?? cleanPreparation({ assets: descriptor.sourceRoot + "/assets", denoCache: descriptor.sourceRoot + "/cache" });
    },
    async probeBrowserImage() { events.push("capability"); return cleanPreparation(); },
    sourceCoverage(root) { events.push("coverage:" + root); },
    compileProfile(item) { events.push("compile:" + item.id); return item; },
    discoverSourceBindings(root, target) { events.push("bindings:" + root + ":" + target); return []; },
    materializeProfile(fragment, input) {
      active = fragment.id;
      events.push("materialize:" + active);
      hooks.materialize?.(fragment, input);
      return { ...fragment, filesystem: { layout: { restartDirectory: input.scenarioRoot + "/restart", directories: { evidence: input.scenarioRoot + "/evidence" } } } };
    },
    createProcessAdapter(input) {
      assert(input.restartDirectory.endsWith("/restart"));
      return { diagnostics() { return hooks.process?.(active) ?? cleanProcess(); }, create() { events.push("process-create"); } };
    },
    createSetupAdapter() { return { prepare() {}, afterReady() {} }; },
    createPreflightAdapter(input) {
      assert(input.builds.candidate); assert(input.capability); assert(input.imageInspection);
      return { preflight() { return []; }, diagnostics() { return { ports: hooks.ports?.(active) ?? [], marker: "prerequisite-owner" }; } };
    },
    async runOwnedScenario(plan, adapters, input) {
      events.push("run:" + plan.id);
      assertEquals(adapters.diagnostics(), hooks.process?.(active) ?? cleanProcess());
      const receipt = { id: plan.id, mode: plan.mode, status: "PASS", failures: [], remaining: [], process: adapters.diagnostics() };
      return await hooks.run?.(plan, receipt, input) ?? receipt;
    },
  };
  const ports = { operations, fs: { writeFileSync(filename, text) { hooks.write?.(filename, text); files.set(filename, text); } },
    now() { return new Date("2026-12-13T00:00:00Z"); } };
  return { events, files, options, operations, ports };
}

Deno.test("CLI delegates selectors and rejects missing, duplicate and unknown scalars", () => {
  const id = registry.scenarioModes()[0].id;
  const parsed = runner.parseArguments(["--scenario", id, "--scenario", id, "--group", "all", "--list", "--check-inventory", "--run-id", "unit"]);
  assertEquals(parsed.scenarios, [id, id]);
  assertEquals(parsed.runId, "unit"); assert(parsed.list && parsed.checkInventory);
  for (const args of [["--run-root"], ["--inputs", "--list"], ["--run-id", "a", "--run-id", "b"], ["--group", "all", "--group", "automated"], ["--wat"], ["__proto__", "anything"], ["--run-id", "bad:identity"]]) assertThrows(() => runner.parseArguments(args));
});

Deno.test('artifact CLI inputs are paired and retain default tooling image meanings', () => {
  for (const args of [['--engine-image', 'candidate'], ['--engine-revision', 'revision']]) assertThrows(() => runner.parseArguments(args), Error, 'together');
  const parsed = runner.parseArguments(['--engine-image', 'candidate', '--engine-revision', 'revision']);
  const context = { env: {}, getuid: () => 1000, getgid: () => 1000, versions: { node: '22.0.0' } };
  const options = runner.runOptions(parsed, context), defaults = runner.runOptions({}, context);
  assertEquals(options.images, { ...defaults.images, engine: 'candidate' });
  assertEquals(options.engineRevision, 'revision'); assertEquals(defaults.images.engine, undefined);
});

Deno.test('artifact inspection identity reaches materializer and all scenario/summary receipts', async () => {
  const artifact = { id: 'sha256:' + 'c'.repeat(64), reference: 'candidate:tag', revision: 'rev', repoDigests: [] };
  const h = harness({ materialize(_item, input) { assertEquals(input.engineArtifact, artifact); assertEquals(input.images.engine, artifact.id); } });
  h.options.images.engine = artifact.reference; h.options.engineRevision = artifact.revision;
  h.operations.inspectImages = async (references, options) => {
    assertEquals(references.engine, artifact.reference); assertEquals(options.engineRevision, artifact.revision);
    return { images: { deno: { id: 'deno-id' }, browser: { id: 'browser-id' }, engine: artifact }, blocked: [], commands: [] };
  };
  const result = await runner.runQualification(h.options, selection([scenario('ordinary'), scenario('no-engine-cleanup')]), h.ports);
  assertEquals(result.status, 'PASS'); assertEquals(result.images.engine, artifact);
  for (const receipt of result.receipts) assertEquals(receipt.images.engine, artifact);
  assert(h.events.includes('build:/source')); assert(h.events.includes('run:no-engine-cleanup'));
});

Deno.test('artifact mode blocks historical source before baseline inspection but keeps ordinary modes', async () => {
  const h = harness(); h.options.images.engine = 'candidate'; h.options.engineRevision = 'revision';
  const result = await runner.runQualification(h.options, selection([scenario('baseline', [{ id: 'baseline-tree' }]), scenario('ordinary')]), h.ports);
  assertEquals(result.receipts[0].status, 'BLOCKED');
  assert(result.receipts[0].blocked[0].reason.includes('historical baseline-tree'));
  assertEquals(result.receipts[1].status, 'PASS'); assert(!h.events.includes('input:baseline'));
  assert(!h.events.some(event => event.startsWith('source:/baseline')));
});

Deno.test("CLI environment is explicitly allowlisted and run defaults are unique", () => {
  const context = { env: { PATH: "/bin", HOME: "/home/tester", TZ: "UTC", SECRET: "private", E2E_FAKE: "ambient" }, getuid: () => 12, getgid: () => 34, versions: { node: "22.0.0" } };
  assertEquals(runner.cliEnvironment(context.env), { PATH: "/bin", HOME: "/home/tester", TZ: "UTC" });
  const one = runner.runOptions({}, context), two = runner.runOptions({}, context);
  assertEquals(one.user, "12:34"); assertEquals(one.nodeMajor, 22);
  assert(one.runId !== two.runId);
  assertEquals(one.runRoot, path.join(one.sourceRoot, "runtime/browser-qualification", one.runId));
});

Deno.test("listing and inventory validate selection without external or runtime IO", async () => {
  const context = new EventEmitter(), outputs = [], calls = [];
  const ports = { process: context, readInventory() { calls.push("inventory"); return {}; }, validateRegistry() { return []; },
    output(text) { outputs.push(JSON.parse(text)); }, error(message) { throw new Error(message); }, runQualification() { throw new Error("must not run"); } };
  await runner.qualificationMain(["--list", "--check-inventory", "--inputs", "/private/input.json"], ports);
  assertEquals(context.exitCode, 0); assertEquals(calls, ["inventory"]);
  assert(outputs[0].selected.length > 0); assert(outputs[0].unselected.length > 0);
  assert(Array.isArray(outputs[0].unselected[0].inputs));
  assertEquals(context.listenerCount("SIGINT"), 0);
  const errors = [];
  await runner.qualificationMain(["--scenario", "unknown"], { ...ports, error: value => errors.push(value) });
  assertEquals(context.exitCode, 1); assertEquals(errors.length, 1);
  await runner.qualificationMain(["--check-inventory"], { ...ports, validateRegistry: () => ["unregistered"], error: value => errors.push(value) });
  assertEquals(context.exitCode, 1); assertEquals(errors.length, 2);
});

Deno.test("missing inputs have receipts before compilation and unused external inputs are not inspected", async () => {
  const h = harness({ inputs: { unrelated: { private: "never serialize" } }, inspect(item) {
    return { blocked: item.id === "blocked" ? [{ id: "required", reason: "absent" }] : [], inputs: {}, inputTokens: {}, evidence: {} };
  } });
  const summary = await runner.runQualification(h.options, selection([scenario("blocked"), scenario("ready")]), h.ports);
  assertEquals(summary.receipts.map(item => item.status), ["BLOCKED", "PASS"]);
  assert(!h.events.includes("compile:blocked")); assert(h.events.includes("run:ready"));
  assert(h.events.indexOf("input:ready") < h.events.indexOf("build:/source"));
  assert(!JSON.stringify(summary).includes("never serialize"));
  assert(h.files.has("/owned/run/receipts/scenario-0001.json"));
});

Deno.test("all-blocked inputs need no source, images or build", async () => {
  const h = harness({ inspect() { return { blocked: [{ id: "input", reason: "absent" }], evidence: {}, inputs: {}, inputTokens: {} }; } });
  const result = await runner.runQualification(h.options, selection([scenario("blocked")]), h.ports);
  assertEquals(result.exitCode, 1);
  assertEquals(h.events, ["allocate", "inputs", "input:blocked"]);
});

Deno.test("old runner Node blocks every selected mode before input or process inspection", async () => {
  const h = harness();
  const result = await runner.runQualification({ ...h.options, nodeMajor: 20 }, selection([scenario("a"), scenario("b")]), h.ports);
  assertEquals(result.receipts.map(item => item.status), ["BLOCKED", "BLOCKED"]);
  assertEquals(h.events, ["allocate"]);
  assertEquals(result.exitCode, 1);
});

Deno.test("interrupted image inspection retains its commands and blocks dependent cases", async () => {
  const h = harness(), controller = new AbortController();
  h.operations.inspectImages = () => {
    controller.abort(new Error("image interrupted"));
    throw Object.assign(new Error("interrupted"), { inspection: { images: {}, blocked: [], commands: [{ closed: false, code: null }] } });
  };
  const result = await runner.runQualification({ ...h.options, signal: controller.signal }, selection([scenario("a")]), h.ports);
  assertEquals(result.preparations.find(item => item.kind === "images").commands, [{ closed: false, code: null }]);
  assertEquals(result.receipts[0].status, "BLOCKED"); assertEquals(result.exitCode, 1);
  assert(!h.events.includes("build:/source"));
});

Deno.test("candidate and explicit baseline build once with ordinal identities and both diagnostics", async () => {
  const baselineInput = [{ id: "baseline-tree" }], identities = [];
  const h = harness({ inputs: { "baseline-tree": { sourceManifest: "/delivery/baseline.json" } }, materialize(_item, options) { identities.push(options.identity); } });
  const result = await runner.runQualification(h.options, selection([scenario("a:mode"), scenario("b:mode", baselineInput), scenario("c", baselineInput)]), h.ports);
  assertEquals(result.status, "PASS");
  assertEquals(h.events.filter(event => event.startsWith("build:")), ["build:/source", "build:/baseline"]);
  assertEquals(h.events.filter(event => event === "capability").length, 1);
  assertEquals(h.events.filter(event => event.startsWith("run:")), ["run:a:mode", "run:b:mode", "run:c"]);
  assertEquals(identities, ["unit-run-scenario-0001", "unit-run-scenario-0002", "unit-run-scenario-0003"]);
  assertEquals(result.receipts[0].process, cleanProcess());
  assertEquals(result.receipts[0].prerequisites.marker, "prerequisite-owner");
  assertEquals(result.guest.uuidVerification, "absent-unverified");
  assert(h.events.includes("bindings:/baseline:/engine"));
});

Deno.test("baseline equal to candidate verifies descriptor and reuses its build", async () => {
  const h = harness({ baselineRoot: "/source" });
  const result = await runner.runQualification(h.options, selection([scenario("baseline", [{ id: "baseline-tree" }])]), h.ports);
  assertEquals(result.status, "PASS");
  assertEquals(h.events.filter(event => event.startsWith("build:")), ["build:/source"]);
  assert(h.events.some(event => event.includes("baseline-source")));
  assertEquals(result.sources.length, 1);
});

Deno.test("baseline failure blocks only its dependents", async () => {
  const h = harness({ build(descriptor) {
    return cleanPreparation({ status: descriptor.sourceRoot === "/baseline" ? "FAIL" : "PASS", assets: "/assets", denoCache: "/cache" });
  } });
  const result = await runner.runQualification(h.options, selection([scenario("baseline", [{ id: "baseline-tree" }]), scenario("independent")]), h.ports);
  assertEquals(result.receipts.map(item => item.status), ["BLOCKED", "PASS"]);
  assertEquals(h.events.filter(event => event.startsWith("run:")), ["run:independent"]);
});

Deno.test("ordinary cleaned failure continues independent cases; focused success stays PARTIAL", async () => {
  const h = harness({ run(plan, receipt) { return { ...receipt, status: plan.id === "fails" ? "FAIL" : "PASS" }; } });
  const result = await runner.runQualification(h.options, selection([scenario("fails"), scenario("succeeds")]), h.ports);
  assertEquals(result.receipts.map(item => item.status), ["FAIL", "PASS"]); assertEquals(result.exitCode, 1);
  const focused = harness();
  assertEquals((await runner.runQualification(focused.options, selection([scenario("focused")], true), focused.ports)).status, "PARTIAL");
});

Deno.test("unjoined command, unresolved acquisition, remaining ID and port probe each stop later acquisition", async () => {
  const cases = [
    { process: () => ({ ...cleanProcess(), commands: [{ closed: false }] }) },
    { process: () => ({ ...cleanProcess(), acquisitions: [{ status: "unresolved" }] }) },
    { process: () => ({ ...cleanProcess(), remaining: ["owned-id"] }) },
    { ports: () => [{ closed: false, port: 18260 }] },
  ];
  for (const hooks of cases) {
    const h = harness(hooks);
    const result = await runner.runQualification(h.options, selection([scenario("active"), scenario("later")]), h.ports);
    assertEquals(result.receipts.map(item => item.status), ["FAIL", "BLOCKED"]);
    assertEquals(h.events.filter(event => event.startsWith("run:")), ["run:active"]);
  }
});

Deno.test("unresolved shared preparation prevents capability and scenario acquisition", async () => {
  const h = harness({ build() { return cleanPreparation({ process: { ...cleanProcess(), commands: [{ closed: false }] } }); } });
  const result = await runner.runQualification(h.options, selection([scenario("blocked")]), h.ports);
  assertEquals(result.exitCode, 1); assertEquals(result.receipts[0].status, "BLOCKED");
  assert(!h.events.includes("capability")); assert(!h.events.includes("compile:blocked"));
});

Deno.test("interrupt retains observed results, joins active owner and accounts for every selection", async () => {
  const controller = new AbortController();
  const h = harness({ run(plan, receipt) {
    if (plan.id === "active") { controller.abort(new Error("interrupt")); h.events.push("cleanup:active"); return { ...receipt, status: "FAIL" }; }
    return receipt;
  } });
  const result = await runner.runQualification({ ...h.options, signal: controller.signal }, selection([scenario("observed"), scenario("active"), scenario("unstarted")]), h.ports);
  assertEquals(result.receipts.map(item => item.status), ["PASS", "FAIL", "BLOCKED"]);
  assertEquals(result.interrupted, true); assertEquals(result.exitCode, 1);
  assert(h.events.includes("cleanup:active")); assert(!h.events.includes("compile:unstarted"));
  assert(h.files.has("/owned/run/summary.json"));
});

Deno.test("input cancellation is interruption rather than a missing-input result", async () => {
  const controller = new AbortController();
  const h = harness({ inspect() { controller.abort(new Error("cancel input")); throw controller.signal.reason; } });
  const result = await runner.runQualification({ ...h.options, signal: controller.signal }, selection([scenario("a"), scenario("b")]), h.ports);
  assertEquals(result.receipts.map(item => item.status), ["BLOCKED", "BLOCKED"]);
  assert(result.receipts.every(item => item.blocked[0].reason === "Qualification interrupted"));
  assertEquals(result.interrupted, true); assert(!h.events.includes("images"));
});

Deno.test("source drift fails the run without relabeling observed outcomes or retrying builds", async () => {
  const h = harness({ discover(input, descriptor) { return input.identity.endsWith("-after") ? { ...descriptor, sourceIdentity: "c".repeat(64) } : descriptor; } });
  const result = await runner.runQualification(h.options, selection([scenario("observed")]), h.ports);
  assertEquals(result.receipts[0].status, "PASS"); assertEquals(result.status, "FAIL");
  assert(result.failures.some(item => item.stage === "source-stability"));
  assertEquals(h.events.filter(event => event.startsWith("build:")), ["build:/source"]);
});

Deno.test("receipt write failures remain nonzero and preserve selected accounting", async () => {
  for (const target of ["preparation-0001.json", "scenario-0001.json", "summary.md", "summary.json"]) {
    const h = harness({ write(filename) { if (filename.endsWith(target)) throw new Error("disk write failed"); } });
    const result = await runner.runQualification(h.options, selection([scenario("a"), scenario("b")]), h.ports);
    assertEquals(result.exitCode, 1); assertEquals(result.status, "FAIL");
    assertEquals(result.receipts.map(item => item.id), ["a", "b"]);
    assert(result.failures.length > 0);
  }
});

Deno.test("all-group registry selection retains exact canonical order and complete accounting", async () => {
  const selected = registry.selectScenarios({ group: "all" });
  const h = harness({ inspect() { return { blocked: [{ id: "fixture", reason: "not provided" }], inputs: {}, inputTokens: {}, evidence: {} }; } });
  const result = await runner.runQualification(h.options, selected, h.ports);
  assertEquals(result.selected, selected.selected.map(item => item.id));
  assertEquals(result.receipts.map(item => item.id), result.selected);
  assertEquals(result.unselected, []); assertEquals(result.complete, true); assertEquals(result.exitCode, 1);
});

Deno.test("CLI removes signal handlers after final receipts on interrupt and error", async () => {
  const context = Object.assign(new EventEmitter(), { env: {}, versions: { node: "22.0.0" }, getuid: () => 1000, getgid: () => 1000 });
  const order = [];
  await runner.qualificationMain([], { process: context, readInventory: () => ({}), validateRegistry: () => [], output() { order.push("output"); },
    async runQualification(options) {
      context.emit("SIGTERM"); assert(options.signal.aborted);
      assertEquals(context.exitCode, undefined);
      order.push("receipts-finalized"); return { status: "FAIL", exitCode: 1, failures: [], runRoot: "/run" };
    } });
  assertEquals(order, ["receipts-finalized", "output"]); assertEquals(context.exitCode, 1);
  assertEquals(context.listenerCount("SIGINT"), 0); assertEquals(context.listenerCount("SIGTERM"), 0);
  await runner.qualificationMain([], { process: context, readInventory: () => ({}), validateRegistry: () => [], error() {}, runQualification() { throw new Error("failed"); } });
  assertEquals(context.listenerCount("SIGINT"), 0); assertEquals(context.listenerCount("SIGTERM"), 0);
});

Deno.test("fresh root allocation checks nearest disk ancestor and preserves existing roots", async () => {
  const parent = await Deno.makeTempDir({ prefix: "qualification-run-root-" });
  try {
    const root = path.join(parent, "new/parents/run"), events = [];
    const io = { ...fs, statfsSync(filename) { events.push("disk:" + filename); return { type: 0xef53n }; },
      mkdirSync(filename, options) { events.push("mkdir:" + filename); return fs.mkdirSync(filename, options); } };
    assertEquals(runner.allocateRun({ runRoot: root, sourceRoot: "/source" }, io), root);
    assertEquals(events[0], "disk:" + parent);
    fs.writeFileSync(path.join(root, "retained"), "keep");
    assertThrows(() => runner.allocateRun({ runRoot: root, sourceRoot: "/source" }, io));
    assertEquals(fs.readFileSync(path.join(root, "retained"), "utf8"), "keep");
    const blocked = path.join(parent, "blocked/deep/run");
    assertThrows(() => runner.allocateRun({ runRoot: blocked, sourceRoot: "/source" }, { ...io, statfsSync() { return { type: 0x01021994n }; } }), Error, "RAM-backed");
    assertEquals(fs.existsSync(path.join(parent, "blocked")), false);
    assertThrows(() => runner.allocateRun({ runRoot: "/home/tester/Documents/output", sourceRoot: "/source" }, io), Error, "Documents");
    fs.symlinkSync(parent, path.join(parent, "link"));
    assertThrows(() => runner.allocateRun({ runRoot: path.join(parent, "link/unsafe"), sourceRoot: "/source" }, io), Error, "Symlink");
    const input = path.join(parent, "inputs.json");
    fs.writeFileSync(input, "[]"); assertThrows(() => runner.readInputs(input), Error, "JSON object");
    fs.writeFileSync(input, "{}"); assertEquals(runner.readInputs(input), {});
    runner.writeJson(path.join(parent, "receipt.json"), { status: "PASS" });
    assertThrows(() => runner.writeJson(path.join(parent, "receipt.json"), {}));
    const circular = {}; circular.self = circular;
    assertThrows(() => runner.writeJson(path.join(parent, "unserializable.json"), circular));
    assertEquals(fs.existsSync(path.join(parent, "unserializable.json")), false);
    const inventory = path.join(parent, "inventory");
    fs.mkdirSync(inventory);
    fs.writeFileSync(path.join(inventory, "case.cjs"), "// census source");
    assertEquals(runner.readRunnerInventory(inventory), { "case.cjs": "// census source" });
    fs.writeFileSync(path.join(inventory, ".envrc"), "never read");
    assertThrows(() => runner.readRunnerInventory(inventory), Error, "Credential entry");
  } finally { await Deno.remove(parent, { recursive: true }); }
});

Deno.test("Markdown summary is ASCII, enumerated and links exact receipt paths", () => {
  const markdown = runner.summaryMarkdown({ status: "PARTIAL", localTime: "configured local time", failures: [], unselected: ["other"],
    receipts: [{ id: "a|b", mode: "default", status: "PASS", receiptPath: "receipts/scenario-0001.json" }] });
  assert(markdown.includes("| 1 | a\\|b |")); assert(markdown.includes("receipts/scenario-0001.json"));
  assert(/^[\x00-\x7f]*$/.test(markdown));
});

Deno.test("CLI validates every explicit port before allocation and keeps canonical cache absolute", () => {
  for (const option of Object.keys(registry.portOptions)) {
    const key = registry.portOptions[option];
    assertEquals(runner.parseArguments([option, "23456"]).portSettings, { [key]: 23456 });
    for (const value of ["0", "65536", "1.5", "abc"]) assertThrows(() => runner.parseArguments([option, value]));
    assertThrows(() => runner.parseArguments([option, "1", option, "2"]), Error, "Duplicate");
  }
  const context = { env: {}, getuid: () => 1, getgid: () => 1, versions: { node: "22.0.0" } };
  assertThrows(() => runner.runOptions(runner.parseArguments(["--deno-cache", "relative"]), context), Error, "absolute");
  assertEquals(runner.runOptions(runner.parseArguments(["--deno-cache", "/caller/cache"]), context).denoCache, "/caller/cache");
});

Deno.test("runner forwards candidate cache once, isolates baseline and capability, and records configured ports", async () => {
  for (const sameTree of [false, true]) {
    const materializations = [], h = harness({ baselineRoot: sameTree ? "/source" : "/baseline", materialize(_item, input) { materializations.push(input); } });
    const builds = [], capabilities = [], inspections = [], compilations = [];
    const build = h.operations.buildTree, capability = h.operations.probeBrowserImage, inspect = h.operations.inspectScenarioInputs, compile = h.operations.compileProfile;
    h.operations.buildTree = async (descriptor, options) => {
      builds.push(options);
      return { ...await build(descriptor), denoCache: options.denoCache ?? descriptor.sourceRoot + "/cache", denoCacheOwnership: options.denoCache ? "caller" : "run" };
    };
    h.operations.probeBrowserImage = (_root, options) => { capabilities.push(options); return capability(); };
    h.operations.inspectScenarioInputs = (item, _supplied, options) => { inspections.push(options.portSettings); return inspect(item); };
    h.operations.compileProfile = (item, _inputs, settings) => { compilations.push(settings); return compile(item); };
    const portSettings = { enginePort: 24000, primaryPort: 24001 };
    const result = await runner.runQualification({ ...h.options, denoCache: "/caller/cache", portSettings }, selection([scenario("current"), scenario("old", [{ id: "baseline-tree" }])]), h.ports);
    assertEquals(result.status, "PASS"); assertEquals(builds.length, sameTree ? 1 : 2);
    assertEquals(builds[0].denoCache, "/caller/cache"); assertEquals(builds[0].runRoot, h.options.runRoot);
    if (!sameTree) assertEquals(builds[1].denoCache, undefined);
    assertEquals(capabilities[0].denoCache, undefined);
    assertEquals(materializations.map(input => input.denoCache), ["/caller/cache", "/caller/cache"]);
    assertEquals(materializations[1].baseline.denoCache, sameTree ? "/caller/cache" : "/baseline/cache");
    assertEquals(inspections, [portSettings, portSettings]); assertEquals(compilations, [portSettings, portSettings]);
    assertEquals(result.portSettings, portSettings); assert(result.receipts.every(receipt => JSON.stringify(receipt.portSettings) === JSON.stringify(portSettings)));
  }
});
