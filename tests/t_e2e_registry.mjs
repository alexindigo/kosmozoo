import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const registry = createRequire(import.meta.url)("./e2e/registry.cjs");
const { fileRoles, scenarioModes, resolveProfile, selectScenarios, parseSelectors, missingInputs,
  readInventory, literalReferences, reachableImports, validateRegistry } = registry;
const root = fileURLToPath(new URL("./e2e/", import.meta.url));

Deno.test("browser inventory accounts for 172 originals and every new source with actual caller references", () => {
  const source = readInventory(root), roles = fileRoles();
  assertEquals(validateRegistry(source), []);
  const additions = ["settings-mutation-failures.cjs", "history-detail-freshness.cjs", "run-transport.cjs", "registry.cjs", "qualification-cases.cjs", "qualification-stack.cjs", "qualification-profile.cjs", "qualification-process.cjs", "qualification-materialize.cjs", "qualification-prerequisites.cjs", "qualification-build.cjs", "qualification-capabilities.cjs", "qualification-source.cjs", "qualify.cjs", "qualification-compat.cjs"];
  const qualificationHelpers = ["capability-frame-gate.cjs", "clear-errors-expectations.cjs", "name-paint.cjs", "ordered-fixture.cjs", "resource-readiness.cjs", "disabled-controls.cjs", "entry-read-helpers.cjs", "run-result.cjs", "failure-report.cjs", "scale-navigation.cjs", "presented-frame.cjs", "pointer-trace.cjs", "paused-request-gate.cjs", "rail-motion.cjs"];
  additions.push(...qualificationHelpers, "feed-readiness.cjs", "timer-gate.cjs");
  for (const file of qualificationHelpers) assertEquals(roles.find(item => item.file === file).roles, ["helper"]);
  const releaseStack = ["archive-zip-feed.cjs", "archive-zip-fake.mjs", "../helpers/zip.mjs"];
  additions.push("video-fixture.cjs", "background-entry.cjs");
  assertEquals(roles.filter(item => !additions.includes(item.file) && !releaseStack.includes(item.file)).length, 172);
  assertEquals(Object.keys(source).sort(), roles.map(item => item.file).sort());
  assertEquals(roles.find(item => item.file === "archive-zip-fake.mjs").roles, ["service"]);
  assertEquals(roles.find(item => item.file === "../helpers/zip.mjs").callers, ["archive-zip-fake.mjs", "archive-zip-feed.cjs"]);
  assertEquals(roles.find(item => item.file === "source-traffic.cjs").roles.sort(), ["helper", "imported"]);
  assertEquals(roles.find(item => item.file === "video-fixture.cjs").roles, ["helper"]);
  assertEquals(roles.find(item => item.file === "background-entry.cjs").roles, ["helper"]);
  assertEquals(roles.find(item => item.file === "run-transport.cjs").roles, ["helper"]);
  assertEquals(roles.find(item => item.file === "qualification-source.cjs").roles, ["helper"]);
  assertEquals(roles.find(item => item.file === "qualify.cjs").roles, ["launcher"]);
  assertEquals(roles.find(item => item.file === "qualification-compat.cjs").roles, ["launcher"]);
  assertEquals(roles.find(item => item.file === "metadata-scale-sources.mjs").roles.sort(), ["helper", "service"]);
});

Deno.test("inventory rejects a new unregistered entry, a deleted caller and changed import wiring", () => {
  const source = readInventory(root);
  assert(validateRegistry({ ...source, "new-entry.cjs": "main();" }).includes("Unregistered source: new-entry.cjs"));
  const withoutZip = { ...source }; delete withoutZip["../helpers/zip.mjs"];
  assert(validateRegistry(withoutZip).includes("Missing source: ../helpers/zip.mjs"));
  const removed = { ...source }; delete removed["variations.e2e.cjs"];
  assert(validateRegistry(removed).some(error => error.startsWith("Missing caller variations.e2e.cjs")));
  const changed = { ...source, "variations.e2e.cjs": source["variations.e2e.cjs"].replaceAll("./variations-session.cjs", "./not-session.cjs") };
  assert(validateRegistry(changed).includes("Missing literal reference variations.e2e.cjs -> variations-session.cjs"));
  assert(validateRegistry({ ...source, "registry.cjs": source["registry.cjs"] + "\nrequire('./variations-session.cjs');" })
    .includes("Unregistered caller registry.cjs -> variations-session.cjs"));
});

Deno.test("inventory detects duplicate IDs, missing profiles, unsupported commands and uncovered imports", () => {
  const source = readInventory(root), cases = scenarioModes();
  assert(validateRegistry(source, { cases: [...cases, cases[0]] }).includes(`Duplicate scenario: ${cases[0].id}`));
  assert(validateRegistry(source, { cases: [{ ...cases[0], profile: "missing", command: "anything" }, ...cases.slice(1)] })
    .some(error => error.includes("Unknown profile: missing")));
  assert(validateRegistry(source, { cases: [{ ...cases[0], program: "sh" }, ...cases.slice(1)] }).includes(`Invalid program: ${cases[0].id}`));
  const uncovered = cases.map(item => ({ ...item, coverage: item.coverage.filter(file => file !== "variations-session.cjs") }));
  assert(validateRegistry(source, { cases: uncovered }).includes("Uncovered import: variations-session.cjs"));
  assertEquals(literalReferences("require('./a.cjs'); import('./b.mjs'); import { c } from './c.mjs';", "sub/entry.cjs"), ["sub/a.cjs", "sub/b.mjs", "sub/c.mjs"]);
  assert(reachableImports("variations-history.cjs", fileRoles()).has("history-empty-recall.cjs"));
  assert(!reachableImports("variations-history.cjs", fileRoles()).has("media-video.cjs"));
  assert(validateRegistry(source, { cases: [{ ...cases[0], coverage: ["media-video.cjs"] }, ...cases.slice(1)] })
    .includes(`Unreachable imported coverage ${cases[0].id}: media-video.cjs`));
});

Deno.test("selectors preserve full/unselected inventory and label focused or narrower selections partial", () => {
  const all = selectScenarios({ group: "all" }), ordinary = selectScenarios();
  assertEquals(all.selected.length, scenarioModes().length); assertEquals(all.unselected, []);
  assertEquals(all.partial, false);
  assert(ordinary.selected.every(item => item.group === "automated"));
  assert(ordinary.unselected.includes("face-real-model"));
  const focused = selectScenarios({ scenarios: ["variations.e2e:session-e", "parameter-removal"] });
  assertEquals(focused.selected.map(item => item.id), ["variations.e2e:session-e", "parameter-removal"]);
  assert(focused.partial); assert(focused.selected[0].assertions[0].includes("rejected, partial and uncertain"));
  assertEquals(focused.selected.length + focused.unselected.length, all.selected.length);
  assertEquals(parseSelectors(["--list", "--check-inventory", "--group", "all", "--scenario", "parameter-removal", "--scenario", "unseen-items"]),
    { group: "all", scenarios: ["parameter-removal", "unseen-items"], list: true, checkInventory: true });
  assertThrows(() => parseSelectors(["--group"]), Error, "Missing value");
  assertThrows(() => parseSelectors(["--nope"]), Error, "Unknown option");
  assertThrows(() => selectScenarios({ group: "release" }), Error, "Unknown group");
  assertThrows(() => selectScenarios({ scenarios: ["invented"] }), Error, "Unknown scenario");
});

Deno.test("history, typed, session and unseen modes retain all original branches and real restart legs", () => {
  const cases = scenarioModes(), byId = id => cases.find(item => item.id === id);
  for (const name of ["images", "bulk", "mismatch", "guards", "recovery", "deletion", "layout", "disposal", "disposal-permanent"]) {
    assertEquals(byId("variations-history:" + name).env.E2E_SCENARIO, name);
  }
  for (const name of ["default", "images"]) {
    const legs = byId(`variations-history:${name}-restart`).legs;
    assertEquals(legs.map(leg => leg.phase ?? leg.action), ["record", "restart-engine", "recall"]);
    assert(legs[1].preserve.includes("fakes")); assert(legs[1].preserve.includes("record.json"));
  }
  for (const name of ["unknown", "reference-current", "value-preview", "catalogue-roots", "real"]) assertEquals(byId("variations-presentation:" + name).env.E2E_VARIATIONS_CASE, name);
  assertEquals(byId("variations-all-parameters:protections").coverage, ["variations-raw-protections.cjs"]);
  for (const name of "abcdefg") assertEquals(byId("variations.e2e:session-" + name).env.VS_CASE, name);
  assertEquals(byId("variations.e2e").env.VS_CASE, undefined);
  for (const name of ["source-edge", "sticky", "failed", "single"]) assertEquals(byId("unseen-matrix:" + name).env.E2E_MATRIX_FROM, name);
  for (const name of ["unseen-eligible", "unseen-final", "unseen-matrix", "unseen-native"]) assertEquals(byId(name).env.E2E_FAKE, "@secondary");
  assertEquals(byId("unseen-items").env.E2E_FAKE, "@primary");
  assertEquals(byId("unseen-final").env.E2E_PRIMARY_FAKE, "@primary");
  assertEquals(byId("workbench.e2e").env.E2E_FAKE2, "@secondary");
});

Deno.test("capture/baseline/measurement/real-input branches are not default behavioral substitutes", () => {
  const cases = scenarioModes(), byId = id => cases.find(item => item.id === id);
  for (const id of ["input-picker-preload:baseline", "input-picker-preload:momentum-comparison", "thumbnail-failures:baseline",
    "variations-input-scaling:comparison", "feedback-save-status:red", "source-registry-refresh:baseline", "viewer-feedback:capture-bar-baseline"]) {
    const item = byId(id); assertEquals(item.group, "historical"); assert(missingInputs(item).length > 0);
  }
  assertEquals(byId("variations-input-scaling:comparison").inputs[0].files, ["off.json", "notice-fixture-off.json", "submitting.json"]);
  assertEquals(byId("input-picker-preload:image-set").coverage, ["variations-image-set.cjs"]);
  for (const name of ["capture-bar-baseline", "capture-bar", "capture-comparison"]) assertEquals(byId("viewer-feedback:" + name).args, ["--" + name]);
  assertEquals(byId("picker-thumbnail-performance:measure-only").env.E2E_PERF_MEASURE_ONLY, "1");
  assertEquals(byId("picker-thumbnail-performance").env.E2E_PERF_MEASURE_ONLY, undefined);
  assertEquals(byId("text-fields").env.TF_CAPTURE, "@evidence");
  assertEquals(byId("source-registry-refresh").env.KZ_BROWSER_TREE, "candidate");
  assertEquals(byId("source-registry-refresh").env.E2E_EVIDENCE, "@evidence");
  const video = byId("workbench.e2e:private-video");
  assertEquals(video.env.E2E_REAL_VIDEO_FIXTURE, video.inputs[0].fixtureName);
  assertEquals(video.inputs[0].bytes, 1107010); assertEquals(video.inputs[0].sha256, "48777fe78abf89ea3c1ba0d6056ee6eed9f80499a5b65e518d6246127ca6e76f");
  assertEquals(missingInputs(video, { "private-video": { path: "approved.mp4" } }), ["private-video"]);
  assertEquals(missingInputs(video, { "private-video": { path: "approved.mp4", provenance: "caller receipt" } }), []);
  assertEquals(byId("face-real-model").inputs[0].model, "anime-face-detector");
  assertEquals(byId("face-real-model").group, "external");
});

Deno.test("profiles retain fixture topology and new R04/R11 isolated consumer inputs", () => {
  assertEquals(resolveProfile("shared").primaryBulk, 3000);
  assertEquals(resolveProfile("shared").secondaryBulk, 40);
  assertEquals(resolveProfile("shared").revalidate, 1500);
  assertEquals(resolveProfile("typed").producer, "typed");
  assertEquals(resolveProfile("typed").typedDeclarations, true);
  assertEquals(resolveProfile("clear-errors").runtimeFiles, ["clear-errors-cases.json"]);
  assertEquals(resolveProfile("load-window").primaryBulk, 5000); assert(resolveProfile("load-window").bulkUnique);
  assertEquals(resolveProfile("load-window").seedSources, false);
  assertEquals(resolveProfile("scale").sources.map(source => [source.name, source.count, !!source.failing]),
    [["comfyui", 4572, false], ["anton", 5944, false], ["acropolis", 199, false], ["ark", 10944, true]]);
  assertEquals(resolveProfile("r04").primaryBulk, 40); assertEquals(resolveProfile("r04").nodeMajor, 22);
  assertEquals(resolveProfile("r11").primaryBulk, 0); assertEquals(resolveProfile("r11").browserPids, 512);
  assertEquals(resolveProfile("r11").secondaryBulk, null);
  assertEquals(scenarioModes().find(item => item.id === "variations-feed-switch").setup.uploadReceipts, true);
  assertEquals(resolveProfile("picker").pausePrefetch, true);
  assertEquals(resolveProfile("unseen").primaryBulk, 80); assertEquals(resolveProfile("unseen").secondaryBulk, 80);
  assertThrows(() => resolveProfile("no"), Error, "Unknown profile");
  assertThrows(() => resolveProfile("a", { a: { extends: "b" }, b: { extends: "a" } }), Error, "Profile cycle");
});

Deno.test("configured profiles share base ports but retain specialized defaults and dedicated overrides", () => {
  const { resolveConfiguredProfile: configured, parsePort } = registry;
  const shared = { enginePort: 22000, primaryPort: 22001, upstreamPort: 22002, secondaryPort: 22003 };
  for (const name of ["shared", "isolated", "typed", "folders", "insecure"]) {
    for (const [key, value] of Object.entries(shared)) assertEquals(configured(name, shared)[key], value);
  }
  for (const [name, port] of [["fresh", 18263], ["load-window", 18264], ["scale", 18266], ["picker", 20140], ["capabilities", 18660], ["registry", 19671], ["r11", 18310]]) {
    assertEquals(configured(name, shared).enginePort, port);
  }
  const dedicated = { ...shared, detectorPort: 23000, freshEnginePort: 23001, perfEnginePort: 23002, perfFakePort: 23003,
    scaleEnginePort: 23004, pickerEnginePort: 23005, pickerFakePort: 23006 };
  assertEquals(configured("face", dedicated).detectorPort, 23000);
  assertEquals(configured("fresh", dedicated).enginePort, 23001);
  assertEquals([configured("load-window", dedicated).enginePort, configured("load-window", dedicated).primaryPort], [23002, 23003]);
  assertEquals(configured("scale", dedicated).enginePort, 23004);
  assertEquals([configured("picker", dedicated).enginePort, configured("picker", dedicated).primaryPort], [23005, 23006]);
  assertEquals(configured("load-window", { freshEnginePort: 24000 }).enginePort, 18264);
  assertEquals(configured("load-window", shared).primaryPort, 18265);
  assertEquals(resolveProfile("shared").enginePort, 18260);
  for (const value of ["0", "65536", "1.5", "1e3", "-1", " 1", "1 ", "", 12]) assertThrows(() => parsePort(value));
  assertEquals(parsePort("00080"), 80); assertEquals(parsePort("65535"), 65535);
  for (const settings of [{ enginePort: "1234" }, { enginePort: 0 }, { enginePort: 1.5 }, { unknown: 1234 }]) assertThrows(() => configured("shared", settings));
});
