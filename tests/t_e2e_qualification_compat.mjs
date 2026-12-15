import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
const require = createRequire(import.meta.url);
const { translateArguments, compatibilityMain, runPorts } = require("./e2e/qualification-compat.cjs");
const { parseArguments, qualificationMain } = require("./e2e/qualify.cjs");
const { selectScenarios, portOptions } = require("./e2e/registry.cjs");

function translated(entry, args = [], env = {}) {
  return parseArguments(translateArguments(entry, args, env, "/selected/source"));
}

Deno.test("ordinary compatibility defaults to automated and maps only named legacy controls", () => {
  assertEquals(translated("run").group, "automated");
  const env = { PW_IMAGE: "browser-custom", E2E_DENO_DIR: "tests/.tmp-deno", VS_CASE: "e", E2E_FAKE: "http://ambient", SECRET: "never-forward" };
  let port = 22000;
  for (const key of Object.keys(runPorts)) env[key] = String(++port);
  const result = translated("run", ["--scenario", "text-fields"], env);
  assertEquals(result.scenarios, ["text-fields"]);
  assertEquals(result.browserImage, "browser-custom");
  assertEquals(result.denoCache, "/selected/source/tests/.tmp-deno");
  assertEquals(result.portSettings, Object.fromEntries(Object.entries(runPorts).map(([name, option]) => [portOptions[option], Number(env[name])])));
  assert(!JSON.stringify(result).includes("ambient")); assert(!JSON.stringify(result).includes("never-forward"));
  assertEquals(translated("run", [], { E2E_PERF_MEASURE_ONLY: "1" }).scenarios, []);
});

Deno.test("explicit scalars override legacy defaults without hiding duplicate or unknown options", () => {
  const result = translated("run", ["--source-root", "/other", "--deno-cache", "/explicit/cache", "--browser-image", "explicit", "--engine-port", "23000"],
    { E2E_DENO_DIR: "relative", PW_IMAGE: "legacy", E2E_ENGINE_PORT: "invalid" });
  assertEquals(result.denoCache, "/explicit/cache"); assertEquals(result.browserImage, "explicit"); assertEquals(result.portSettings.enginePort, 23000);
  assertEquals(translated("run", ["--source-root", "/other"], { E2E_DENO_DIR: "tests/.tmp-deno" }).denoCache, "/other/tests/.tmp-deno");
  for (const args of [["--engine-port", "1", "--engine-port", "2"], ["--deno-cache"], ["--unknown"], ["--source-root", "relative"]]) {
    assertThrows(() => translated("run", args));
  }
  assertEquals(translated("run", ["--deno-cache", "relative"]).denoCache, "relative"); // canonical runOptions owns absolute validation
});

Deno.test("picker keeps normal and exact measure-only selection plus additional selectors", () => {
  const ordinary = translated("picker");
  assertEquals(ordinary.scenarios, ["picker-thumbnail-performance"]);
  assertEquals(ordinary.runRoot, "/selected/source/tests/.tmp-picker-thumbnail-performance");
  const measure = translated("picker", ["--scenario", "text-fields"], { E2E_PERF_MEASURE_ONLY: "1", E2E_PERF_RUN: "tests/.tmp-perf",
    E2E_ENGINE_PORT: "24000", E2E_FAKE_PORT: "24001", E2E_FAKE2_PORT: "invalid" });
  assertEquals(measure.scenarios, ["text-fields", "picker-thumbnail-performance:measure-only"]);
  assertEquals(measure.portSettings, { pickerEnginePort: 24000, pickerFakePort: 24001 });
  assertEquals(measure.runRoot, "/selected/source/tests/.tmp-perf"); assert(selectScenarios(measure).partial);
  assertEquals(translated("picker", [], { E2E_PERF_MEASURE_ONLY: "true" }).scenarios, ordinary.scenarios);
  const explicit = translated("picker", ["--run-root", "/canonical/run", "--picker-engine-port", "24500"], { E2E_PERF_RUN: "legacy", E2E_ENGINE_PORT: "bad" });
  assertEquals(explicit.runRoot, "/canonical/run"); assertEquals(explicit.portSettings.pickerEnginePort, 24500);
});

Deno.test("registry consumes required positional mode and identity without guessing baseline inputs", () => {
  for (const tree of ["candidate", "baseline"]) {
    const result = translated("source-registry", [tree, "run-123", "--scenario", "text-fields"], { E2E_ENGINE_PORT: "invalid", E2E_PERF_RUN: "ignored" });
    assertEquals(result.scenarios, ["text-fields", "source-registry-refresh" + (tree === "baseline" ? ":baseline" : "")]);
    assertEquals(result.runId, "run-123"); assertEquals(result.inputsFile, undefined); assertEquals(result.portSettings, undefined);
  }
  const explicit = translated("source-registry", ["baseline", "legacy-id", "--run-id", "canonical-id", "--inputs", "/approved/inputs.json"]);
  assertEquals(explicit.runId, "canonical-id"); assertEquals(explicit.inputsFile, "/approved/inputs.json");
  for (const args of [[], ["candidate"], ["other", "id"], ["baseline", "bad:id"], ["candidate", "--list"]]) assertThrows(() => translated("source-registry", args));
  assertThrows(() => translated("unknown"));
});

Deno.test("compatibility entry delegates in-process once and preserves canonical exit and error ownership", async () => {
  const context = { env: { PW_IMAGE: "browser" }, exitCode: undefined }, calls = [], errors = [];
  await compatibilityMain("run", ["--list"], { process: context, error: value => errors.push(value),
    async qualificationMain(args, ports) { calls.push(args); assertEquals(ports.process, context); context.exitCode = 7; } });
  assertEquals(calls, [["--list", "--browser-image", "browser"]]); assertEquals(context.exitCode, 7);
  await compatibilityMain("source-registry", [], { process: context, error: value => errors.push(value), qualificationMain() { throw new Error("must not delegate"); } });
  assertEquals(context.exitCode, 1); assertEquals(errors, ["Expected candidate or baseline and a run ID"]);
});

Deno.test("all compatibility entries retain canonical list and inventory no-workload behavior", async () => {
  for (const [entry, positional] of [["run", []], ["picker", []], ["source-registry", ["baseline", "list-run"]]]) {
    const context = Object.assign(new EventEmitter(), { env: { E2E_DENO_DIR: "/not-created/cache" } }), outputs = [];
    await compatibilityMain(entry, [...positional, "--list", "--check-inventory"], { process: context, qualificationMain,
      readInventory: () => ({}), validateRegistry: () => [], output: text => outputs.push(text),
      error: message => { throw new Error(message); }, runQualification() { throw new Error("must not allocate"); } });
    assertEquals(context.exitCode, 0); assertEquals(outputs.length, 1); assertEquals(context.listenerCount("SIGINT"), 0);
  }
});
