import { assert, assertEquals, assertThrows, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
const { validateQualification, validateImageInspection, verifyReceiptFiles, qualificationResultMain } = require("../dev/qualification-result.cjs");
const registry = require("./e2e/registry.cjs");
const cases = registry.selectScenarios({ group: "automated" }).selected;
const imageId = "sha256:" + "a".repeat(64), revision = "b".repeat(40), sourceIdentity = "c".repeat(64);
const expected = { imageId, revision, sourceIdentity, summaryPath: "/evidence/browser/summary.json" };
const root = new URL("../", import.meta.url).pathname.replace(/\/$/, "");

function summaryFixture() {
  const images = { engine: { id: imageId, revision } };
  return { complete: true, group: "automated", status: "PARTIAL", exitCode: 0, interrupted: false, failures: [], images,
    selected: cases.map(item => item.id), sources: [{ status: "PASS", sourceIdentity }],
    preparations: ["candidate-source", "candidate-build", "candidate-source-after", "capability", "images"].map((kind, index) => ({ kind,
      ...(kind === "images" ? { images, blocked: [] } : { status: "PASS", sourceIdentity, failures: [] }), receiptPath: `receipts/preparation-${index + 1}.json` })),
    receipts: cases.map((item, index) => ({ id: item.id, mode: item.mode, status: item.partial ? "PARTIAL" : "PASS",
      failures: [], sourceIdentity, baselineIdentity: null, images, receiptPath: `receipts/scenario-${index + 1}.json` })) };
}

Deno.test("image qualification: accepts complete registry including declared partial variants", () => {
  const summary = summaryFixture();
  assert(summary.receipts.some(item => item.status === "PARTIAL"));
  assertEquals(validateQualification(summary, expected), { revision, imageId, sourceIdentity, summary: expected.summaryPath });
});

Deno.test("image qualification: rejects incomplete, duplicate, failed, blocked and undeclared partial results", () => {
  for (const change of [
    s => s.complete = false, s => s.failures.push("failed"), s => s.interrupted = true, s => s.exitCode = 1,
    s => s.selected.pop(), s => s.selected.reverse(), s => s.receipts.pop(), s => s.receipts.push(s.receipts[0]),
    s => s.receipts[1] = s.receipts[0], s => s.receipts[0].status = "FAIL", s => s.receipts[0].status = "BLOCKED",
    s => s.receipts[cases.findIndex(item => !item.partial)].status = "PARTIAL", s => s.receipts[0].mode = "other",
    s => s.receipts[0].failures.push("failure"), s => s.receipts[0].blocked = ["blocked"],
    s => delete s.receipts[0].receiptPath, s => s.receipts[1].receiptPath = s.receipts[0].receiptPath,
  ]) {
    const summary = summaryFixture(); change(summary);
    assertThrows(() => validateQualification(summary, expected));
  }
});

Deno.test("image qualification: rejects image, revision and source drift at every receipt layer", () => {
  for (const change of [
    s => s.images.engine.id = "sha256:" + "d".repeat(64), s => s.images.engine.revision = "other",
    s => s.receipts[0].images = { engine: { id: "other", revision } },
    s => s.receipts[0].images = { engine: { id: imageId, revision: "other" } },
    s => s.receipts[0].sourceIdentity = "other", s => s.receipts[0].baselineIdentity = sourceIdentity,
    s => s.sources[0].sourceIdentity = "other", s => s.sources = [],
    ...[0, 1, 2].map(index => s => s.preparations[index].sourceIdentity = "other"),
    s => s.preparations.pop(), s => s.preparations.push(s.preparations[0]),
  ]) {
    const summary = summaryFixture(); change(summary);
    assertThrows(() => validateQualification(summary, expected));
  }
});

Deno.test("image qualification: inspect validates the built ID and configured revision", () => {
  const inspected = [{ Id: imageId, RepoDigests: [], Config: { Env: [`KOZMOZOO_REVISION=${revision}`] } }];
  assertEquals(validateImageInspection(inspected, imageId, revision).id, imageId);
  assertThrows(() => validateImageInspection(inspected, "sha256:" + "d".repeat(64), revision));
  assertThrows(() => validateImageInspection(inspected, imageId, "other"));
  assertThrows(() => validateImageInspection([], imageId, revision));
});

Deno.test("image qualification: receipt files must exist and exactly match summary", () => {
  const summary = summaryFixture();
  const stored = new Map(summary.receipts.map(item => [path.join("/evidence/browser", item.receiptPath), JSON.stringify(item)]));
  for (const { receiptPath, ...item } of summary.preparations) stored.set(path.join("/evidence/browser", receiptPath), JSON.stringify(item));
  const io = { readFileSync(filename) { if (!stored.has(filename)) throw new Error("missing"); return stored.get(filename); } };
  verifyReceiptFiles(summary, expected.summaryPath, io);
  stored.set("/evidence/browser/" + summary.receipts[0].receiptPath, "{}");
  assertThrows(() => verifyReceiptFiles(summary, expected.summaryPath, io), Error, "differs");
  stored.delete("/evidence/browser/" + summary.receipts[0].receiptPath);
  assertThrows(() => verifyReceiptFiles(summary, expected.summaryPath, io), Error, "missing");
});

Deno.test("image qualification: CLI rejects unsupported commands", async () => {
  await assertRejects(() => qualificationResultMain([]), Error, "Usage:");
});

Deno.test("image qualification: source CLI measures build input and preserves existing receipts", async () => {
  const directory = await Deno.makeTempDir({ prefix: "kz-image-source-" });
  try {
    const source = path.join(directory, "source"), bin = path.join(directory, "bin"), output = path.join(directory, "source.json");
    await Deno.mkdir(source); await Deno.mkdir(path.join(source, ".git")); await Deno.mkdir(bin);
    await Deno.writeTextFile(path.join(source, "entry.mjs"), "export const value = 1;\n");
    await Deno.writeTextFile(path.join(bin, "git"), "#!/bin/sh\nprintf 'entry.mjs\\0'\n");
    await Deno.chmod(path.join(bin, "git"), 0o755);
    const command = () => new Deno.Command(Deno.execPath(), {
      args: ["run", "--frozen", "--cached-only", "--allow-all", path.join(root, "dev/qualification-result.cjs"), "source", source, output],
      env: { PATH: bin + ":" + Deno.env.get("PATH") }, stdout: "piped", stderr: "piped",
    }).output();
    const first = await command();
    assertEquals(first.code, 0, new TextDecoder().decode(first.stderr));
    const text = await Deno.readTextFile(output), receipt = JSON.parse(text);
    assertEquals(receipt.status, "PASS"); assertEquals(receipt.files, ["entry.mjs"]);
    assert(/^[a-f0-9]{64}$/.test(receipt.sourceIdentity));
    assert((await command()).code !== 0);
    assertEquals(await Deno.readTextFile(output), text);
  } finally { await Deno.remove(directory, { recursive: true }); }
});

Deno.test("image qualification: preparation receipts cannot be missing, duplicate or failed", () => {
  for (const change of [s => delete s.preparations, s => delete s.preparations[0].receiptPath,
    s => s.preparations[1].receiptPath = s.preparations[0].receiptPath,
    s => s.preparations[0].status = "FAIL", s => s.preparations[0].failures.push("failed")]) {
    const summary = summaryFixture(); change(summary);
    assertThrows(() => validateQualification(summary, expected));
  }
});

async function shellHarness(mode, run) {
  const directory = await Deno.makeTempDir({ prefix: "kz-image-qualification-" });
  const bin = path.join(directory, "bin"), evidence = path.join(directory, "evidence"), events = path.join(directory, "events");
  const source = path.join(directory, "source"), shell = path.join(source, "dev/qualify-image.sh");
  try {
    await Deno.mkdir(bin);
    await Deno.mkdir(path.join(source, "dev"), { recursive: true });
    await Deno.copyFile(path.join(root, "dev/qualify-image.sh"), shell);
    await Deno.writeTextFile(path.join(directory, "fixture.json"), JSON.stringify(summaryFixture()));
    // All external processes are injected, but bash and the result CLI are real.
    await Deno.writeTextFile(path.join(bin, "docker"), `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "$EVENTS"
if [[ "$1" == buildx ]]; then
  [[ "$MODE" != build-fail ]] || exit 17
  while [[ "$1" != --iidfile ]]; do shift; done
  printf '%s\\n' "$IMAGE_ID" > "$2"
elif [[ "$1 $2" == 'image inspect' ]]; then
  printf '[{"Id":"%s","RepoDigests":[],"Config":{"Env":["KOZMOZOO_REVISION=%s"]}}]\\n' "$IMAGE_ID" "$REVISION"
elif [[ "$1" != pull ]]; then exit 99
fi
`);
    await Deno.writeTextFile(path.join(bin, "node"), `#!/usr/bin/env bash
exec "$DENO_EXEC" run --frozen --cached-only --allow-all "$BRIDGE" "$@"
`);
    const bridge = path.join(directory, "bridge.mjs");
    await Deno.writeTextFile(bridge, `import { createRequire } from "node:module";
const [filename, ...args] = Deno.args;
const mode = Deno.env.get("MODE"), events = Deno.env.get("EVENTS");
await Deno.writeTextFile(events, "node " + args.join(" ") + "\\n", { append: true });
if (filename.endsWith("/qualify.cjs")) {
  if (mode === "browser-fail") Deno.exit(23);
  const root = args[args.indexOf("--run-root") + 1];
  await Deno.mkdir(root + "/receipts", { recursive: true });
  if (mode === "missing-summary") Deno.exit(0);
  const summary = JSON.parse(await Deno.readTextFile(Deno.env.get("FIXTURE")));
  if (mode === "mismatch") summary.images.engine.id = "sha256:" + "d".repeat(64);
  for (const receipt of summary.receipts) {
    if (mode === "missing-receipt") break;
    await Deno.writeTextFile(root + "/" + receipt.receiptPath, JSON.stringify(receipt));
  }
  for (const { receiptPath, ...receipt } of summary.preparations) {
    await Deno.writeTextFile(root + "/" + receiptPath, JSON.stringify(receipt));
  }
  await Deno.writeTextFile(root + "/summary.json", JSON.stringify(summary));
} else if (args[0] === "source") {
  await Deno.writeTextFile(args[2], JSON.stringify({ status: "PASS", sourceIdentity: "${sourceIdentity}" }));
} else {
  try {
    const result = await createRequire(import.meta.url)(Deno.env.get("RESULT_CLI")).qualificationResultMain(args);
    if (result) console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); Deno.exit(1); }
}
`);
    await Deno.chmod(path.join(bin, "docker"), 0o755);
    await Deno.chmod(path.join(bin, "node"), 0o755);
    const output = await new Deno.Command("bash", { args: [shell, "kosmozoo:unit", revision, evidence, "192.0.2.1"],
      env: { PATH: bin + ":" + Deno.env.get("PATH"), DENO_EXEC: Deno.execPath(), BRIDGE: bridge, MODE: mode, EVENTS: events,
        RESULT_CLI: path.join(root, "dev/qualification-result.cjs"),
        FIXTURE: path.join(directory, "fixture.json"), IMAGE_ID: imageId, REVISION: revision, IMAGE_LABELS: "org.opencontainers.image.title=Kosmozoo" },
      stdout: "piped", stderr: "piped" }).output();
    await run({ output, events: await Deno.readTextFile(events), evidence });
  } finally { await Deno.remove(directory, { recursive: true }); }
}

Deno.test("image qualification: real shell preserves build failure and never starts browser", async () => {
  await shellHarness("build-fail", ({ output, events }) => {
    assertEquals(output.code, 17); assert(!events.includes("--group")); assert(!events.includes("docker pull"));
  });
});

for (const mode of ["browser-fail", "missing-summary", "missing-receipt", "mismatch"]) {
  Deno.test("image qualification: real shell refuses " + mode, async () => {
    await shellHarness(mode, async ({ output, events, evidence }) => {
      assert(output.code !== 0); assertEquals(events.split("docker buildx").length - 1, 1);
      assert(!events.includes("docker push"));
      await assertRejects(() => Deno.stat(evidence + "/qualification.json"), Deno.errors.NotFound);
    });
  });
}

Deno.test("image qualification: real shell builds once, qualifies immutable ID and emits verified receipt", async () => {
  await shellHarness("success", async ({ output, events, evidence }) => {
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
    const receipt = JSON.parse(await Deno.readTextFile(evidence + "/qualification.json"));
    assertEquals(receipt, { revision, imageId, sourceIdentity, summary: evidence + "/browser/summary.json" });
    assertEquals(events.split("docker buildx").length - 1, 1);
    assert(events.includes("--load --platform linux/amd64"));
    assert(events.includes("--label org.opencontainers.image.title=Kosmozoo"));
    assert(events.includes("--engine-image " + imageId + " --engine-revision " + revision));
    assert(events.indexOf("docker buildx") < events.indexOf("docker image inspect"));
    assert(events.indexOf("docker pull") < events.indexOf("--group automated"));
    assert(events.indexOf("--group automated") < events.indexOf("node verify"));
    assert(!events.includes("docker push"));
  });
});

Deno.test("image qualification: workflows qualify before login/publication and retain failure evidence", async () => {
  for (const file of ["ci.yml", "docker.yml"]) {
    const workflow = await Deno.readTextFile(path.join(root, ".github/workflows", file));
    assert(workflow.includes("bash dev/qualify-image.sh"));
    assert(workflow.includes("node-version: '22'"));
    assert(workflow.includes("hostname -I"));
    assert(workflow.includes("if: always()"));
    assert(workflow.includes("if-no-files-found: error"));
    assert(!workflow.includes("build-push-action"));
    if (file === "docker.yml") {
      assert(workflow.includes("- name: Publish qualified image\n        shell: bash"));
      assert(workflow.indexOf("bash dev/qualify-image.sh") < workflow.indexOf("docker/login-action"));
      assert(workflow.indexOf("docker/login-action") < workflow.indexOf('docker tag "$image_id"'));
      assert(workflow.indexOf("qualification-result.cjs inspect") < workflow.indexOf('docker tag "$image_id"'));
      assert(workflow.includes("IMAGE_TAGS: ${{ steps.meta.outputs.tags }}"));
      assert(workflow.includes("needs: [order, image]"));
      assert(!workflow.includes('run: ${{ inputs.tag }}'));
    }
  }
  const dockerfile = await Deno.readTextFile(path.join(root, "Dockerfile"));
  assert(dockerfile.includes("deno test --frozen --cached-only --allow-all tests/t_*.mjs"));
  assert(dockerfile.indexOf("build.mjs \\") < dockerfile.indexOf("deno test"));
  assert(dockerfile.indexOf("deno test") < dockerfile.indexOf("FROM system AS runtime"));
  const builderBeforeTests = dockerfile.slice(dockerfile.indexOf("FROM system AS builder\n"), dockerfile.indexOf("deno test"));
  assert(builderBeforeTests.split("\n").some(line => line.startsWith("COPY ") &&
    line.trim().split(/\s+/).slice(1, -1).includes("packaging/linux/resources/provenance.json")),
    "The Docker builder must copy packaging/linux/resources/provenance.json before deno test");
});
