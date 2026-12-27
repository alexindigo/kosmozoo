import * as BabelNS from "@babel/core";
import { assert, assertEquals } from "jsr:@std/assert";
import { serveStatic } from "../src/static.mjs";

const Babel = BabelNS.parseSync ? BabelNS : BabelNS.default;
const root = new URL("../", import.meta.url);
const browser = "http://kosmozoo.invalid";

async function* clientSources(dir) {
  for await (const entry of Deno.readDir(new URL(dir, root))) {
    const path = dir + entry.name;
    if (entry.isDirectory) yield* clientSources(path + "/");
    else if (entry.isFile && /\.(?:[cm]?js|jsx|tsx?)$/.test(path)) yield path;
  }
}

function staticSpecifiers(text, path) {
  const plugins = [];
  if (/\.[jt]sx$/.test(path)) plugins.push("jsx");
  if (/\.tsx?$/.test(path)) plugins.push("typescript");
  const ast = Babel.parseSync(text, { babelrc: false, configFile: false, sourceType: "unambiguous", parserOpts: { plugins } });
  return ast.program.body.filter(node => node.source).map(node => node.source.value);
}

async function checkSharedImports(imports) {
  const pending = new Map(), visited = new Set();
  for (const dir of ["client-solid/", "client/"]) {
    for await (const path of clientSources(dir)) {
      const text = await Deno.readTextFile(new URL(path, root));
      for (const specifier of staticSpecifiers(text, path)) {
        if (specifier.startsWith("/shared/")) pending.set(specifier, path);
      }
    }
  }
  assert(pending.size > 0, "expected browser entry points into /shared");
  for (const [path, importer] of pending) {
    visited.add(path);
    const response = await serveStatic(path);
    const text = await response.text();
    const importedBy = `${path}, imported by ${importer}`;
    assertEquals(response.status, 200, importedBy);
    assert(response.headers.get("content-type")?.includes("javascript"), importedBy);
    assertEquals(imports[path], `./src/${path.slice("/shared/".length)}`, importedBy);
    for (const specifier of staticSpecifiers(text, path)) {
      if (!specifier.startsWith("/shared/") && !specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      const dependency = new URL(specifier, browser + path).pathname;
      if (dependency.startsWith("/shared/") && !visited.has(dependency) && !pending.has(dependency)) {
        pending.set(dependency, path);
      }
    }
  }
}

Deno.test("browser: static client /shared imports and their dependencies are served and aliased", async () => {
  const { imports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
  await checkSharedImports(imports);
});
