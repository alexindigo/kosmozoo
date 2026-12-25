import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
const { startLifecycleRun, lifecycleUploadGate } = createRequire(import.meta.url)("./e2e/variations-lifecycle.cjs");

Deno.test("lifecycle diagnostics record settled Run without waiting for a held upload", async () => {
  for (const rejects of [false, true]) {
    let resolve, reject;
    const run = new Promise((yes, no) => { resolve = yes; reject = no; });
    const context = { window: {}, store: { handles: { invoke: () => run } } };
    const page = { evaluate: expression => runInNewContext(expression, context) };
    await startLifecycleRun(page, "store");
    assertEquals(context.window.__lifecycleRunOutcome.state, "pending");
    if (rejects) reject(new Error("Run rejected"));
    else resolve({ status: "invalid" });
    await Promise.resolve();
    const outcome = context.window.__lifecycleRunOutcome;
    assertEquals(outcome.state, rejects ? "rejected" : "settled");
    if (rejects) assertEquals(outcome.error, "Error: Run rejected");
    else assertEquals(outcome.value.status, "invalid");
  }
});

Deno.test("lifecycle gate failure reports outcome and visible reason, preserving the failure", async () => {
  const evidence = { outcome: { state: "settled", value: { status: "invalid" } }, messages: "Nothing was sent." };
  const reports = [], failure = new Error("gate not reached");
  const page = { evaluate: () => evidence };
  const error = await assertRejects(() => lifecycleUploadGate(page, "fake", {
    wait: () => { throw failure; }, report: (...args) => reports.push(args),
  }), Error, "gate not reached");
  assertEquals(error, failure);
  assertEquals(reports, [["lifecycle upload gate failure", evidence]]);
  assertEquals(await lifecycleUploadGate(page, "fake", { wait: () => ({ reached: true }) }), { reached: true });
});

Deno.test("lifecycle diagnostics do not mask a gate failure on a closed page", async () => {
  const reports = [];
  await assertRejects(() => lifecycleUploadGate({ evaluate() { throw new Error("Target closed"); } }, "fake", {
    wait() { throw new Error("gate not reached"); }, report: (...args) => reports.push(args),
  }), Error, "gate not reached");
  assertEquals(reports, [["lifecycle diagnostic unavailable", "Target closed"]]);
});
