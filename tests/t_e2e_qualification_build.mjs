import { assert, assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { Buffer } from "node:buffer";
const require = createRequire(import.meta.url);
const { selectedFiles, sourceSnapshot, requireBuildInputs, materializeBuild, materializeCapability,
  prepareRecipe, measureOutputs, buildTree, probeBrowserImage, inspectCallerCache, prepareCallerCache } = require("./e2e/qualification-build.cjs");
const { observeCapabilities, capabilityMain } = require("./e2e/qualification-capabilities.cjs");
const { staticFiles, sha256, validateBuild, validateCapability } = require("./e2e/qualification-prerequisites.cjs");
const { resolveContainerPath } = require("./e2e/qualification-materialize.cjs");

const image = { reference: "unit-deno", id: "sha256:" + "a".repeat(64), repoDigests: [] };
const browser = { reference: "unit-browser", id: "sha256:" + "b".repeat(64), repoDigests: [] };

async function withTree(run) {
  // Test execution remains restricted to the future guest with disk-backed TMPDIR.
  const root = await Deno.makeTempDir({ prefix: "qualification-build-" }), sourceRoot = path.join(root, "source");
  const files = ['deno.json', 'deno.lock', 'build.mjs', 'dev/vendor-browser.mjs', 'src/main.mjs', 'src/cli.mjs',
    'client-solid/index.html', 'client-solid/main.tsx', 'client/vendor/solid/solid.mjs', 'plugins/unit/plugin.mjs',
    'tests/t_unit.mjs', 'tests/e2e/qualification-capabilities.cjs', 'tests/e2e/cdp.cjs', 'tests/e2e/paths.cjs', ...staticFiles].sort();
  try {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(sourceRoot, file)), { recursive: true });
      fs.writeFileSync(path.join(sourceRoot, file), "selected bytes: " + file);
    }
    const descriptor = { sourceRoot, files };
    const options = { preparationRoot: path.join(root, "prepared"), identity: "unique-build", user: "1000:1000",
      images: { deno: image, browser }, cwd: sourceRoot, env: { PATH: "/usr/bin" } };
    // Model a supported disk filesystem, independent of the test runner's mount.
    const io = { ...fs, statfsSync() { return { type: 0xef53n, bavail: 100000n, bsize: 4096n }; } };
    await run(descriptor, options, io, root);
  } finally { await Deno.remove(root, { recursive: true }); }
}

function writeAssets(spec, content = "compiled actual bytes") {
  const assets = resolveContainerPath(spec.mounts, "/work/runtime/build/client-solid-dist");
  fs.mkdirSync(path.join(assets, "chunks"), { recursive: true });
  for (const name of ["index.html", "main.js", "chunks/shared.js"]) fs.writeFileSync(path.join(assets, name), content + ":" + name);
}

function observedCapability() {
  return { status: "PASS", nodeMajor: 22, webSocket: true, chromium: { path: "/ms-playwright/unit/chrome", executable: true }, failures: [] };
}

function fakeProcess(hooks = {}) {
  const specs = new Map(), calls = [], remaining = new Set();
  const diagnostics = { acquisitions: [], commands: [], remaining: [] };
  return {
    calls, specs, recorded: diagnostics,
    async create(spec) {
      calls.push("create:" + spec.role);
      await hooks.create?.(spec, diagnostics);
      const id = "owned-" + spec.role;
      specs.set(id, spec); remaining.add(id); return id;
    },
    async start(id) { calls.push("start:" + id); await hooks.start?.(specs.get(id)); },
    async wait(id) {
      const spec = specs.get(id); calls.push("wait:" + spec.role);
      if (hooks.wait) return await hooks.wait(spec, diagnostics);
      if (spec.role === "build") writeAssets(spec);
      if (spec.role === "capability") fs.writeFileSync(resolveContainerPath(spec.mounts, spec.args[1]), JSON.stringify(observedCapability()));
      return { code: 0 };
    },
    async collect(id) { calls.push("collect:" + id); await hooks.collect?.(specs.get(id)); return { id }; },
    async remove(id) { calls.push("remove:" + id); await hooks.remove?.(specs.get(id)); remaining.delete(id); },
    diagnostics() { return { ...diagnostics, remaining: [...remaining] }; },
  };
}

Deno.test("selected source identity includes dirty bytes and the exact input list, without git", async () => {
  await withTree(descriptor => {
    const original = sourceSnapshot(descriptor);
    assertEquals(original.sourceManifest.map(file => file.path), descriptor.files);
    assertEquals(original.sourceIdentity, sha256(JSON.stringify(original.sourceManifest)));
    assert(!JSON.stringify(original).includes("selected bytes:"));
    fs.writeFileSync(path.join(descriptor.sourceRoot, "build.mjs"), "dirty build bytes");
    const dirty = sourceSnapshot(descriptor);
    assertNotEquals(original.sourceIdentity, dirty.sourceIdentity);
    assertNotEquals(dirty.sourceIdentity, sourceSnapshot({ ...descriptor, files: descriptor.files.slice(1) }).sourceIdentity);
    assertEquals(dirty.sourceIdentity, sourceSnapshot({ ...descriptor, files: [...descriptor.files].reverse() }).sourceIdentity);
  });
});

Deno.test("source list rejects traversal, credentials, generated entries and duplicates before any IO", () => {
  let calls = 0;
  const io = { lstatSync() { calls++; throw new Error("unexpected IO"); } };
  for (const file of ["/absolute", "../escape", "a/../b", "a//b", "a/./b", "a\\b", ".envrc", "sub/.envrc.bak", ".env.local", ".npmrc", ".ssh/key", ".git/config", "runtime/x", "tests/.tmp-case/x", "client-solid-dist/main.js"]) {
    assertThrows(() => sourceSnapshot({ sourceRoot: "/selected", files: ["build.mjs", file] }, io), Error, "Excluded");
  }
  assertThrows(() => selectedFiles(["a", "a"]), Error, "Duplicate");
  assertEquals(calls, 0);
});

Deno.test("source snapshots reject symlinks and nonregular input files", async () => {
  await withTree((descriptor, _options, _io, root) => {
    fs.symlinkSync(path.join(descriptor.sourceRoot, "build.mjs"), path.join(root, "link"));
    assertThrows(() => sourceSnapshot({ sourceRoot: root, files: ["link"] }), Error, "Symlink");
    assertThrows(() => sourceSnapshot({ ...descriptor, files: ["client-solid"] }), Error, "file");
  });
});

Deno.test("build recipes preserve config/lock/cwd, exact image, readonly inputs and removable output child", async () => {
  await withTree((descriptor, options, io) => {
    const recipe = materializeBuild(descriptor, options, io), [deps, setup, build] = recipe.specs;
    assertEquals(recipe.specs.map(spec => spec.role), ["deps", "setup", "build"]);
    assertEquals(deps.args, ["task", "--config=/work/deno.json", "deps"]);
    assertEquals(setup.args, ["task", "--config=/work/deno.json", "setup"]);
    assertEquals(setup.cwd, "/work");
    assertEquals(deps.cwd, "/work"); assertEquals(build.cwd, "/work/runtime/build");
    assertEquals(build.args, ["run", "--frozen", "--cached-only", "--allow-all", "--config=/work/deno.json", "--lock=/work/deno.lock", "/work/build.mjs"]);
    for (const spec of recipe.specs) {
      assertEquals(spec.image, image.id); assertEquals(spec.entrypoint, "deno");
      assertEquals(spec.caps, { memory: "4g", memorySwap: "4g", pids: 256, cpus: 2 });
      assert(spec.mounts.find(mount => mount.target === "/work/client-solid").readOnly);
      assert(spec.mounts.find(mount => mount.target === "/work/runtime/build/client-solid").readOnly);
      assert(!spec.mounts.find(mount => mount.target === spec.env.DENO_DIR).readOnly);
      assert(resolveContainerPath(spec.mounts, spec.env.TMPDIR).startsWith(options.preparationRoot + "/roles/"));
      assert(!spec.mounts.some(mount => mount.target.endsWith("client-solid-dist")));
    }
    const before = sourceSnapshot(descriptor);
    prepareRecipe(recipe, io);
    assert(fs.statSync(path.join(recipe.layout.directories.runtime, "build/client-solid")).isDirectory());
    writeAssets(build);
    fs.rmSync(recipe.assets, { recursive: true });
    writeAssets(build, "recreated");
    assertEquals(sourceSnapshot(descriptor), before);
    assertEquals(measureOutputs(io, recipe.assets).length, 3);
    assertThrows(() => prepareRecipe(recipe, io), Error, "Existing scenario");
    assertEquals(fs.readFileSync(path.join(recipe.assets, "main.js"), "utf8"), "recreated:main.js");
  });
});

Deno.test("invalid build inputs, images, user, CLI environment and ownership fail before acquisition", async () => {
  await withTree(async (descriptor, options, io) => {
    assertThrows(() => requireBuildInputs(["deno.json"]), Error, "Missing selected");
    for (const patch of [{ user: undefined }, { images: { deno: { ...image, id: "floating:tag" } } },
      { env: undefined }, { cwd: "relative" }, { preparationRoot: descriptor.sourceRoot }, { budgets: { jobMs: -1 } }]) {
      const process = fakeProcess();
      const receipt = await buildTree(descriptor, { ...options, ...patch }, { fs: io, process });
      assertEquals(receipt.status, "FAIL"); assertEquals(process.calls, []);
      assert(receipt.failures.length > 0);
    }
    assert(!fs.existsSync(options.preparationRoot));
  });
});

Deno.test("owned build joins deps then writable SQLite setup before build and measures output bytes", async () => {
  await withTree(async (descriptor, options, io) => {
    const process = fakeProcess(), receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "PASS"); assertEquals(receipt.jobs, [{ role: "deps", code: 0 }, { role: "setup", code: 0 }, { role: "build", code: 0 }]);
    assertEquals(receipt.cleanup, { remaining: [], unresolved: [], unjoined: [] });
    assert(process.calls.indexOf("remove:owned-deps") < process.calls.indexOf("create:setup"));
    assert(process.calls.indexOf("remove:owned-setup") < process.calls.indexOf("create:build"));
    const output = receipt.outputs.find(item => item.path.endsWith("/main.js"));
    assertEquals(output.sha256, sha256(Buffer.from("compiled actual bytes:main.js")));
    assertEquals(output.bytes, Buffer.byteLength("compiled actual bytes:main.js"));
    validateBuild(receipt, { sourceRoot: descriptor.sourceRoot, assets: receipt.assets, denoCache: receipt.denoCache }, io);
    assertEquals(receipt.sourceIdentity, sourceSnapshot(descriptor).sourceIdentity);
  });
});

Deno.test("deps failure prevents build and retains exit plus exact-ID cleanup", async () => {
  await withTree(async (descriptor, options, io) => {
    const process = fakeProcess({ wait() { return { code: 19 }; } });
    const receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assertEquals(receipt.jobs, [{ role: "deps", code: 19 }]);
    assert(!process.calls.includes("create:build")); assert(process.calls.includes("remove:owned-deps"));
  });
});

Deno.test("SQLite setup failure prevents build and preserves its exit and cleanup", async () => {
  await withTree(async (descriptor, options, io) => {
    const process = fakeProcess({ wait(spec) { return { code: spec.role === "setup" ? 23 : 0 }; } });
    const receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL");
    assertEquals(receipt.jobs, [{ role: "deps", code: 0 }, { role: "setup", code: 23 }]);
    assert(!process.calls.includes("create:build"));
    assert(process.calls.includes("remove:owned-setup"));
    assertEquals(receipt.cleanup, { remaining: [], unresolved: [], unjoined: [] });
  });
});

Deno.test("startup and cancellation failures still close the acquired container", async () => {
  for (const mode of ["start", "cancel"]) await withTree(async (descriptor, options, io) => {
    const controller = new AbortController();
    const process = fakeProcess({ start() {
      if (mode === "cancel") controller.abort(new Error("cancel preparation"));
      else throw new Error("start failed");
    }, wait() { throw new Error("cancelled wait"); } });
    const receipt = await buildTree(descriptor, { ...options, signal: controller.signal }, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assert(process.calls.includes("collect:owned-deps"));
    assert(process.calls.includes("remove:owned-deps")); assert(!process.calls.includes("create:build"));
  });
});

Deno.test("cancellation before preparation allocates nothing", async () => {
  await withTree(async (descriptor, options, io) => {
    const controller = new AbortController(); controller.abort(new Error("already stopped"));
    const process = fakeProcess(), receipt = await buildTree(descriptor, { ...options, signal: controller.signal }, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assertEquals(process.calls, []); assert(!fs.existsSync(options.preparationRoot));
  });
});

Deno.test("collection/removal failures and unresolved or unjoined commands prevent PASS", async () => {
  for (const mode of ["collect", "remove", "ambiguous", "unjoined"]) await withTree(async (descriptor, options, io) => {
    const hooks = mode === "collect" || mode === "remove" ? { [mode]() { throw new Error(mode + " failed"); } } : {
      create(_spec, diagnostics) {
        diagnostics.acquisitions.push({ status: "unresolved", name: "unadmitted" });
        if (mode === "unjoined") diagnostics.commands.push({ closed: false, pid: 42, args: ["create"] });
        throw new Error("ambiguous create");
      },
    };
    const process = fakeProcess(hooks), receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assert(!process.calls.includes("create:build"));
    if (mode === "remove") assertEquals(receipt.cleanup.remaining, ["owned-deps"]);
    if (mode === "collect") { assertEquals(receipt.cleanup.remaining, []); assert(receipt.failures.some(item => item.stage.startsWith("collect:"))); }
    if (["ambiguous", "unjoined"].includes(mode)) { assertEquals(receipt.cleanup.remaining, []); assertEquals(receipt.cleanup.unresolved.length, 1); }
    if (mode === "unjoined") assertEquals(receipt.cleanup.unjoined.length, 1);
  });
});

Deno.test("dirty input changes during successful jobs invalidate the build receipt", async () => {
  await withTree(async (descriptor, options, io) => {
    const before = sourceSnapshot(descriptor);
    const process = fakeProcess({ wait(spec) {
      if (spec.role === "build") { writeAssets(spec); fs.writeFileSync(path.join(descriptor.sourceRoot, "build.mjs"), "changed during job"); }
      return { code: 0 };
    } });
    const receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assertEquals(receipt.sourceIdentity, before.sourceIdentity);
    assert(receipt.failures.some(item => item.stage === "source-stability"));
    assertEquals(receipt.jobs.map(job => job.code), [0, 0, 0]);
  });
});

Deno.test("successful job exits cannot hide standalone unresolved or unjoined diagnostics", async () => {
  for (const mode of ["unresolved", "unjoined"]) await withTree(async (descriptor, options, io) => {
    const process = fakeProcess({ wait(spec, diagnostics) {
      if (spec.role === "build") {
        writeAssets(spec);
        if (mode === "unresolved") diagnostics.acquisitions.push({ status: "unresolved", name: "ambiguous-extra" });
        else diagnostics.commands.push({ closed: false, pid: 43, args: ["logs"] });
      }
      return { code: 0 };
    } });
    const receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assertEquals(receipt.jobs.map(job => job.code), [0, 0, 0]);
    assertEquals(receipt.failures, []); assertEquals(receipt.cleanup[mode].length, 1);
  });
});

Deno.test("candidate and explicit baseline builds retain independent descriptors, roots and caches", async () => {
  await withTree(async (candidate, candidateOptions, candidateIO) => {
    await withTree(async (baseline, baselineOptions, baselineIO) => {
      fs.writeFileSync(path.join(baseline.sourceRoot, "client-solid/main.tsx"), "explicit baseline bytes");
      const current = await buildTree(candidate, candidateOptions, { fs: candidateIO, process: fakeProcess() });
      const old = await buildTree(baseline, { ...baselineOptions, identity: "unique-baseline" }, { fs: baselineIO, process: fakeProcess() });
      assertEquals([current.status, old.status], ["PASS", "PASS"]);
      assertEquals(current.sourceRoot, candidate.sourceRoot); assertEquals(old.sourceRoot, baseline.sourceRoot);
      assertNotEquals(current.sourceIdentity, old.sourceIdentity); assertNotEquals(current.assets, old.assets);
      assertNotEquals(current.denoCache, old.denoCache);
    });
  });
});

Deno.test("zero job exits cannot substitute for missing output files", async () => {
  await withTree(async (descriptor, options, io) => {
    const process = fakeProcess({ wait(spec) {
      if (spec.role === "build") { writeAssets(spec); fs.unlinkSync(path.join(resolveContainerPath(spec.mounts, "/work/runtime/build/client-solid-dist"), "main.js")); }
      return { code: 0 };
    } });
    const receipt = await buildTree(descriptor, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assert(receipt.failures.some(item => item.message.includes("Missing client output")));
  });
});

Deno.test("capability observation checks native WebSocket, Node and executable discovery without launch", () => {
  const accesses = [];
  const ports = { version: "22.10.0", WebSocket: function NativeSocket() {}, chromiumBin() { return "/image/chrome"; },
    fs: { statSync() { return { isFile() { return true; } }; }, accessSync(file, mode) { accesses.push([file, mode]); } } };
  assertEquals(observeCapabilities(ports).status, "PASS");
  assertEquals(accesses, [["/image/chrome", fs.constants.X_OK]]);
  assertEquals(observeCapabilities({ ...ports, WebSocket: undefined }).status, "FAIL");
  assertEquals(observeCapabilities({ ...ports, version: "20.1.0" }).status, "FAIL");
  const missing = observeCapabilities({ ...ports, chromiumBin() { throw new Error("missing Chromium"); } });
  assertEquals(missing.chromium.executable, false); assertEquals(missing.status, "FAIL");
  const denied = observeCapabilities({ ...ports, fs: { ...ports.fs, accessSync() { throw new Error("not executable"); } } });
  assertEquals(denied.chromium.path, "/image/chrome"); assertEquals(denied.chromium.executable, false); assertEquals(denied.status, "FAIL");
});

Deno.test("capability CLI writes only its explicit exclusive JSON target and reports failed primitives", async () => {
  await withTree((_descriptor, _options, _io, root) => {
    const output = path.join(root, "observed.json"), ports = { version: "20.0.0", WebSocket: undefined, chromiumBin() { throw new Error("missing"); } };
    assertEquals(capabilityMain([output], ports), 1);
    const original = fs.readFileSync(output, "utf8");
    assertEquals(JSON.parse(original).status, "FAIL");
    assertThrows(() => capabilityMain([output], ports), Error, "EEXIST");
    assertEquals(fs.readFileSync(output, "utf8"), original);
    assertThrows(() => capabilityMain([], ports), Error, "One absolute");
    assertThrows(() => capabilityMain(["relative"], ports), Error, "One absolute");
  });
});

Deno.test("capability owner reads actual exact-image evidence after wait and release", async () => {
  await withTree(async (descriptor, options, io) => {
    const recipe = materializeCapability(descriptor.sourceRoot, options, io), spec = recipe.specs[0];
    assertEquals(spec.image, browser.id); assertEquals(spec.entrypoint, "node");
    assertEquals(spec.args, ["/work/tests/e2e/qualification-capabilities.cjs", "/work/evidence/capability.json"]);
    const process = fakeProcess(), reads = [];
    const observingIO = { ...io, openSync(file, flags) {
      if (file.endsWith("capability.json")) { reads.push(file); assert(process.calls.includes("remove:owned-capability")); }
      return io.openSync(file, flags);
    } };
    const receipt = await probeBrowserImage(descriptor.sourceRoot, options, { fs: observingIO, process });
    assertEquals(receipt.status, "PASS"); assertEquals(reads, [recipe.output]);
    assertEquals(receipt.imageId, browser.id); assertEquals(receipt.nodeMajor, 22);
    validateCapability(receipt, browser.id, 22);
  });
});

Deno.test("capability owner refuses absent, malformed and failed evidence despite zero exit", async () => {
  for (const mode of ["missing", "malformed", "old", "no-websocket", "nonexecutable"]) await withTree(async (descriptor, options, io) => {
    const process = fakeProcess({ wait(spec) {
      const observed = observedCapability();
      if (mode === "old") observed.nodeMajor = 20;
      if (mode === "no-websocket") observed.webSocket = false;
      if (mode === "nonexecutable") observed.chromium.executable = false;
      if (mode !== "missing") fs.writeFileSync(resolveContainerPath(spec.mounts, spec.args[1]), mode === "malformed" ? "not JSON" : JSON.stringify(observed));
      return { code: 0 };
    } });
    const receipt = await probeBrowserImage(descriptor.sourceRoot, options, { fs: io, process });
    assertEquals(receipt.status, "FAIL"); assertEquals(receipt.imageId, browser.id);
    assert(process.calls.includes("remove:owned-capability"));
  });
});

Deno.test("existing caller cache retains bytes and permissions through successful and failed preparation", async () => {
  for (const fail of [false, true]) await withTree(async (descriptor, options, io, root) => {
    const denoCache = path.join(root, "caller-cache");
    fs.mkdirSync(denoCache, { mode: 0o750 }); fs.writeFileSync(path.join(denoCache, "retained"), "caller bytes");
    const mode = fs.statSync(denoCache).mode, before = sourceSnapshot(descriptor);
    const process = fakeProcess({ wait(spec) {
      assertEquals(resolveContainerPath(spec.mounts, spec.env.DENO_DIR), denoCache);
      fs.writeFileSync(path.join(denoCache, "populated"), spec.role);
      if (fail) return { code: 19 };
      if (spec.role === "build") writeAssets(spec);
      return { code: 0 };
    } });
    const receipt = await buildTree(descriptor, { ...options, denoCache }, { fs: io, process });
    assertEquals(receipt.status, fail ? "FAIL" : "PASS");
    assertEquals(receipt.denoCache, denoCache); assertEquals(receipt.denoCacheOwnership, "caller");
    assertEquals(fs.readFileSync(path.join(denoCache, "retained"), "utf8"), "caller bytes");
    assertEquals(fs.statSync(denoCache).mode, mode); assert(fs.existsSync(path.join(denoCache, "populated")));
    assertEquals(sourceSnapshot(descriptor), before);
    assertEquals(receipt.cleanup.remaining, []);
  });
});

Deno.test("missing caller cache validates disk before creation and excluded source cache stays reusable", async () => {
  await withTree((descriptor, options, io) => {
    const denoCache = path.join(descriptor.sourceRoot, "tests/.tmp-deno/nested"), events = [];
    const observing = { ...io, statfsSync(filename, flags) { events.push("disk:" + filename); return io.statfsSync(filename, flags); },
      mkdirSync(filename, flags) { events.push("mkdir:" + filename); return io.mkdirSync(filename, flags); } };
    const recipe = materializeBuild(descriptor, { ...options, denoCache }, observing);
    assertEquals(recipe.denoCacheOwnership, "caller"); assert(!fs.existsSync(denoCache));
    assertEquals(inspectCallerCache(denoCache, io).existing, path.join(descriptor.sourceRoot, "tests"));
    prepareRecipe(recipe, observing);
    assert(fs.statSync(denoCache).isDirectory());
    assert(events.indexOf("disk:" + path.join(descriptor.sourceRoot, "tests")) < events.indexOf("mkdir:" + denoCache));
    assertEquals(fs.readdirSync(denoCache), []); // placeholders must be in the owned view
    assert(fs.statSync(path.join(recipe.layout.directories.view, ".deno")).isDirectory());
    fs.writeFileSync(path.join(denoCache, "retained"), "prior dependency");
    prepareCallerCache(recipe.externalWritable[0], io);
    assertEquals(fs.readFileSync(path.join(denoCache, "retained"), "utf8"), "prior dependency");
  });
});

Deno.test("caller cache rejects overlaps, symlinks, files and RAM-backed parents without acquisition", async () => {
  await withTree(async (descriptor, options, io, root) => {
    fs.writeFileSync(path.join(root, "file-cache"), "retained");
    fs.symlinkSync(root, path.join(root, "link-cache"));
    for (const denoCache of [descriptor.sourceRoot, path.join(descriptor.sourceRoot, "src/cache"), path.join(descriptor.sourceRoot, "tests/fixtures/cache"),
      options.preparationRoot, path.join(options.preparationRoot, "child"), root, path.join(root, "file-cache"), path.join(root, "link-cache/nested"),
      path.join(root, "run/cache")]) {
      const process = fakeProcess();
      const result = await buildTree(descriptor, { ...options, denoCache, runRoot: path.join(root, "run") }, { fs: io, process });
      assertEquals(result.status, "FAIL"); assertEquals(process.calls, []); assert(!fs.existsSync(options.preparationRoot));
    }
    const cache = path.join(root, "new/cache");
    assertThrows(() => materializeBuild(descriptor, { ...options, denoCache: cache }, { ...io, statfsSync() { return { type: 0x01021994n }; } }), Error, "RAM-backed");
    assert(!fs.existsSync(path.join(root, "new")));
    assertEquals(fs.readFileSync(path.join(root, "file-cache"), "utf8"), "retained");
    const recipe = materializeBuild(descriptor, { ...options, denoCache: cache }, io);
    fs.symlinkSync(root, path.join(root, "new"));
    assertThrows(() => prepareRecipe(recipe, io), Error, "Symlink");
    assert(!fs.existsSync(path.join(root, "cache")));
  });
});

Deno.test("default builds own caches and capability preparation never inherits caller cache", async () => {
  await withTree(async (descriptor, options, io, root) => {
    const recipe = materializeBuild(descriptor, options, io);
    assertEquals(recipe.denoCacheOwnership, "run"); assertEquals(recipe.externalWritable, []);
    const denoCache = path.join(root, "must-not-create");
    const capability = materializeCapability(descriptor.sourceRoot, { ...options, denoCache }, io);
    assertEquals(capability.mounts.find(mount => mount.target === "/work/.deno").source, path.join(options.preparationRoot, "deno-cache"));
    const receipt = await probeBrowserImage(descriptor.sourceRoot, { ...options, denoCache }, { fs: io, process: fakeProcess() });
    assertEquals(receipt.status, "PASS"); assert(!fs.existsSync(denoCache));
  });
});
