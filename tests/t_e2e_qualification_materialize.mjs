import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const { scenarioModes } = require("./e2e/registry.cjs");
const { compileProfile, denoSpec } = require("./e2e/qualification-profile.cjs");
const { validateOwnedPlan, runOwnedScenario } = require("./e2e/qualification-stack.cjs");
const { discoverSourceBindings, materializeProfile, resolveContainerPath, copySetupFile,
  createSetupAdapter, performSetup, prepareMountTargets, validateArtifactEngine } = require("./e2e/qualification-materialize.cjs");

function engineArtifact() { return { id: 'sha256:' + 'c'.repeat(64), revision: 'candidate-revision', reference: 'candidate:tag', repoDigests: [] }; }

Deno.test("artifact engines preserve installed bytes/config while every driver retains source tooling", async () => {
  await withSource(async options => {
    const artifact = engineArtifact();
    for (const item of scenarioModes()) {
      const compiled = fragment(item.id);
      if (item.inputs.some(input => input.id === 'baseline-tree')) {
        assertThrows(() => materializeProfile(compiled, { ...options, engineArtifact: artifact }), Error, 'historical baseline-tree');
        continue;
      }
      const plan = materializeProfile(compiled, { ...options, engineArtifact: artifact });
      for (const spec of plan.filesystem.specs) {
        if (spec.role !== 'engine') {
          assertEquals(spec.image, options.images[spec.imageKind]);
          assertEquals(spec.cwd, '/work');
          assert(spec.mounts.some(mount => mount.source === options.assets));
          continue;
        }
        validateArtifactEngine(spec, artifact, plan.filesystem, plan.profile);
        assertEquals(spec.image, artifact.id); assertEquals(spec.artifact, artifact);
        assertEquals(spec.args, ['run', '--frozen', '--cached-only', '--allow-all', 'src/main.mjs']);
        assertEquals(spec.cwd, '/app'); assertEquals(spec.env.DENO_DIR, '/deno-dir');
        assertEquals(spec.env.DENO_SQLITE_PATH, undefined);
        assertEquals(spec.env.KOZMOZOO_PLUGINS, plan.profile.plugins === 'repo' ? '/opt/kosmozoo/plugins' : plan.profile.plugins ? '/work/runtime/no-plugins' : undefined);
        assert(!spec.mounts.some(mount => mount.source === options.sourceRoot || mount.source === options.assets || mount.source === options.denoCache));
        assertEquals(local(plan, '/data/state', spec), local(plan, '/work/runtime/state'));
        assertEquals(local(plan, '/data/cache', spec), local(plan, '/work/runtime/cache'));
        assertEquals(local(plan, '/work/tests/fixtures/flux-basic.png', spec), options.sourceRoot + '/tests/fixtures/flux-basic.png');
        for (const target of ['/', '/app', '/app/src', '/deno-dir', '/opt', '/opt/kosmozoo/plugins']) {
          const changed = { ...spec, mounts: [...spec.mounts, { source: options.sourceRoot, target, readOnly: true, type: 'directory' }] };
          assertThrows(() => validateArtifactEngine(changed, artifact, plan.filesystem, plan.profile));
        }
      }
    }
    const plan = materializeProfile(fragment('variations.e2e'), { ...options, engineArtifact: artifact });
    await createSetupAdapter().prepare(plan);
    const engine = plan.services.find(spec => spec.role === 'engine');
    for (const name of ['HOME', 'TMPDIR', 'KOZMOZOO_STATE', 'KOZMOZOO_CACHE']) assert(fs.statSync(local(plan, engine.env[name], engine)).isDirectory());
  });
});

Deno.test("artifact engine restarts retain the acquired immutable image and container", async () => {
  await withSource(async options => {
    const { OwnedStack } = require('./e2e/qualification-stack.cjs');
    const artifact = engineArtifact(), plan = materializeProfile(fragment('variations.e2e'), { ...options, engineArtifact: artifact });
    const spec = plan.services.find(spec => spec.role === 'engine'), created = [], restarted = [];
    let epoch = 0;
    const owner = new OwnedStack({ create(input) { created.push(input); return 'owned-engine'; }, start() {}, ready() {},
      epoch() { return String(epoch); }, restart(id) { restarted.push(id); epoch++; }, collect() {}, remove() {} });
    await owner.acquire(spec); await owner.restart(); await owner.close();
    assertEquals(created.length, 1); assertEquals(created[0].image, artifact.id); assertEquals(restarted, ['owned-engine']);
  });
});

function fragment(id) {
  return compileProfile(scenarioModes().find(item => item.id === id), {
    "input.face-service": "http://approved-model:8000", "input.momentum-baseline": "/work/inputs/momentum-baseline",
    "input.scaling-baseline": "/work/inputs/scaling-baseline", insecureEngine: "http://192.0.2.10:18260",
  });
}

async function withSource(run) {
  // Future guest execution must supply disk-backed TMPDIR, as for the full suite.
  const root = await Deno.makeTempDir({ prefix: "qualification-materialize-" });
  const sourceRoot = path.join(root, "source"), baselineRoot = path.join(root, "baseline");
  try {
    for (const tree of [sourceRoot, baselineRoot]) {
      for (const dir of ["src", "plugins", "tests/fixtures/media", "tests/helpers", "tests/e2e", "runtime", ".git", ".tmp-generated"]) {
        fs.mkdirSync(path.join(tree, dir), { recursive: true });
      }
      fs.writeFileSync(path.join(tree, "deno.json"), "{}");
      fs.writeFileSync(path.join(tree, "tests/e2e/example.cjs"), "// driver\n");
      fs.writeFileSync(path.join(tree, "tests/fixtures/flux-basic.png"), "stock bytes");
      fs.writeFileSync(path.join(tree, "tests/fixtures/media/workflow.mp4"), "stock media");
    }
    fs.mkdirSync(path.join(root, "faces"));
    fs.writeFileSync(path.join(root, "faces/real-b.png"), "approved face");
    fs.writeFileSync(path.join(root, "faces/not-approved.png"), "not approved");
    fs.writeFileSync(path.join(root, "private.mp4"), "unit fixture bytes, not a qualification substitute");
    const options = { sourceRoot, scenarioRoot: path.join(root, "scenario"), identity: "run-unique-scenario", user: "1000:1000",
      images: { deno: "sha256:deno-test", browser: "sha256:browser-test" }, bindings: discoverSourceBindings(sourceRoot),
      assets: path.join(root, "assets"), denoCache: path.join(root, "deno-cache"),
      baseline: { sourceRoot: baselineRoot, bindings: discoverSourceBindings(baselineRoot, "/engine"), assets: path.join(root, "baseline-assets"), denoCache: path.join(root, "baseline-cache") },
      inputs: { "baseline-tree": { type: "tree", path: baselineRoot }, "face-service": { type: "url", url: "http://approved-model:8000" },
        "face-fixtures": { type: "directory", path: path.join(root, "faces"), approvedFiles: ["real-b.png"] },
        "private-video": { type: "file", path: path.join(root, "private.mp4") },
        "momentum-baseline": { type: "file", path: path.join(root, "momentum.json") },
        "scaling-baseline": { type: "directory", path: path.join(root, "scaling") } } };
    await run(options, root);
  } finally { await Deno.remove(root, { recursive: true }); }
}

function local(plan, containerPath, spec) {
  return resolveContainerPath(spec?.mounts ?? plan.filesystem.mounts, containerPath);
}

Deno.test("every registry mode materializes an owned plan with shared data and isolated role homes", async () => {
  await withSource(options => {
    for (const item of scenarioModes()) {
      const compiled = fragment(item.id), original = JSON.stringify(compiled), plan = materializeProfile(compiled, options);
      validateOwnedPlan(plan);
      assertEquals(JSON.stringify(compiled), original);
      const specs = plan.filesystem.specs;
      assertEquals(new Set(specs.map(spec => spec.name)).size, specs.length);
      assertEquals(new Set(specs.map(spec => spec.cidfile)).size, specs.length);
      assertEquals(new Set(specs.map(spec => local(plan, spec.env.HOME, spec))).size, specs.length);
      for (const spec of specs) {
        assert(spec.name.startsWith(options.identity + "-")); assert(spec.ownership.endsWith("/" + spec.role));
        assert(local(plan, spec.env.TMPDIR, spec).startsWith(options.scenarioRoot + "/roles/"));
        assert(local(plan, spec.env.XDG_CACHE_HOME, spec).startsWith(options.scenarioRoot + "/roles/"));
        assertEquals(local(plan, "/work/runtime/clear-errors-cases.json", spec), local(plan, "/work/tests/.tmp-runtime/clear-errors-cases.json", spec));
        assertEquals(local(plan, "/work/evidence", spec), local(plan, "/work/evidence"));
        assert(spec.mounts.find(mount => mount.target === spec.env.DENO_DIR).readOnly);
      }
      assertEquals(plan.legs.map(leg => leg.spec?.env.E2E_EVIDENCE), compiled.browserLegs.map(leg => leg.spec?.env.E2E_EVIDENCE));
    }
  });
});

Deno.test("source partition preserves maximal readonly binds and writable ancestors without source copies", async () => {
  await withSource(async options => {
    const visited = [];
    const bindings = discoverSourceBindings(options.sourceRoot, "/work", { readdirSync(directory, flags) {
      visited.push(path.relative(options.sourceRoot, directory));
      return fs.readdirSync(directory, flags);
    } });
    assertEquals(visited, ["", "tests", "tests/e2e"]);
    assert(bindings.some(mount => mount.target === "/work/tests/fixtures"));
    assert(!bindings.some(mount => ["/work/tests", "/work/tests/e2e", "/work/runtime", "/work/.git", "/work/.tmp-generated"].includes(mount.target)));
    const plan = materializeProfile(fragment("variations.e2e"), { ...options, bindings });
    await createSetupAdapter().prepare(plan);
    assertEquals(fs.readFileSync(local(plan, "/work/tests/.tmp-mutable/flux-basic.png"), "utf8"), "stock bytes");
    assertEquals(fs.readFileSync(local(plan, "/work/tests/fixtures/flux-basic.png"), "utf8"), "stock bytes");
    assert(fs.lstatSync(path.join(plan.filesystem.layout.directories.view, "deno.json")).isFile());
    assertEquals(fs.readFileSync(path.join(plan.filesystem.layout.directories.view, "deno.json"), "utf8"), "");
    assert(!fs.existsSync(path.join(options.sourceRoot, "tests/.tmp-runtime")));
    assert(!fs.existsSync(path.join(options.sourceRoot, "tests/e2e/.shots")));
    for (const spec of plan.filesystem.specs) assert(fs.statSync(spec.logDir).isDirectory());
  });
});

Deno.test("baseline execution uses its explicit tree/assets/cache while drivers retain current imports", async () => {
  await withSource(options => {
    const plan = materializeProfile(fragment("source-registry-refresh:baseline"), options);
    const engine = plan.services.find(spec => spec.role === "engine"), driver = plan.legs[0].spec;
    assertEquals(engine.cwd, "/engine"); assert(engine.args.includes("/engine/src/main.mjs"));
    assert(engine.args.includes("--config=/engine/deno.json"));
    assertEquals(local(plan, engine.env.DENO_DIR, engine), options.baseline.denoCache);
    assertEquals(local(plan, "/engine/client-solid-dist", engine), options.baseline.assets);
    assertEquals(driver.cwd, "/work"); assert(driver.args[0].startsWith("/work/tests/e2e/"));
    assertEquals(local(plan, "/work/tests/e2e/example.cjs", driver), path.join(options.sourceRoot, "tests/e2e/example.cjs"));
    assertEquals(local(plan, engine.env.KOZMOZOO_STATE, engine), local(plan, "/work/runtime/state", driver));
    assertThrows(() => materializeProfile(fragment("source-registry-refresh:baseline"), { ...options, baseline: undefined }), Error, "Explicit baseline");
    const current = materializeProfile(fragment("source-registry-refresh"), options);
    assertEquals(current.services.find(spec => spec.role === "engine").cwd, "/work");
    assert(!current.filesystem.mounts.some(mount => mount.target === "/engine"));
  });
});

Deno.test("exclusive setup preserves existing and partially prepared roots; cancellation never allocates", async () => {
  await withSource(async options => {
    const plan = materializeProfile(fragment("fresh-install.e2e"), options), adapter = createSetupAdapter();
    const cancelled = new AbortController(); cancelled.abort(new Error("stop setup"));
    await assertRejects(() => adapter.prepare(plan, { signal: cancelled.signal }), Error, "stop setup");
    assert(!fs.existsSync(options.scenarioRoot));
    fs.mkdirSync(options.scenarioRoot); fs.writeFileSync(path.join(options.scenarioRoot, "keep"), "prior evidence");
    await assertRejects(() => adapter.prepare(plan), Error, "EEXIST");
    assertEquals(fs.readFileSync(path.join(options.scenarioRoot, "keep"), "utf8"), "prior evidence");
    const partial = materializeProfile(fragment("fresh-install.e2e"), { ...options, scenarioRoot: options.scenarioRoot + "-partial" });
    partial.setup = { ...partial.setup, beforeServices: [{ kind: "invented" }] };
    await assertRejects(() => adapter.prepare(partial), Error, "Unknown setup");
    assert(fs.existsSync(partial.filesystem.layout.root));
    await assertRejects(() => adapter.prepare(partial), Error, "EEXIST");
  });
});

Deno.test("container-path resolution rejects traversal, source writes, file descendants and symlink escapes", async () => {
  await withSource(async (options, root) => {
    const plan = materializeProfile(fragment("fresh-install.e2e"), options), metadata = plan.filesystem;
    for (const filename of ["/work/runtime/../evidence/x", "/work/runtime/./x", "relative", "/elsewhere/x"]) {
      assertThrows(() => local(plan, filename), Error);
    }
    assertThrows(() => resolveContainerPath(metadata.mounts, "/work/tests/fixtures/x", { write: true, root: options.scenarioRoot }), Error, "Write outside");
    assertThrows(() => local(plan, "/work/inputs/private-video/child"), Error, "Unmapped");
    await createSetupAdapter().prepare(plan);
    fs.symlinkSync(root, local(plan, "/work/runtime/escape"));
    assertThrows(() => copySetupFile(fs, metadata, "/work/tests/fixtures/flux-basic.png", "/work/runtime/escape/stolen.png"), Error, "Symlink");
    assert(!fs.existsSync(path.join(root, "stolen.png")));
    const link = path.join(root, "redirect"); fs.symlinkSync(root, link);
    const redirected = materializeProfile(fragment("fresh-install.e2e"), { ...options, scenarioRoot: path.join(link, "new") });
    await assertRejects(() => createSetupAdapter().prepare(redirected), Error, "Symlink");
    assert(!fs.existsSync(path.join(root, "new")));
    assertThrows(() => materializeProfile(fragment("fresh-install.e2e"), { ...options, bindings: [...options.bindings, { source: options.sourceRoot + "/tests", target: "/work/tests", type: "directory", readOnly: true }] }), Error, "partitioned");
  });
});

Deno.test("private bytes reach the primary fake fixture path without mutating stock or originals", async () => {
  await withSource(async options => {
    const plan = materializeProfile(fragment("workbench.e2e:private-video"), options);
    await createSetupAdapter().prepare(plan);
    const fake = plan.services.find(spec => spec.role === "fake"), fixtures = fake.args[fake.args.indexOf("--fixtures") + 1];
    const input = fs.readFileSync(options.inputs["private-video"].path);
    assertEquals(fs.readFileSync(local(plan, fixtures + "/e2e-media-real.mp4", fake)), input);
    assertEquals(fs.readFileSync(local(plan, fixtures + "/flux-basic.png", fake), "utf8"), "stock bytes");
    assertEquals(fs.readFileSync(local(plan, "/work/tests/fixtures/media/workflow.mp4", fake), "utf8"), "stock media");
    assert(!fs.existsSync(path.join(options.sourceRoot, "tests/fixtures/e2e-media-real.mp4")));
    const existing = local(plan, fixtures + "/flux-basic.png", fake);
    fs.writeFileSync(existing, "retained destination bytes");
    assertThrows(() => performSetup(fs, plan.filesystem, plan.setup.beforeServices.find(step => step.kind === "private-video")), Error);
    assertEquals(fs.readFileSync(existing, "utf8"), "retained destination bytes", "repeated setup cannot overwrite an existing fixture");
    assertEquals(fs.readFileSync(options.inputs["private-video"].path), input, "rejection preserves the supplied input");
  });
});

Deno.test("private stock-name collisions fail and approved faces are isolated writable copies", async () => {
  await withSource(async options => {
    fs.writeFileSync(path.join(options.sourceRoot, "tests/fixtures/e2e-media-real.mp4"), "collision");
    const video = materializeProfile(fragment("workbench.e2e:private-video"), options);
    await assertRejects(() => createSetupAdapter().prepare(video), Error, "collides");
    const faces = materializeProfile(fragment("face-real-model"), { ...options, scenarioRoot: options.scenarioRoot + "-faces" });
    await createSetupAdapter().prepare(faces);
    const output = local(faces, "/work/runtime/faces/real-b.png");
    assertEquals(fs.readFileSync(output, "utf8"), "approved face");
    fs.writeFileSync(output, "browser edits copied face");
    assertEquals(fs.readFileSync(path.join(options.inputs["face-fixtures"].path, "real-b.png"), "utf8"), "approved face");
    assert(!fs.existsSync(local(faces, "/work/runtime/faces/not-approved.png")));
    const invalid = { ...faces.filesystem, inputs: { ...options.inputs, "face-fixtures": { ...options.inputs["face-fixtures"], approvedFiles: [] } } };
    assertThrows(() => performSetup(fs, invalid, { kind: "approved-face-copy", input: "face-fixtures", destination: "/work/runtime/faces" }), Error, "real-b.png");
  });
});

Deno.test("fixture production is an owned job before scale seeding and shares runtime JSON with browser", async () => {
  await withSource(async options => {
    const compiled = fragment("clear-errors");
    compiled.preparations.push(denoSpec("scale-seed", "tests/e2e/metadata-scale-sources.mjs", ["seed"]));
    const plan = materializeProfile(compiled, options);
    assertEquals(plan.preparations.map(spec => spec.role), ["browser-fixtures", "scale-seed"]);
    const job = plan.preparations[0], browser = plan.legs[0].spec;
    assert(job.args.includes("--cached-only")); assert(job.args.includes("--frozen"));
    assertEquals(job.args.slice(-8), ["--profile", "clear-errors", "--fixtures-dir", "/work/tests/fixtures", "--output-dir", "/work/runtime/fixtures", "--runtime-dir", "/work/runtime"]);
    await createSetupAdapter().prepare(plan);
    fs.writeFileSync(local(plan, "/work/runtime/clear-errors-cases.json", job), '[{"code":"case"}]');
    assertEquals(JSON.parse(fs.readFileSync(local(plan, "/work/tests/.tmp-runtime/clear-errors-cases.json", browser), "utf8")), [{ code: "case" }]);
    assertThrows(() => materializeProfile({ ...compiled, setup: { ...compiled.setup, beforeServices: [{ kind: "eval" }] } }, options), Error, "Unknown setup");
  });
});

Deno.test("declared directory outputs exist while file outputs remain absent until consumers write", async () => {
  await withSource(async options => {
    for (const id of ["thumbnail-failures:capture", "variations-ui:capture", "variations.e2e:capture", "input-picker-preload:capture"]) {
      const plan = materializeProfile(fragment(id), { ...options, scenarioRoot: options.scenarioRoot + "-" + id.replaceAll(":", "-") });
      await createSetupAdapter().prepare(plan);
      const env = plan.legs[0].spec.env;
      if (env.E2E_SHOTS) assert(fs.statSync(local(plan, env.E2E_SHOTS)).isDirectory());
      for (const key of ["E2E_CHECKBOX_SHOT", "E2E_PICKER_SCREENSHOT", "E2E_MOMENTUM_RESULT"]) {
        if (env[key]) { assert(!fs.existsSync(local(plan, env[key]))); assert(fs.statSync(path.dirname(local(plan, env[key]))).isDirectory()); }
      }
    }
  });
});

Deno.test("missing materialization values and inconsistent input mounts cannot become runnable specs", async () => {
  await withSource(options => {
    for (const key of ["sourceRoot", "scenarioRoot", "identity", "user", "images", "bindings", "assets", "denoCache", "inputs"]) {
      assertThrows(() => materializeProfile(fragment("fresh-install.e2e"), { ...options, [key]: undefined }), Error);
    }
    assertThrows(() => materializeProfile(fragment("face-real-model"), { ...options, inputs: {} }), Error, "Missing validated input");
    const compiled = fragment("input-picker-preload:momentum-comparison");
    compiled.tokens["input.momentum-baseline"] = "/wrong-file.json";
    assertThrows(() => materializeProfile(compiled, options), Error, "Input token");
  });
});

function testTimers() {
  const scheduled = new Map();
  function setTimeout(callback, ms) {
    const token = {}; scheduled.set(token, { callback, ms });
    if (ms === 100) queueMicrotask(() => { if (scheduled.has(token)) callback(); });
    return token;
  }
  function clearTimeout(token) { scheduled.delete(token); }
  function expire(ms) { for (const item of [...scheduled.values()]) if (item.ms === ms) item.callback(); }
  return { setTimeout, clearTimeout, expire, scheduled };
}

Deno.test("mount placeholders use the longest writable ancestor and deduplicate per-role targets", async () => {
  await withSource((options, root) => {
    const owner = path.join(root, "mount-owner"), view = path.join(owner, "view"), runtime = path.join(owner, "runtime");
    fs.mkdirSync(runtime, { recursive: true });
    const mounts = [
      { source: view, target: "/work", type: "directory", readOnly: false },
      { source: runtime, target: "/work/runtime", type: "directory", readOnly: false },
      { source: options.sourceRoot, target: "/work/runtime/build/client-solid", type: "directory", readOnly: true },
      { source: path.join(options.sourceRoot, "deno.json"), target: "/work/config", type: "file", readOnly: true },
      { source: path.join(owner, "role-a"), target: "/work/role", type: "directory", readOnly: false },
      { source: path.join(owner, "role-b"), target: "/work/role", type: "directory", readOnly: false },
    ];
    prepareMountTargets(fs, owner, [...mounts, mounts[3]]);
    assert(fs.statSync(path.join(runtime, "build/client-solid")).isDirectory());
    assert(!fs.existsSync(path.join(view, "runtime/build/client-solid")));
    assertEquals(fs.readFileSync(path.join(view, "config"), "utf8"), "");
    fs.writeFileSync(path.join(view, "config"), "keep existing placeholder bytes");
    assertThrows(() => prepareMountTargets(fs, owner, mounts), Error, "EEXIST");
    assertEquals(fs.readFileSync(path.join(view, "config"), "utf8"), "keep existing placeholder bytes");
  });
});

Deno.test("mount target preparation refuses inconsistent types, readonly parents and out-of-owner writes", async () => {
  await withSource((options, root) => {
    const owner = path.join(root, "targets"), view = path.join(owner, "view");
    const base = { source: view, target: "/work", type: "directory", readOnly: false };
    const source = { source: options.sourceRoot, target: "/work/source", type: "directory", readOnly: true };
    assertThrows(() => prepareMountTargets(fs, owner, [base, source, { ...source, type: "file" }]), Error, "Inconsistent");
    assertThrows(() => prepareMountTargets(fs, owner, [base, source, { ...source, target: "/work/source/child" }]), Error, "readonly");
    assertThrows(() => prepareMountTargets(fs, owner, [base, { ...source, readOnly: false }]), Error, "outside owner");
    assert(!fs.existsSync(path.join(options.sourceRoot, "child")));
  });
});

function observedResponse(events, label, body, status = 200) {
  return { status, bodyUsed: false,
    body: { async cancel() { events.push("dispose:" + label); } },
    async json() { this.bodyUsed = true; events.push("read:" + label); return body; } };
}

Deno.test("setup GET and JSON retry a timed out or failed probe within one overall budget", async () => {
  for (const kind of ["http", "json-equals"]) for (const failure of ["slow", "connection"]) {
    const timers = testTimers(), events = []; let calls = 0;
    const adapter = createSetupAdapter({}, { timers, async fetch(_url, options) {
      calls++;
      assert([...timers.scheduled.values()].some(timer => timer.ms === (kind === "http" ? 90000 : 1800000)));
      if (calls === 1) {
        if (failure === "connection") throw new Error("connection closed");
        timers.expire(5000);
        assert(options.signal.aborted);
        return observedResponse(events, "slow", { dimsPending: 0 });
      }
      return observedResponse(events, "good", { dimsPending: 0 });
    } });
    await adapter.afterReady({ setup: { afterReady: [{ kind, url: "http://service/slow",
      ...(kind === "json-equals" ? { field: "dimsPending", value: 0 } : {}) }] } });
    assertEquals(calls, 2);
    assertEquals(timers.scheduled.size, 0);
  }
});

Deno.test("persistent setup connection failure reports URL and last observation at the total deadline", async () => {
  for (const kind of ["http", "json-equals"]) {
    const timers = testTimers(); let calls = 0;
    const adapter = createSetupAdapter({}, { timers, async fetch() {
      if (++calls === 2) timers.expire(kind === "http" ? 90000 : 60000);
      throw new Error("connection refused");
    } });
    const error = await assertRejects(() => adapter.afterReady({ setup: { afterReady: [
      { kind, url: "http://service/persistent", field: "dimsPending", value: 0 },
    ] } }), Error, "http://service/persistent");
    assert(error.message.includes("connection refused"));
    assertEquals(calls, 2); assertEquals(timers.scheduled.size, 0);
  }
});

Deno.test("setup POST gets the readiness budget but is never replayed after a connection failure", async () => {
  const timers = testTimers(); let calls = 0;
  const adapter = createSetupAdapter({}, { timers, async fetch() {
    calls++;
    assert(![...timers.scheduled.values()].some(timer => timer.ms === 5000));
    assert([...timers.scheduled.values()].some(timer => timer.ms === 90000));
    throw new Error("reply lost");
  } });
  await assertRejects(() => adapter.afterReady({ setup: { afterReady: [
    { kind: "http", method: "POST", url: "http://service/mutate" },
  ] } }), Error, "reply lost");
  assertEquals(calls, 1); assertEquals(timers.scheduled.size, 0);
});

Deno.test("setup JSON wrong status fails immediately rather than polling", async () => {
  const timers = testTimers(), events = []; let calls = 0;
  const adapter = createSetupAdapter({}, { timers, async fetch() {
    calls++; return observedResponse(events, "bad", {}, 503);
  } });
  await assertRejects(() => adapter.afterReady({ setup: { afterReady: [
    { kind: "json-equals", url: "http://service/drain", field: "dimsPending", value: 0 },
  ] } }), Error, "503");
  assertEquals(calls, 1); assertEquals(timers.scheduled.size, 0);
});

Deno.test("afterReady primes then drains the actual field then pauses once, disposing each response", async () => {
  const events = [], timers = testTimers(); let polls = 0;
  const adapter = createSetupAdapter({}, { timers, async fetch(url, options) {
    events.push(options.method + ":" + url);
    if (options.method === "POST") { assertEquals(options.body, '{"paused":true}'); return observedResponse(events, "pause"); }
    if (url.endsWith("/api/prefetch")) return observedResponse(events, "drain", [{ other: 0 }, { dimsPending: 1 }, { dimsPending: 0 }][polls++]);
    return observedResponse(events, "prime");
  } });
  await adapter.afterReady(fragment("picker-thumbnail-performance"));
  assertEquals(events, ["GET:http://127.0.0.1:20140/api/collections/fake/entries", "dispose:prime",
    "GET:http://127.0.0.1:20140/api/prefetch", "read:drain", "GET:http://127.0.0.1:20140/api/prefetch", "read:drain",
    "GET:http://127.0.0.1:20140/api/prefetch", "read:drain",
    "POST:http://127.0.0.1:20140/api/prefetch", "dispose:pause"]);
  assertEquals(timers.scheduled.size, 0);
});

Deno.test("HTTP mutations and priming failures propagate without retries; unknown obligations fail", async () => {
  const events = [], timers = testTimers();
  const adapter = createSetupAdapter({}, { timers, async fetch(_url, options) {
    events.push(options.method); return observedResponse(events, "failure", null, 503);
  } });
  for (const method of ["GET", "POST"]) {
    await assertRejects(() => adapter.afterReady({ setup: { afterReady: [{ kind: "http", url: "http://service/action", method }] } }), Error, "Required HTTP");
  }
  assertEquals(events, ["GET", "dispose:failure", "POST", "dispose:failure"]);
  await assertRejects(() => adapter.afterReady({ setup: { afterReady: [{ kind: "unknown" }] } }), Error, "Unknown after-ready");
  assertEquals(timers.scheduled.size, 0);
});

Deno.test("dimension drain is deadline/cancellation bounded and disposes interrupted responses", async () => {
  for (const mode of ["deadline", "cancel"]) {
    const timers = testTimers(), controller = new AbortController(), events = [];
    const adapter = createSetupAdapter({}, { timers, async fetch() {
      if (mode === "deadline") timers.expire(1800000); else controller.abort(new Error("cancel drain"));
      return observedResponse(events, "cancelled", { other: 0 });
    } });
    const plan = { setup: { afterReady: [{ kind: "json-equals", url: "http://service/drain", field: "dimsPending", value: 0 }] } };
    await assertRejects(() => adapter.afterReady(plan, { signal: controller.signal }), Error, mode === "deadline" ? "deadline" : "cancel drain");
    assertEquals(events, ["dispose:cancelled"]); assertEquals(timers.scheduled.size, 0);
  }
});

Deno.test("afterReady failure reaches the existing lifecycle owner's exact-ID cleanup", async () => {
  const events = [], timers = testTimers();
  const adapter = createSetupAdapter({}, { timers, async fetch() { return observedResponse(events, "bad", null, 500); } });
  const receipt = await runOwnedScenario({ id: "setup-failure", mode: "default", services: [{ role: "engine" }], legs: [{ spec: { role: "browser" } }],
    setup: { afterReady: [{ kind: "http", url: "http://service/prime" }] } }, {
    ...adapter, async preflight() { return []; }, async prepare() {}, async create(spec) { events.push("create:" + spec.role); return "owned-id"; },
    async start() {}, async ready() {}, async collect(id) { events.push("collect:" + id); }, async remove(id) { events.push("remove:" + id); },
  });
  assertEquals(receipt.status, "FAIL"); assertEquals(receipt.remaining, []);
  assertEquals(events, ["create:engine", "dispose:bad", "collect:owned-id", "remove:owned-id"]);
});

function progressTimers(tickElapsed = 30000) {
  let now = 0;
  const scheduled = new Map();
  function advance(ms) {
    now += ms;
    for (const [token, timer] of [...scheduled]) {
      if (scheduled.has(token) && timer.at <= now) { scheduled.delete(token); timer.callback(); }
    }
  }
  function setTimeout(callback, ms) {
    const token = {};
    if (ms === 100) queueMicrotask(() => {
      if (!scheduled.has(token)) return;
      scheduled.delete(token);
      advance(tickElapsed);
      callback();
    });
    scheduled.set(token, { callback, at: ms === 100 ? Infinity : now + ms });
    return token;
  }
  return { setTimeout, clearTimeout: token => scheduled.delete(token), scheduled, now: () => now };
}

async function sizePass(values, timers) {
  let index = 0;
  const adapter = createSetupAdapter({}, { timers, async fetch() {
    return observedResponse([], "pending", { dimsPending: values[Math.min(index++, values.length - 1)] });
  } });
  await adapter.afterReady({ setup: { afterReady: [
    { kind: "json-equals", url: "http://service/sizes", field: "dimsPending", value: 0 },
  ] } });
}

Deno.test("size pass accepts slow steady progress beyond the former total budget", async () => {
  const timers = progressTimers();
  await sizePass([10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0], timers);
  assertEquals(timers.now(), 300000);
  assertEquals(timers.scheduled.size, 0);
});

Deno.test("size pass stalls for 60 seconds and reports its last pending value", async () => {
  const timers = progressTimers();
  await assertRejects(() => sizePass([10, 9, 9, 9], timers), Error, "dimsPending=9");
  assertEquals(timers.now(), 90000);
  assertEquals(timers.scheduled.size, 0);
});

Deno.test("rising pending counts do not reset the size-pass progress deadline", async () => {
  const timers = progressTimers();
  await assertRejects(() => sizePass([10, 11, 12], timers), Error, "dimsPending=11");
  assertEquals(timers.now(), 60000);
  assertEquals(timers.scheduled.size, 0);
});

Deno.test("steady size progress still has a 30 minute outer hang guard", async () => {
  const timers = progressTimers();
  await assertRejects(() => sizePass(Array.from({ length: 101 }, (_, index) => 100 - index), timers), Error, "deadline");
  assertEquals(timers.now(), 1800000);
  assertEquals(timers.scheduled.size, 0);
});

Deno.test("external cache mount creates only its owned-view mountpoint and requires exact explicit permission", async () => {
  await withSource((options, root) => {
    const owner = path.join(root, "external-owner"), cache = path.join(root, "caller-cache");
    fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, "keep"), "caller bytes");
    const base = { source: path.join(owner, "view"), target: "/work", type: "directory", readOnly: false };
    const external = { source: cache, target: "/work/.deno", type: "directory", readOnly: false };
    prepareMountTargets(fs, owner, [base, external], [external]);
    assert(fs.statSync(path.join(base.source, ".deno")).isDirectory());
    assertEquals(fs.readdirSync(cache), ["keep"]);
    for (const permission of [[], [{ ...external, source: cache + "-other" }], [{ ...external, target: "/work/other" }], [{ ...external, type: "file" }]]) {
      assertThrows(() => prepareMountTargets(fs, owner, [base, external], permission));
    }
    assertThrows(() => prepareMountTargets(fs, owner, [external], [external]), Error, "Root view");
    for (const readOnly of [false, true]) {
      const child = { source: path.join(owner, "child"), target: "/work/.deno/child", type: "directory", readOnly };
      assertThrows(() => prepareMountTargets(fs, owner, [base, external, child], [external]), Error, "cannot be an ancestor");
    }
    assertThrows(() => prepareMountTargets(fs, owner, [base, external, { ...external, source: path.join(owner, "alternative") }], [external]), Error, "Ambiguous");
    assertEquals(fs.readFileSync(path.join(cache, "keep"), "utf8"), "caller bytes");
    const plan = materializeProfile(fragment("variations.e2e"), { ...options, denoCache: cache });
    for (const spec of plan.filesystem.specs) {
      const mounted = spec.mounts.find(mount => mount.target === "/work/.deno");
      assertEquals(mounted.source, cache); assertEquals(mounted.readOnly, true);
      if (spec.entrypoint === "deno") assert(spec.args.includes("--cached-only"));
    }
  });
});
