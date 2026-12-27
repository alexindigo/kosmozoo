import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { CDP } = require("./e2e/cdp.cjs");

function heldPage({ initial, settled, waitError, releaseError } = {}) {
  const page = Object.create(CDP.prototype), calls = [];
  page.sendRaw = async (method, params, options) => {
    calls.push({ method, params, options });
    if (method === "Runtime.evaluate") {
      // An unowned pending promise can disappear during collection.
      if (params.awaitPromise) throw new Error("Promise was collected");
      return initial ?? { result: { type: "object", subtype: "promise", objectId: "pending" } };
    }
    if (method === "Runtime.awaitPromise") {
      if (waitError) throw new Error(waitError);
      return settled ?? { result: { type: "number", value: 7 } };
    }
    if (method === "Runtime.callFunctionOn") return settled;
    if (method === "Runtime.releaseObject") {
      if (releaseError) throw new Error(releaseError);
      return {};
    }
    throw new Error(`Unexpected method ${method}`);
  };
  return { page, calls };
}

for (const expression of [
  "(async()=>await fetch('/bytes'))()",
  "(async()=>await file.arrayBuffer())()",
  "(async()=>await import('/store/instance.js'))()",
  '(async()=>await import("/store/instance.js"))()',
  "(async()=>await import('/other.js'))()",
  "(async()=>await new Promise(requestAnimationFrame))()",
  `/* await import('/store/instance.js') */ (async()=> "await import('/store/instance.js')")()`,
]) {
  Deno.test(`CDP holds and executes exactly once without rewriting: ${expression}`, async () => {
    const { page, calls } = heldPage();
    assertEquals(await page.evaluate(expression), 7);
    assertEquals(calls.map(call => call.method), ["Runtime.evaluate", "Runtime.awaitPromise", "Runtime.releaseObject"]);
    assertEquals(calls[0].params, { expression, awaitPromise: false, returnByValue: false });
    assertEquals(calls[1].params.promiseObjectId, "pending");
    assertEquals(calls[1].params.returnByValue, true);
    assertEquals(calls[1].options.timeoutMs, 300000);
    assertEquals(calls[1].options.description.includes(expression), true);
    assertEquals(calls[2].params, { objectId: "pending" });
  });
}

Deno.test("CDP direct evaluate preserves gesture and context options while owning its wait", async () => {
  const { page, calls } = heldPage();
  const params = { expression: "command()", awaitPromise: true, returnByValue: true,
    userGesture: true, contextId: 42, objectGroup: "commands", generatePreview: true };
  assertEquals(await page.send("Runtime.evaluate", params), { result: { type: "number", value: 7 } });
  assertEquals(calls[0].params, { ...params, awaitPromise: false, returnByValue: false });
  assertEquals(calls[1].params.generatePreview, true);
});

for (const result of [
  { type: "number", value: 0 }, { type: "boolean", value: false },
  { type: "undefined" }, { type: "object", subtype: "null", value: null },
  { type: "number", unserializableValue: "NaN" },
]) {
  Deno.test(`CDP synchronous primitive preserves ${JSON.stringify(result)}`, async () => {
    const { page, calls } = heldPage({ initial: { result } });
    assertEquals(await page.send("Runtime.evaluate", { expression: "value", awaitPromise: true, returnByValue: true }), { result });
    assertEquals(calls.length, 1);
  });
}

Deno.test("CDP serializes a synchronous object by handle without repeating effects", async () => {
  const settled = { result: { type: "object", value: { value: 7 } } };
  const { page, calls } = heldPage({ initial: { result: { type: "object", objectId: "value" } }, settled });
  assertEquals(await page.evaluate("effect(); ({value:7})"), { value: 7 });
  assertEquals(calls.map(call => call.method), ["Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.releaseObject"]);
  assertEquals(calls[1].params.objectId, "value");
  assertEquals(calls[1].params.functionDeclaration, "function() { return this; }");
});

Deno.test("CDP leaves explicitly requested synchronous object handles with the caller", async () => {
  const initial = { result: { type: "object", objectId: "caller-owned" } };
  const { page, calls } = heldPage({ initial });
  assertEquals(await page.send("Runtime.evaluate", { expression: "object", awaitPromise: true, returnByValue: false }), initial);
  assertEquals(calls.length, 1);
});

Deno.test("CDP releases the promise but not its explicitly requested resolved object handle", async () => {
  const settled = { result: { type: "object", objectId: "caller-owned" } };
  const { page, calls } = heldPage({ settled });
  assertEquals(await page.send("Runtime.evaluate", { expression: "promise", awaitPromise: true, returnByValue: false }), settled);
  assertEquals(calls.at(-1).params.objectId, "pending");
});

for (const async of [false, true]) {
  Deno.test(`CDP propagates ${async ? "rejected" : "thrown"} page errors and releases the acquired handle`, async () => {
    const exception = { result: { type: "object", objectId: "error" },
      exceptionDetails: { text: "Uncaught", exception: { description: "Error: original page error" } } };
    const { page, calls } = heldPage(async ? { settled: exception } : { initial: exception });
    await assertRejects(() => page.evaluate("effect(); throwError()"), Error, "original page error");
    assertEquals(calls.filter(call => call.method === "Runtime.evaluate").length, 1);
    assertEquals(calls.at(-1).method, "Runtime.releaseObject");
  });
}

for (const message of ["Promise was collected", "Execution context was destroyed.", "Cannot find context with specified id", "Inspected target navigated or closed", "command timed out"]) {
  Deno.test(`CDP never replays a failed command and preserves its cause: ${message}`, async () => {
    const { page, calls } = heldPage({ waitError: message, releaseError: "Could not find object with given id" });
    const error = await assertRejects(() => page.evaluate("effect()"), Error, message);
    assertEquals(error.cause.message, message);
    assertEquals(calls.filter(call => call.method === "Runtime.evaluate").length, 1);
    assertEquals(calls.at(-1).method, "Runtime.releaseObject");
  });
}

Deno.test("CDP uses each new document's expression unchanged, with no store cache", async () => {
  const { page, calls } = heldPage();
  const expression = "(async()=> (await import('/store/instance.js')).appStore)()";
  await page.evaluate(expression);
  await page.evaluate(expression);
  assertEquals(calls.filter(call => call.method === "Runtime.evaluate").map(call => call.params.expression), [expression, expression]);
});

Deno.test("CDP non-awaited protocol calls retain their existing options", async () => {
  const { page, calls } = heldPage();
  const params = { expression: "promise", awaitPromise: false, returnByValue: false, userGesture: true };
  await page.send("Runtime.evaluate", params);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].params, params);
});

Deno.test("CDP timeout names the command and removes its outstanding request", async () => {
  const page = Object.create(CDP.prototype);
  Object.assign(page, { id: 0, pending: new Map(), ws: { readyState: 1, send() {} } });
  await assertRejects(() => page.sendRaw("Runtime.awaitPromise", { promiseObjectId: "pending" },
    { timeoutMs: 0, description: "CDP.evaluate uploadFile()" }), Error, "CDP.evaluate uploadFile(): timed out");
  assertEquals(page.pending.size, 0);
});
