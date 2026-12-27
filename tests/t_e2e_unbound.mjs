import { assertEquals } from "jsr:@std/assert";
import { join } from "node:path";
import { unboundNames } from "./e2e-unbound.mjs";

Deno.test("scenario name analysis respects lexical bindings and known globals", () => {
  assertEquals(unboundNames("const page = {}; function run(page) { return page; } console.log(run(page));"), []);
  assertEquals(unboundNames("function run(page) { return cdp.send('x'); }"), [{ name: "cdp", line: 1 }]);
  assertEquals(unboundNames("const obj = { cdp: 1 }; obj.cdp;"), []);
  assertEquals(unboundNames("function run() { const local = 1; } local;"), [{ name: "local", line: 1 }]);
  assertEquals(unboundNames("document.querySelector('video'); process.exitCode = 1; Math.max(1, 2);"), []);
});

async function scenarioFiles(directory) {
  const files = [];
  for await (const entry of Deno.readDir(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory) files.push(...await scenarioFiles(path));
    else if (/\.[cm]?js$/.test(path)) files.push(path);
  }
  return files.sort();
}

Deno.test("every e2e JavaScript file parses and references only declared or known names", async () => {
  const failures = [];
  for (const file of await scenarioFiles("tests/e2e")) {
    for (const reference of unboundNames(await Deno.readTextFile(file), file)) {
      failures.push(`${file}:${reference.line}: ${reference.name}`);
    }
  }
  assertEquals(failures, []);
});
