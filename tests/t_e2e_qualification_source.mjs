import { assert, assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
const require = createRequire(import.meta.url);
const { readArtifact, deliveryDescriptor, gitFiles, sourceCoverage, discoverSource, unchangedSource } = require("./e2e/qualification-source.cjs");
const { sourceSnapshot, credentialPart, sourcePartExcluded } = require("./e2e/qualification-build.cjs");
const { sha256 } = require("./e2e/qualification-prerequisites.cjs");

async function withSource(run) {
  const root = await Deno.makeTempDir({ prefix: "qualification-source-" });
  const sourceRoot = path.join(root, "source"), logs = path.join(root, "logs");
  try {
    fs.mkdirSync(path.join(sourceRoot, "src"), { recursive: true });
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(sourceRoot, "src/main.mjs"), "original source");
    fs.writeFileSync(path.join(sourceRoot, "deno.json"), "{}");
    const files = ["deno.json", "src/main.mjs"];
    const options = { sourceRoot, logDir: logs, identity: "source-before", cwd: sourceRoot, env: { PATH: "/usr/bin" } };
    await run(options, files, root);
  } finally { await Deno.remove(root, { recursive: true }); }
}

function manifestFor(options, files) {
  const measured = sourceSnapshot({ sourceRoot: options.sourceRoot, files });
  return { version: 1, sourceIdentity: measured.sourceIdentity, sourceManifest: measured.sourceManifest };
}

function manifestOptions(options, files, root) {
  const sourceManifest = path.join(root, "delivery.json");
  fs.writeFileSync(sourceManifest, JSON.stringify(manifestFor(options, files)));
  return { ...options, sourceManifest };
}

function gitCommand(list, calls) {
  return async function command(spec) {
    calls.push(spec);
    fs.writeFileSync(spec.stdout, list.join("\0") + "\0", { flag: "wx" });
    fs.writeFileSync(spec.stderr, "", { flag: "wx" });
    return { ...spec, code: 0, closed: true };
  };
}

Deno.test("git discovery measures dirty additions and deletions rather than HEAD", async () => {
  await withSource(async (options, files) => {
    fs.mkdirSync(path.join(options.sourceRoot, ".git"));
    fs.writeFileSync(path.join(options.sourceRoot, ".envrc"), "NEVER READ");
    const calls = [], command = gitCommand([...files, "deleted.mjs", ".envrc", ...files], calls);
    const before = await discoverSource(options, { command });
    assertEquals(before.status, "PASS");
    assertEquals(before.files, files);
    assertEquals(calls[0].args, ["-C", options.sourceRoot, "ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"]);
    assertEquals(calls[0].cwd, options.cwd);
    assertEquals(calls[0].env, options.env);
    fs.writeFileSync(path.join(options.sourceRoot, "src/main.mjs"), "dirty source");
    fs.writeFileSync(path.join(options.sourceRoot, "src/added.mjs"), "added");
    fs.unlinkSync(path.join(options.sourceRoot, "deno.json"));
    const after = await discoverSource({ ...options, identity: "source-after" }, { command: gitCommand([...files, "src/added.mjs"], calls) });
    assertEquals(after.status, "PASS");
    assertEquals(after.files, ["src/added.mjs", "src/main.mjs"]);
    assertNotEquals(before.sourceIdentity, after.sourceIdentity);
    assertEquals(unchangedSource(before, after), false);
    assertEquals(unchangedSource(before, before), true);
    assert(!JSON.stringify(after).includes("dirty source"));
  });
});

Deno.test("plain delivery requires an explicit verified manifest and ignores its claimed root", async () => {
  await withSource(async (options, files, root) => {
    const missing = await discoverSource(options, { command() { throw new Error("must not spawn"); } });
    assertEquals(missing.status, "BLOCKED");
    const input = manifestOptions(options, files, root);
    const manifest = { ...manifestFor(options, files), sourceRoot: "/untrusted" };
    fs.writeFileSync(input.sourceManifest, JSON.stringify(manifest));
    const result = await discoverSource(input);
    assertEquals(result.status, "PASS");
    assertEquals(result.sourceRoot, options.sourceRoot);
    fs.writeFileSync(path.join(options.sourceRoot, "src/main.mjs"), "different");
    assertEquals((await discoverSource(input)).status, "BLOCKED");
  });
});

Deno.test("delivery validates full list, hash and sizes before reading source", () => {
  const records = [{ path: "good.mjs", bytes: 1, sha256: "a".repeat(64) }];
  const value = { version: 1, sourceManifest: records, sourceIdentity: sha256(JSON.stringify(records)) };
  assertEquals(deliveryDescriptor(value).files, ["good.mjs"]);
  assertThrows(() => deliveryDescriptor({ ...value, sourceIdentity: "b".repeat(64) }), Error, "identity mismatch");
  for (const bytes of [-1, 1.2, null]) assertThrows(() => deliveryDescriptor({ ...value, sourceManifest: [{ ...records[0], bytes }] }));
  assertThrows(() => deliveryDescriptor({ ...value, sourceManifest: [...records, { path: ".envrc", bytes: 0, sha256: "a".repeat(64) }] }), Error, "Excluded");
  assertThrows(() => gitFiles("not-nul-terminated", "/source"), Error, "NUL");
});

Deno.test("omitted visible files and nested credentials fail before opening any source bytes", async () => {
  await withSource(async (options, files, root) => {
    const input = manifestOptions(options, files, root), reads = [];
    const io = { ...fs, readFileSync(file, ...args) { reads.push(file); return fs.readFileSync(file, ...args); } };
    fs.writeFileSync(path.join(options.sourceRoot, "src/ignored-module.mjs"), "unidentified module");
    let result = await discoverSource(input, { fs: io });
    assertEquals(result.status, "BLOCKED");
    assert(result.failures[0].message.includes("Unidentified visible source"));
    assertEquals(reads, [input.sourceManifest]);
    fs.unlinkSync(path.join(options.sourceRoot, "src/ignored-module.mjs"));
    fs.writeFileSync(path.join(options.sourceRoot, "src/.envrc"), "private");
    reads.length = 0;
    result = await discoverSource(input, { fs: io });
    assertEquals(result.status, "BLOCKED");
    assertEquals(reads, [input.sourceManifest]);
    assertThrows(() => sourceCoverage(options.sourceRoot, files), Error, "Excluded visible source");
  });
});

Deno.test("split-point generated outputs are excluded but maximal-bind outputs and symlinks are rejected", async () => {
  await withSource(async (options, files) => {
    fs.mkdirSync(path.join(options.sourceRoot, "runtime"));
    fs.writeFileSync(path.join(options.sourceRoot, "runtime/output"), "output");
    assert(sourceCoverage(options.sourceRoot, files).length > 0);
    fs.symlinkSync("main.mjs", path.join(options.sourceRoot, "src/link.mjs"));
    assertThrows(() => sourceCoverage(options.sourceRoot, files), Error, "Unsupported visible source");
    fs.unlinkSync(path.join(options.sourceRoot, "src/link.mjs"));
    fs.mkdirSync(path.join(options.sourceRoot, "src/node_modules"));
    assertThrows(() => sourceCoverage(options.sourceRoot, files), Error, "Excluded visible source");
  });
});

Deno.test("source command failure and interruption retain command ownership receipts", async () => {
  await withSource(async options => {
    fs.mkdirSync(path.join(options.sourceRoot, ".git"));
    const controller = new AbortController();
    const result = { code: null, closed: false, error: "unjoined" };
    const observed = await discoverSource({ ...options, signal: controller.signal }, { command() {
      controller.abort(new Error("interrupted"));
      throw Object.assign(new Error("cancelled command"), { result });
    } });
    assertEquals(observed.status, "BLOCKED");
    assertEquals(observed.commands, [result]);
  });
});

Deno.test("shared credential classification also protects explicit input artifacts", () => {
  let opened = false;
  const io = { readFileSync() { opened = true; }, lstatSync() { opened = true; } };
  for (const name of [".envrc", ".envrc.bak", ".env.local", ".npmrc", ".ssh"]) {
    assert(credentialPart(name)); assert(sourcePartExcluded(name));
    assertThrows(() => readArtifact("/source/" + name, io), Error, "Credential");
  }
  assert(!credentialPart("runtime")); assert(sourcePartExcluded("runtime"));
  assertEquals(opened, false);
});
