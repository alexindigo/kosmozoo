// Named browser inputs. Importing this module never writes files or starts services.
import { resolve, join } from "node:path";
import { testPng } from "./png.mjs";
import { fullTextGraph } from "./full-text.mjs";
import { variationProblem } from "../../src/features/variations/problems.mjs";
import { problemCases } from "./variation-problem-cases.mjs";
import { plannerProblemCases } from "./variation-planner-problem-cases.mjs";
import { destinationProblemCases } from "./variation-destination-problem-cases.mjs";
import { namingProblemCases } from "./variation-naming-problem-cases.mjs";
import { dispatchProblemCases } from "./variation-dispatch-problem-cases.mjs";
import { acquisitionProblemCases } from "./variation-acquisition-problem-cases.mjs";
import { historyProblemCases } from "./variation-history-problem-cases.mjs";
import { pexelsProblemCases } from "./variation-pexels-problem-cases.mjs";

// Exact retained rd-typed-fixture graph; declarations belong to run-receipts.mjs.
export function typedBrowserGraph() {
  return {
    source: { class_type: "TypedSource", inputs: { label: "source" } },
    "76": { class_type: "LoadImage", inputs: { image: "canny.png" } },
    "92:106": { class_type: "TypedSource", inputs: { label: "repeated" } },
    "92:105": { class_type: "TypedUI", inputs: { flag: false, nullable: null, object: { original: true }, array: [],
      wrapped: { __value__: [true, 0, "0"] }, choice: 0, connection: ["source", 0], peer: ["92:106", 0], image: ["76", 0],
      text: "original text", seed: JSON.rawJSON("18446744073709551615"), unknown: null } },
    "94": { class_type: "SaveImage", inputs: { filename_prefix: "allparams", images: ["92:105", 0] } },
  };
}

export function typedBrowserPng() {
  return testPng(320, 240, undefined, typedBrowserGraph());
}

export function fullTextBrowserPng() {
  return testPng(640, 360, undefined, fullTextGraph);
}

export function clearErrorsBrowserCases() {
  return [...problemCases, ...plannerProblemCases, ...destinationProblemCases, ...namingProblemCases,
    ...dispatchProblemCases, ...acquisitionProblemCases, ...historyProblemCases, ...pexelsProblemCases]
    .map(test => ({ ...test, problem: variationProblem(test.code, test.context) }));
}

// The caller supplies an owned, disk-backed directory. Stock fixtures are read-only.
export async function prepareBrowserFixtures(profile, { fixturesDir, outputDir, runtimeDir }) {
  if (!["typed", "full-text", "clear-errors"].includes(profile)) throw new Error(`Unknown browser fixture profile: ${profile}`);
  if (!fixturesDir || !outputDir || !runtimeDir) throw new Error("Fixture source, output and runtime directories are required");
  const source = resolve(fixturesDir), output = resolve(outputDir), runtime = resolve(runtimeDir);
  if (output === source || output.startsWith(source + "/") || runtime === source || runtime.startsWith(source + "/")) {
    throw new Error("Browser fixture output must not modify the fixture source directory");
  }
  await Deno.mkdir(output, { recursive: true });
  for await (const entry of Deno.readDir(source)) {
    if (entry.isFile && entry.name.endsWith(".png")) await Deno.copyFile(join(source, entry.name), join(output, entry.name));
  }
  if (profile === "clear-errors") {
    await Deno.mkdir(runtime, { recursive: true });
    const filename = join(runtime, "clear-errors-cases.json");
    await Deno.writeTextFile(filename, JSON.stringify(clearErrorsBrowserCases()));
    return { fixturesDir: output, files: [filename] };
  }
  const filename = join(output, profile === "typed" ? "allparams_00001_.png" : "full-text.png");
  await Deno.writeFile(filename, profile === "typed" ? typedBrowserPng() : fullTextBrowserPng());
  return { fixturesDir: output, files: [filename] };
}

export function parseBrowserFixtureArguments(args) {
  const names = { "--profile": "profile", "--fixtures-dir": "fixturesDir", "--output-dir": "outputDir", "--runtime-dir": "runtimeDir" };
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = Object.hasOwn(names, args[index]) ? names[args[index]] : undefined, value = args[index + 1];
    if (!name || Object.hasOwn(values, name)) throw new Error(`Unknown or duplicate fixture option: ${args[index]}`);
    if (typeof value !== "string" || !value || value.startsWith("--")) throw new Error(`Missing fixture option value: ${args[index]}`);
    values[name] = value;
  }
  for (const name of Object.values(names)) if (!values[name]) throw new Error(`Missing fixture option: ${name}`);
  if (!["typed", "full-text", "clear-errors"].includes(values.profile)) throw new Error(`Unknown browser fixture profile: ${values.profile}`);
  return values;
}

export async function runBrowserFixtureCli(args) {
  const { profile, ...directories } = parseBrowserFixtureArguments(args);
  return await prepareBrowserFixtures(profile, directories);
}

if (import.meta.main) await runBrowserFixtureCli(Deno.args);
