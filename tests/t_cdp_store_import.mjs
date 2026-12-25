import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
import vm from "node:vm";
const require = createRequire(import.meta.url);
const { CDP, rewriteStoreImports } = require("./e2e/cdp.cjs");
const cached = "globalThis.__kosmozooCdpStoreModule";

for (const quote of ["'", '"']) {
  Deno.test(`store rewrite replaces the exact import with ${quote} quotes`, () => {
    assertEquals(rewriteStoreImports(`(async()=> (await import(${quote}/store/instance.js${quote})).appStore)()`),
      `(async()=> (${cached}).appStore)()`);
  });
}

Deno.test("store rewrite replaces several imports but leaves other modules and syntax alone", () => {
  const expression = `(async()=> [await import('/store/instance.js'), await import("/store/instance.js"),
    await import('/other.js'), import('/store/instance.js'), await import ("/store/instance.js")])()`;
  assertEquals(rewriteStoreImports(expression), `(async()=> [${cached}, ${cached},
    await import('/other.js'), import('/store/instance.js'), await import ("/store/instance.js")])()`);
});

Deno.test("store rewrite leaves quoted text, escapes, comments and non-keywords intact", () => {
  const text = [
    `"await import('/store/instance.js')"`,
    `'await import("/store/instance.js")'`,
    `"escaped \\" await import('/store/instance.js')"`,
    "`await import('/store/instance.js')`",
    "// await import('/store/instance.js')\n",
    '/* await import("/store/instance.js") */',
    "notawait import('/store/instance.js')",
  ].join(";\n");
  assertEquals(rewriteStoreImports(text), text);
  assertEquals(rewriteStoreImports(text + "\nawait import('/store/instance.js')"), text + "\n" + cached);
});

function storePage({ droppedImports = 0, droppedImportReplies = 0, commandError, importError } = {}) {
  const page = Object.create(CDP.prototype);
  const calls = [], requests = [], modules = [];
  let context;
  function navigate() {
    context = vm.createContext({ effects: 0 });
    context.loadStore = () => {
      if (importError) return Promise.reject(new Error(importError));
      if (droppedImports-- > 0) return Promise.reject(new Error("Promise was collected"));
      const module = { appStore: { name: `module-${modules.length}` } };
      modules.push(module);
      return Promise.resolve(module);
    };
  }
  navigate();
  page.sendRaw = async (method, params) => {
    assertEquals(method, "Runtime.evaluate");
    assertEquals(params.awaitPromise, true);
    calls.push(params.expression);
    requests.push(params);
    // Execute the expressions in a document-like context. Only the external
    // module loader is substituted; the driver owns caching and retry behavior.
    const expression = params.expression.replaceAll("import('/store/instance.js')", "loadStore()");
    const value = await vm.runInContext(expression, context);
    const isCommand = params.expression.includes("globalThis.effects++");
    if (!isCommand && droppedImportReplies-- > 0) throw new Error("Promise was collected");
    if (isCommand && commandError) throw new Error(commandError);
    return { result: { value } };
  };
  return { page, calls, requests, modules, navigate, effects: () => context.effects };
}

const command = `(async()=> {
  const {appStore} = await import('/store/instance.js');
  globalThis.effects++;
  return appStore.name;
})()`;

Deno.test("CDP retains the store in the document and imports again after navigation", async () => {
  const script = storePage();
  assertEquals(await script.page.evaluate(command), "module-0");
  assertEquals(await script.page.evaluate(command), "module-0");
  assertEquals(script.modules.length, 1);
  assertEquals(script.effects(), 2);
  script.navigate();
  assertEquals(await script.page.evaluate(command), "module-1");
  assertEquals(script.modules.length, 2);
  assertEquals(script.effects(), 1);
});

Deno.test("CDP repeats only a collected import, then invokes the command exactly once", async () => {
  const script = storePage({ droppedImports: 1 });
  assertEquals(await script.page.evaluate(command), "module-0");
  assertEquals(script.calls.length, 3);
  assertEquals(script.calls[0], script.calls[1]);
  assertEquals(script.calls[2], rewriteStoreImports(command));
  assertEquals(script.effects(), 1);
});

Deno.test("CDP reuses a completed import when its preparation reply was collected", async () => {
  const script = storePage({ droppedImportReplies: 1 });
  assertEquals(await script.page.evaluate(command), "module-0");
  assertEquals(script.calls.length, 3);
  assertEquals(script.modules.length, 1);
  assertEquals(script.effects(), 1);
});

Deno.test("CDP direct Runtime.evaluate shares import preparation and preserves user gestures", async () => {
  const script = storePage();
  const result = await script.page.send("Runtime.evaluate", {
    expression: command, awaitPromise: true, returnByValue: true, userGesture: true,
  });
  assertEquals(result.result.value, "module-0");
  assertEquals(script.requests.length, 2);
  assertEquals(script.requests[1], {
    expression: rewriteStoreImports(command), awaitPromise: true, returnByValue: true, userGesture: true,
  });
  assertEquals(script.effects(), 1);
});

Deno.test("CDP never retries a command whose promise was collected after its effect", async () => {
  const script = storePage({ commandError: "Promise was collected" });
  await assertRejects(() => script.page.evaluate(command), Error, "Promise was collected");
  assertEquals(script.calls.length, 2);
  assertEquals(script.effects(), 1);
});

Deno.test("CDP propagates other import errors before invoking the command", async () => {
  const script = storePage({ importError: "Cannot find context with specified id" });
  await assertRejects(() => script.page.evaluate(command), Error, "Cannot find context");
  assertEquals(script.calls.length, 1);
  assertEquals(script.effects(), 0);
});

Deno.test("CDP bounds repeated import collection without invoking the command", async () => {
  const script = storePage({ droppedImports: Infinity });
  await assertRejects(() => script.page.ensureStoreModule(0), Error, "Promise was collected");
  assertEquals(script.calls.length, 1);
  assertEquals(script.effects(), 0);
});
