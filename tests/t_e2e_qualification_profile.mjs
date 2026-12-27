import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { scenarioModes, resolveProfile, selectScenarios } = require("./e2e/registry.cjs");
const { compileProfile, portClaims, profileTokens, sourceHosts } = require("./e2e/qualification-profile.cjs");
const inputs = { "input.face-service": "http://approved-model:8000", "input.momentum-baseline": "/work/inputs/momentum.json",
  "input.scaling-baseline": "/work/inputs/scaling", insecureEngine: "http://192.0.2.10:18260" };
const scenario = id => scenarioModes().find(item => item.id === id);
const compiled = id => compileProfile(scenario(id), inputs);
const service = (plan, role) => plan.services.find(item => item.role === role);

Deno.test("all registry modes compile without modifying declarations or starting IO", () => {
  const cases = scenarioModes(), original = JSON.stringify(cases);
  for (const item of cases) {
    const plan = compileProfile(item, inputs);
    assertEquals(plan.id, item.id); assertEquals(plan.mode, item.mode); assertEquals(plan.partial, item.partial);
    assertEquals(plan.requirements.inputs, item.inputs);
    assertEquals(plan.browserLegs.filter(leg => leg.spec).length, item.legs ? 2 : 1);
    assertEquals(plan.legs, undefined); // fragment cannot bypass materialization/preflight
    for (const spec of [...plan.services, ...plan.preparations, ...plan.browserLegs.flatMap(leg => leg.spec ? [leg.spec] : [])]) {
      assertEquals(spec.caps.memory, "4g"); assertEquals(spec.caps.memorySwap, "4g"); assertEquals(spec.caps.cpus, 2);
      assert(!JSON.stringify(spec).includes("@input."));
    }
  }
  assertEquals(JSON.stringify(cases), original);
});

Deno.test("shared topology routes engine and aliases through receipt owner with exact mutable folders", () => {
  const plan = compiled("variations.e2e");
  assertEquals(service(plan, "fake").args.slice(-8), ["--port", "18272", "--bulk", "3000", "--fixtures", "/work/tests/fixtures", "--mutable-dir", "/work/tests/.tmp-comfy"]);
  assertEquals(service(plan, "receipts").args.slice(-6), ["--port", "18261", "--upstream-port", "18272", "--evidence-dir", "/work/evidence"]);
  assertEquals(service(plan, "fake2").args.slice(-6), ["--port", "18262", "--bulk", "40", "--fixtures", "/work/tests/fixtures"]);
  assertEquals(service(plan, "engine").env.KOZMOZOO_HOSTS,
    "fake=127.0.0.1:18261,another=127.0.0.1:18262,fixture-dir=folder:/work/tests/fixtures,mut=folder:/work/tests/.tmp-mutable");
  assertEquals(service(plan, "engine").env.KOZMOZOO_REVALIDATE_MS, "1500");
  assertEquals(plan.setup.beforeServices[0].destination, "/work/tests/.tmp-mutable/flux-basic.png");
  assert(service(compiled("source-prefix"), "engine").env.KOZMOZOO_HOSTS.endsWith("copysave=127.0.0.1:18261"));
  assertEquals(service(compiled("variations-feed-switch"), "receipts").args.at(-1), "/work/evidence");
});

Deno.test("archive ZIP scenario routes browser and engine through the owned synthetic ZIP fixture", () => {
  const plan = compiled("archive-zip-feed");
  assert(selectScenarios().selected.some(item => item.id === plan.id));
  assertEquals(plan.services.map(item => item.role), ["fake", "archive-zip-fake", "engine"]);
  assertEquals(service(plan, "fake").args.slice(-8), ["--port", "19914", "--bulk", "40", "--fixtures", "/work/tests/fixtures",
    "--mutable-dir", "/work/tests/.tmp-comfy"]);
  assertEquals(service(plan, "archive-zip-fake").args.at(-1), "tests/e2e/archive-zip-fake.mjs");
  assertEquals(service(plan, "archive-zip-fake").ready[0].url, "http://127.0.0.1:19912/api/system_stats");
  assertEquals(service(plan, "engine").env.KOZMOZOO_HOSTS, "fake=127.0.0.1:19912");
  assertEquals(plan.browserLegs[0].spec.env.E2E_FAKE, "http://127.0.0.1:19912");
  assertEquals(plan.portClaims.map(claim => claim.port), [18260, 19914, 19912, 9364, 9365]);
});

Deno.test("face replacement scenarios revalidate bytes within their fixture observation window", () => {
  for (const id of ["face-alignment", "face-review-transitions"]) {
    assertEquals(service(compiled(id), "engine").env.KOZMOZOO_REVALIDATE_MS, "1500");
  }
});

Deno.test("viewer sides receives its required bulk population without changing isolated scenarios", () => {
  const args = service(compiled("viewer-sides.e2e"), "fake").args;
  assertEquals(args[args.indexOf("--bulk") + 1], "3000");
  assertEquals(compiled("available-actions").profile.primaryBulk, 0);
});

Deno.test("named producers and fake/external detectors retain their separate prerequisites", () => {
  for (const [id, producer] of [["variations-all-parameters", "typed"], ["full-text-metadata", "full-text"], ["clear-errors", "clear-errors"]]) {
    const plan = compiled(id), setup = plan.setup.beforeServices.find(step => step.kind === "browser-fixtures");
    assertEquals(setup, { kind: "browser-fixtures", producer, fixturesDir: "/work/tests/fixtures", outputDir: "/work/runtime/fixtures", runtimeDir: "/work/runtime" });
    assertEquals(service(plan, "fake").args.at(-1), setup.outputDir);
    assertEquals(service(plan, "receipts").args.includes("--typed"), producer === "typed");
  }
  assertEquals(compiled("clear-errors").requirements.runtimeFiles, ["clear-errors-cases.json"]);
  const fake = compiled("face-alignment"), real = compiled("face-real-model");
  assertEquals(service(fake, "detector").ready[0].url, "http://127.0.0.1:18271/health");
  assert(service(fake, "engine").env.KOZMOZOO_HOSTS.endsWith("faces=folder:/work/runtime/faces"));
  assertEquals(service(real, "detector"), undefined);
  assertEquals(real.requirements.inputs.map(input => input.id), ["face-service", "face-fixtures"]);
  assert(real.setup.beforeServices.some(step => step.kind === "approved-face-copy"));
  assertEquals(real.browserLegs[0].spec.env.FACE_REAL_SERVICE, inputs["input.face-service"]);
});

Deno.test("Pexels claims both origins and readiness retains fixture key and variant flags", () => {
  const plan = compiled("pexels-images");
  assertEquals(plan.portClaims.filter(claim => claim.owner.startsWith("pexels")).map(claim => claim.port), [19915, 19916, 19918, 19919, 19921, 19922]);
  assertEquals(service(plan, "pexels-1").args.slice(-2), ["--key", "secret"]);
  assertEquals(service(plan, "pexels-1").ready[0].headers, { Authorization: "secret" });
  assertEquals(service(plan, "pexels-1").ready[1].headers, {});
  assert(service(plan, "pexels-2").args.includes("--no-curated"));
  assert(service(plan, "pexels-3").args.includes("--frames"));
  assertEquals(service(compiled("image-set-toolbar"), "pexels-1").args.at(-1), "test-key");
  assert(!service(compiled("zero-silent"), "pexels-1").args.includes("--key"));
});

Deno.test("source-free, unique bulk, exact scale and gate topologies are not ordinary defaults", () => {
  const fresh = compiled("fresh-install.e2e"), load = compiled("load-window.e2e"), scale = compiled("metadata-scale");
  assertEquals(fresh.services.map(item => item.role), ["engine"]);
  assertEquals(service(load, "engine").env.KOZMOZOO_HOSTS, undefined);
  assertEquals(service(load, "fake").args.slice(-1), ["--bulk-unique"]);
  assertEquals(load.requirements.freeBytes, 4_000_000_000); assertEquals(load.setup.afterReady, []);
  assertEquals(scale.preparations[0].args.slice(-7), ["seed", "/work/runtime/state", "/work/runtime/cache", "comfyui=18267", "anton=18268", "acropolis=18269", "ark=18270"]);
  assertEquals(service(scale, "scale-sources").args.slice(-5), ["serve", "comfyui=18267", "anton=18268", "acropolis=18269", "ark=18270=failing"]);
  assertEquals(scale.profile.sources.map(row => [row.count, row.churn]), [[4572, 4000], [5944, 4000], [199, 0], [10944, 200]]);
  assertEquals(service(scale, "engine").env.KOZMOZOO_HOSTS, undefined); // seed owns persisted sources
  const registry = compiled("source-registry-refresh");
  assertEquals(service(registry, "engine").env.KOZMOZOO_HOSTS, "Stalled=127.0.0.1:19673,Healthy=127.0.0.1:19672");
  assertEquals(service(registry, "gates").ready.map(probe => probe.url), ["http://127.0.0.1:19673/__gate", "http://127.0.0.1:19674/__gate"]);
  assertEquals(service(registry, "receipts"), undefined);
  assertEquals(compiled("deepscan-security-cleanup").services, []);
});

Deno.test("drain prime ordering, pause, regression caps and explicit insecure address survive compilation", () => {
  const picker = compiled("picker-thumbnail-performance"), hooks = picker.setup.afterReady;
  assertEquals(hooks.map(hook => hook.kind), ["http", "json-equals", "http"]);
  assertEquals(hooks[0].url, "http://127.0.0.1:20140/api/collections/fake/entries");
  assertEquals([hooks[1].field, hooks[1].value], ["dimsPending", 0]);
  assertEquals([hooks[2].method, hooks[2].body], ["POST", '{"paused":true}']);
  assertEquals(compiled("history-detail-freshness").browserLegs[0].spec.caps.pids, 512);
  assertEquals(compiled("settings-mutation-failures").browserLegs[0].spec.nodeMajor, 22);
  const insecure = compiled("clipboard-insecure");
  assert(insecure.requirements.verifiedGuestAddress);
  assertEquals(service(insecure, "engine").env.KOZMOZOO_BIND, "0.0.0.0");
  assertEquals(insecure.browserLegs[0].spec.env.E2E_INSECURE_ENGINE, inputs.insecureEngine);
  assertThrows(() => compileProfile(scenario("clipboard-insecure")), Error, "Unresolved qualification token");
});

Deno.test("browser legs preserve mode env, selectors, same-state restart and evidence paths", () => {
  const history = compiled("variations-history:images-restart");
  assertEquals(history.browserLegs.map(leg => leg.action ?? leg.spec.env.E2E_PHASE), ["record", "restart-engine", "recall"]);
  assertEquals(history.browserLegs[0].spec.env.E2E_EVIDENCE, history.browserLegs[2].spec.env.E2E_EVIDENCE);
  assert(history.browserLegs.every(leg => !leg.restartProtocol));
  assertEquals(compiled("restart-identity").browserLegs[0].restartProtocol, "request-done");
  assertEquals(compiled("source-capabilities").browserLegs[0].restartProtocol, "cap-request-handled");
  assertEquals(compiled("source-capabilities").browserLegs[0].spec.env.CAP_RESTART_REQUEST, "runtime/restart/cap-request");
  assertEquals(compiled("variations.e2e:session-e").browserLegs[0].spec.env.VS_CASE, "e");
  assertEquals(compiled("variations.e2e").browserLegs[0].spec.env.VS_CASE, undefined);
  assertEquals(compiled("input-picker-preload:image-set").browserLegs[0].spec.args.at(-1), "--image-set");
  assertEquals(compiled("text-fields").browserLegs[0].spec.env.TF_CAPTURE, "/work/evidence");
  assertEquals(compiled("unseen-final").browserLegs[0].spec.env.E2E_FAKE, "http://127.0.0.1:18262");
  assertEquals(compiled("unseen-items").browserLegs[0].spec.env.E2E_FAKE, "http://127.0.0.1:18261");
  const comparison = compiled("variations-input-scaling:comparison");
  assertEquals(comparison.browserLegs[0].spec.env.E2E_INPUT_SCALING_BASELINE, inputs["input.scaling-baseline"]);
  assertEquals(comparison.setup.beforeServices, [{ kind: "mkdir", path: "/work/evidence/input-scaling" }]);
});

Deno.test("port conflicts and invalid external overrides fail before any acquisition", () => {
  const profile = resolveProfile("shared"), item = scenario("variations.e2e");
  assertThrows(() => portClaims({ ...profile, upstreamPort: profile.primaryPort }, item), Error, "shared by");
  assertThrows(() => portClaims(profile, { ...item, ports: [18260] }), Error, "shared by");
  assertThrows(() => portClaims(profile, { ...item, ports: [0] }), Error, "Invalid port");
  assertThrows(() => portClaims({ ...profile, pexels: [{ port: 19915, imagePort: 19917 }] }, item), Error, "API port + 1");
  assertThrows(() => profileTokens(profile, { primary: "http://foreign" }), Error, "Not an external input");
  assertThrows(() => profileTokens(profile, { "input.baseline": "" }), Error, "Empty input");
  assertThrows(() => sourceHosts({ ...profile, folders: ["invented"] }, {}), Error, "Unknown folder");
  assertThrows(() => sourceHosts({ ...profile, aliases: { bad: "missing" } }, {}), Error, "Unknown source alias");
});

Deno.test("private video primary consumes generated fixtures while secondary retains stock", () => {
  const plan = compiled("workbench.e2e:private-video");
  const primary = service(plan, "fake"), secondary = service(plan, "fake2");
  assertEquals(primary.args[primary.args.indexOf("--fixtures") + 1], "/work/runtime/fixtures");
  assertEquals(secondary.args[secondary.args.indexOf("--fixtures") + 1], "/work/tests/fixtures");
  assert(plan.setup.beforeServices.some(step => step.kind === "private-video"));
  assertEquals(plan.browserLegs[0].spec.env.E2E_REAL_VIDEO_FIXTURE, "e2e-media-real.mp4");
});

Deno.test("configured ports reach service argv, readiness, hosts, browser env and collision claims", () => {
  const settings = { enginePort: 22000, primaryPort: 22001, upstreamPort: 22002, secondaryPort: 22003, detectorPort: 22004 };
  const plan = compileProfile(scenario("face-alignment"), inputs, settings);
  assertEquals(service(plan, "engine").env.KOZMOZOO_PORT, "22000");
  assertEquals(service(plan, "engine").ready[0].url, "http://127.0.0.1:22000/api/runtime");
  assert(service(plan, "engine").env.KOZMOZOO_HOSTS.includes("fake=127.0.0.1:22001,another=127.0.0.1:22003"));
  const fakeArgs = service(plan, "fake").args;
  assertEquals(fakeArgs.slice(fakeArgs.indexOf("--port"), fakeArgs.indexOf("--port") + 2), ["--port", "22002"]);
  assertEquals(service(plan, "receipts").ready[0].url, "http://127.0.0.1:22001/api/system_stats");
  assertEquals(service(plan, "detector").ready[0].url, "http://127.0.0.1:22004/health");
  assertEquals(plan.browserLegs[0].spec.env.E2E_ENGINE, "http://127.0.0.1:22000");
  assertEquals(plan.browserLegs[0].spec.env.E2E_FAKE, "http://127.0.0.1:22001");
  assertEquals(plan.portClaims.filter(claim => claim.owner !== "browser").map(claim => claim.port), [22000, 22002, 22001, 22003, 22004]);
  assertThrows(() => compileProfile(scenario("face-alignment"), inputs, { ...settings, detectorPort: 22000 }), Error, "shared by");
  assertThrows(() => compileProfile(scenario("variations.e2e"), inputs, { enginePort: scenario("variations.e2e").ports[0] }), Error, "shared by");
  assertEquals(compileProfile(scenario("source-registry-refresh"), {}, settings).profile.gates, [19673, 19674]);
});
