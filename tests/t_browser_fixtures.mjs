import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { parsePngTextChunks, metaFromBytes } from "../src/extractor.mjs";
import { parseExactJson } from "../src/parameters.mjs";
import { fullTextGraph, fullTextPrompt } from "./helpers/full-text.mjs";
import { variationProblem } from "../src/features/variations/problems.mjs";
import { problemCases } from "./helpers/variation-problem-cases.mjs";
import { plannerProblemCases } from "./helpers/variation-planner-problem-cases.mjs";
import { destinationProblemCases } from "./helpers/variation-destination-problem-cases.mjs";
import { namingProblemCases } from "./helpers/variation-naming-problem-cases.mjs";
import { dispatchProblemCases } from "./helpers/variation-dispatch-problem-cases.mjs";
import { acquisitionProblemCases } from "./helpers/variation-acquisition-problem-cases.mjs";
import { historyProblemCases } from "./helpers/variation-history-problem-cases.mjs";
import { pexelsProblemCases } from "./helpers/variation-pexels-problem-cases.mjs";
import { typedBrowserGraph, typedBrowserPng, fullTextBrowserPng, clearErrorsBrowserCases, prepareBrowserFixtures,
  parseBrowserFixtureArguments, runBrowserFixtureCli } from "./helpers/browser-fixtures.mjs";

Deno.test("typed browser fixture decodes the exact retained graph and uint64", async () => {
  const bytes = typedBrowserPng(), text = await parsePngTextChunks(bytes);
  const graph = parseExactJson(text.prompt);
  assertEquals(graph, parseExactJson(JSON.stringify(typedBrowserGraph())));
  assertEquals(graph["92:105"].inputs.seed, 18446744073709551615n);
  assertEquals(graph["92:105"].inputs.unknown, null);
  assertEquals(graph["92:105"].inputs.wrapped, { __value__: [true, 0, "0"] });
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  assertEquals([view.getUint32(16), view.getUint32(20)], [320, 240]);
});

Deno.test("full-text browser fixture retains whitespace and all 10000 characters at the decoder", async () => {
  const bytes = fullTextBrowserPng(), text = await parsePngTextChunks(bytes);
  assertEquals(parseExactJson(text.prompt), fullTextGraph);
  const [meta] = await metaFromBytes(bytes, "full-text.png");
  assertEquals(meta.nodes.find(node => node.id === "1").inputs.text, fullTextPrompt);
  assertEquals(fullTextPrompt.length, 10000);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  assertEquals([view.getUint32(16), view.getUint32(20)], [640, 360]);
});

Deno.test("clear-errors browser producer retains all eight case families and structured problems", () => {
  const originals = [problemCases, plannerProblemCases, destinationProblemCases, namingProblemCases,
    dispatchProblemCases, acquisitionProblemCases, historyProblemCases, pexelsProblemCases];
  assert(originals.every(cases => cases.length > 0));
  assertEquals(clearErrorsBrowserCases(), originals.flat().map(test => ({ ...test, problem: variationProblem(test.code, test.context) })));
});

Deno.test("browser preparation copies stock PNGs without mutating originals and writes each named output", async () => {
  const root = await Deno.makeTempDir({ prefix: "browser-fixtures-" });
  try {
    const source = `${root}/source`, stock = typedBrowserPng();
    await Deno.mkdir(source); await Deno.writeFile(`${source}/stock.png`, stock);
    await Deno.writeTextFile(`${source}/other.txt`, "not a fixture");
    for (const profile of ["typed", "full-text", "clear-errors"]) {
      const result = await prepareBrowserFixtures(profile, { fixturesDir: source, outputDir: `${root}/${profile}/fixtures`, runtimeDir: `${root}/${profile}/runtime` });
      assertEquals(await Deno.readFile(`${result.fixturesDir}/stock.png`), stock);
      assertEquals(await Deno.readFile(`${source}/stock.png`), stock);
      assertEquals(result.files.length, 1);
      if (profile === "clear-errors") assertEquals(JSON.parse(await Deno.readTextFile(result.files[0])), JSON.parse(JSON.stringify(clearErrorsBrowserCases())));
      else assert((await parsePngTextChunks(await Deno.readFile(result.files[0]))).prompt);
    }
    assertEquals([...Deno.readDirSync(source)].map(entry => entry.name).sort(), ["other.txt", "stock.png"]);
    await assertRejects(() => prepareBrowserFixtures("unknown", {}), Error, "Unknown");
    await assertRejects(() => prepareBrowserFixtures("typed", { fixturesDir: source, outputDir: source, runtimeDir: `${root}/runtime` }), Error, "must not modify");
    await assertRejects(() => prepareBrowserFixtures("typed", {}), Error, "required");
  } finally { await Deno.remove(root, { recursive: true }); }
});

Deno.test("fixture CLI requires every named argument and invokes the existing producer", async () => {
  const root = await Deno.makeTempDir({ prefix: "browser-cli-" });
  const args = ["--profile", "clear-errors", "--fixtures-dir", `${root}/source`, "--output-dir", `${root}/output`, "--runtime-dir", `${root}/runtime`];
  try {
    assertEquals(parseBrowserFixtureArguments(args), { profile: "clear-errors", fixturesDir: `${root}/source`, outputDir: `${root}/output`, runtimeDir: `${root}/runtime` });
    for (const invalid of [[], args.slice(0, -1), [...args, "--profile", "typed"], [...args, "--unknown", "x"], ["constructor", "x", ...args], ["--profile", "unknown", ...args.slice(2)]]) {
      assertThrows(() => parseBrowserFixtureArguments(invalid), Error);
    }
    await Deno.mkdir(`${root}/source`);
    const result = await runBrowserFixtureCli(args);
    assertEquals(JSON.parse(await Deno.readTextFile(result.files[0])), JSON.parse(JSON.stringify(clearErrorsBrowserCases())));
  } finally { await Deno.remove(root, { recursive: true }); }
});
