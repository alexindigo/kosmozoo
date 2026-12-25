import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
const { settledCount, variationInvoker } = createRequire(import.meta.url)("./e2e/variation-add-helpers.cjs");

function publicationPage(fallback = false) {
  const tasks = [], events = [];
  const count = { textContent: "3", getAttribute: () => busy };
  let busy = "false";
  const enqueue = callback => new Promise(resolve => tasks.push(() => resolve(callback())));
  const context = {
    document: { querySelector: () => count },
    scheduler: fallback ? undefined : { postTask(callback, options) {
      assertEquals(options.priority, "background");
      return enqueue(callback);
    } },
    setTimeout(callback, delay) { assertEquals(delay, 0); enqueue(callback); },
    store: { handles: { invoke() { events.push("run"); return { status: "submitted" }; } } },
  };
  return {
    tasks, events,
    publish() { tasks.push(() => { events.push("publish"); busy = "true"; count.textContent = "--"; }); },
    evaluate: expression => runInNewContext(expression, context),
    async poll(expression) {
      events.push("poll");
      assertEquals(busy, "true", "Never accept the preceding settled count");
      busy = "false"; count.textContent = "7";
      return runInNewContext(expression, context);
    },
  };
}

for (const fallback of [false, true]) {
  Deno.test(`settledCount joins queued publication before reading (${fallback ? "timer" : "scheduler"})`, async () => {
    const page = publicationPage(fallback);
    page.publish();
    const pending = settledCount(page);
    assertEquals(page.events, []);
    assertEquals(page.tasks.length, 2);
    page.tasks.shift()();
    assertEquals(page.events, ["publish"]);
    page.tasks.shift()();
    assertEquals(await pending, "7");
    assertEquals(page.events, ["publish", "poll"]);
  });
}

Deno.test("variationInvoker joins publication before Run, without replay", async () => {
  const page = publicationPage();
  page.publish();
  const pending = variationInvoker(page, "store")("variations.run");
  page.tasks.shift()(); page.tasks.shift()();
  assertEquals((await pending).status, "submitted");
  assertEquals(page.events, ["publish", "poll", "run"]);
});

Deno.test("publication join propagates a closing page without polling", async () => {
  let polls = 0;
  const page = {
    evaluate() { return Promise.reject(new Error("Inspected target navigated or closed")); },
    poll() { polls++; },
  };
  await assertRejects(() => settledCount(page), Error, "Inspected target navigated or closed");
  assertEquals(polls, 0);
});

Deno.test("failed readiness retains its original error when the page closes during diagnostics", async () => {
  let evaluations = 0;
  const page = {
    evaluate() { if (++evaluations > 1) throw new Error("Target closed"); },
    poll() { throw new Error("original readiness failure"); },
  };
  await assertRejects(() => settledCount(page), Error, "original readiness failure");
});
