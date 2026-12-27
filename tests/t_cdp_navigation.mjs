import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { CDP } = require("./e2e/cdp.cjs");

function scriptedPage(steps) {
  const page = Object.create(CDP.prototype);
  let position = 0;
  page.send = async (method, params = {}) => {
    const step = steps[position++];
    assertEquals(method, step?.method, `protocol step ${position}`);
    if (step.params) assertEquals(params, step.params);
    if (step.error) throw new Error(step.error);
    return step.result ?? {};
  };
  return { page, verify() { assertEquals(position, steps.length); } };
}

function frame(loaderId, id = "main") {
  return { method: "Page.getFrameTree", result: { frameTree: { frame: { id, loaderId } } } };
}

function ready(value) {
  return { method: "Runtime.evaluate", params: {
    expression: "document.readyState !== 'loading'", awaitPromise: true, returnByValue: true,
  }, result: { result: { value } } };
}

function reloadSteps(...steps) {
  return [{ method: "Page.enable" }, frame("old"), { method: "Page.reload", params: {} }, ...steps];
}

Deno.test("CDP reload ignores old-complete and other frames until the new document is ready", async () => {
  const script = scriptedPage(reloadSteps(
    frame("old"), frame("new", "other"), frame("new"), ready(false), frame("new"), ready(true),
  ));
  await script.page.reload();
  script.verify();
});

for (const message of ["Execution context was destroyed.", "Cannot find context with specified id", "Inspected target navigated or closed"]) {
  Deno.test(`CDP reload retries transient commit error: ${message}`, async () => {
    const script = scriptedPage(reloadSteps(
      frame("new"), { method: "Runtime.evaluate", error: message }, frame("new"), ready(true),
    ));
    await script.page.reload();
    script.verify();
  });
}

Deno.test("CDP document readiness propagates non-transient errors", async () => {
  const script = scriptedPage(reloadSteps(frame("new"), { method: "Runtime.evaluate", error: "unexpected failure" }));
  await assertRejects(() => script.page.reload(), Error, "unexpected failure");
  script.verify();
});

Deno.test("CDP goto waits for its requested loader", async () => {
  const script = scriptedPage([
    { method: "Page.enable" },
    { method: "Page.navigate", params: { url: "https://example.test/" }, result: { frameId: "main", loaderId: "new" } },
    frame("old"), frame("new"), ready(false), frame("new"), ready(true),
  ]);
  await script.page.goto("https://example.test/");
  script.verify();
});

Deno.test("CDP goto preserves same-document navigation without requiring a new loader", async () => {
  const script = scriptedPage([
    { method: "Page.enable" },
    { method: "Page.navigate", params: { url: "https://example.test/#same" }, result: { frameId: "main" } },
    ready(true),
  ]);
  await script.page.goto("https://example.test/#same");
  script.verify();
});

Deno.test("CDP goto propagates navigation errors before readiness", async () => {
  const script = scriptedPage([
    { method: "Page.enable" },
    { method: "Page.navigate", result: { errorText: "net::ERR_FAILED" } },
  ]);
  await assertRejects(() => script.page.goto("https://example.test/"), Error, "navigation failed: net::ERR_FAILED");
  script.verify();
});

Deno.test("CDP source readiness joins the selected source load before returning", async () => {
  const page = Object.create(CDP.prototype), calls = [];
  let finishLoad, complete = false;
  page.poll = async expression => { calls.push(expression); };
  page.evaluate = expression => {
    calls.push(expression);
    return new Promise(resolve => { finishLoad = resolve; });
  };
  const task = page.readySource('fake').then(() => { complete = true; });
  await Promise.resolve();
  assertEquals(complete, false);
  assertEquals(calls.length, 2);
  assertEquals(calls[0].includes('state.host()==="fake"'), true);
  assertEquals(calls[1].includes('actions.hosts.select("fake")'), true);
  finishLoad(); await task;
  assertEquals(complete, true);
});

Deno.test("CDP evaluate identifies a collected promise without repeating an effect", async () => {
  const expression = "window.effect(); " + "/* long expression */ ".repeat(100);
  const script = scriptedPage([{ method: "Runtime.evaluate", error: "Promise was collected" }]);
  const error = await assertRejects(() => script.page.evaluate(expression), Error, "Promise was collected");
  assertEquals(error.message.includes("window.effect();"), true);
  assertEquals(error.message.length < 300, true);
  script.verify();
});

for (const message of ["Promise was collected", "Execution context was destroyed.", "Cannot find context with specified id", "Inspected target navigated or closed"]) {
  Deno.test(`CDP poll repeats a read after transient evaluation failure: ${message}`, async () => {
    const script = scriptedPage([
      { method: "Runtime.evaluate", error: message },
      { method: "Runtime.evaluate", result: { result: { value: false } } },
      { method: "Runtime.evaluate", result: { result: { value: "ready" } } },
    ]);
    assertEquals(await script.page.poll("window.ready", 10000, 0, { firstLoad: "counts" }), "ready");
    script.verify();
  });
}

Deno.test("CDP poll does not retry ordinary evaluation errors", async () => {
  const script = scriptedPage([{ method: "Runtime.evaluate", error: "unexpected failure" }]);
  await assertRejects(() => script.page.poll("window.ready", 10000, 50, { firstLoad: "counts" }), Error, "unexpected failure");
  script.verify();
});

Deno.test("CDP poll retains its deadline and cause when every promise is collected", async () => {
  const page = Object.create(CDP.prototype);
  let calls = 0;
  page.send = async () => { calls++; throw new Error("Promise was collected"); };
  const error = await assertRejects(() => page.poll("window.ready", 0, 1, { firstLoad: "counts" }), Error, "poll timeout");
  assertEquals(error.message.includes("window.ready"), true);
  assertEquals(error.cause?.message.includes("Promise was collected"), true);
  assertEquals(calls > 0, true);
});
