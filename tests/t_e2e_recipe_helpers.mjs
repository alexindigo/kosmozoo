import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { assertSummaryTabFrame, tabFromSuffixToRun, observeVariationReplies } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");

Deno.test("image pixel observation waits for decode before drawing", async () => {
  const { decodedImagePixel } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");
  const events = [], gate = Promise.withResolvers();
  const image = { decode() { events.push("decode"); return gate.promise; } };
  const canvas = { getContext() { return {
    drawImage(received) { assertEquals(received, image); events.push("draw"); },
    getImageData() { return { data: [40, 160, 60, 255] }; },
  }; } };
  const result = decodedImagePixel(image, () => canvas);
  assertEquals(events, ["decode"]);
  gate.resolve();
  assertEquals(await result, [40, 160, 60, 255]);
  assertEquals(events, ["decode", "draw"]);
  assertEquals([canvas.width, canvas.height], [1, 1]);
  await assertRejects(() => decodedImagePixel({ decode() { return Promise.reject(new Error("decode failed")); } }, () => canvas), Error, "decode failed");
});

Deno.test("retained draft compares the destination while asserting its exact Run-owned representation", () => {
  const { retainedRunOnSnapshot } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");
  const rest = [["text", "kept", null]];
  const idle = { fields: [...rest, ["Run on", "fake", null]], fixed: [], files: true };
  const running = { fields: rest, fixed: ["Run on fake"], files: true };
  assertEquals(retainedRunOnSnapshot(idle, false), retainedRunOnSnapshot(running, true));
  assertEquals(retainedRunOnSnapshot(idle, false).fields[0], ["Run on", "fake", null]);
  assertThrows(() => retainedRunOnSnapshot(idle, true));
  assertThrows(() => retainedRunOnSnapshot(running, false));
  assertThrows(() => retainedRunOnSnapshot({ ...running, fixed: ["Run on other"] }, true));
  assertThrows(() => retainedRunOnSnapshot({ ...idle, fields: [...rest, ["Run on", "other", null]] }, false));
});

Deno.test("summary Tab proof rejects wrong focus, collapsed and clipped controls on every edge", () => {
  const frame = {
    focused: true,
    box: { left: 10, right: 30, top: 10, bottom: 30, width: 20, height: 20 },
    visible: { left: 0, right: 40, top: 0, bottom: 40 },
  };
  assertSummaryTabFrame(frame);
  assertThrows(() => assertSummaryTabFrame({ ...frame, focused: false }));
  for (const [key, value] of Object.entries({ left: -2, right: 42, top: -2, bottom: 42, width: 0, height: 0 })) {
    assertThrows(() => assertSummaryTabFrame({ ...frame, box: { ...frame.box, [key]: value } }));
  }
});

Deno.test("variation diagnostics record only actual plan/probe replies including failed bodies and visible reasons", async () => {
  const listeners = new Set(), calls = [];
  const cdp = {
    ws: { addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) },
    evaluate: () => ({ reason: "source unavailable" }),
    async send(method, params) {
      calls.push({ method, params });
      if (method !== "Network.getResponseBody") return {};
      if (params.requestId === "failed") throw new Error("body unavailable");
      return { body: "eyJjb3VudCI6MH0=", base64Encoded: true };
    },
  };
  const observer = await observeVariationReplies(cdp);
  const emit = (method, params) => { for (const listener of listeners) listener({ data: JSON.stringify({ method, params }) }); };
  for (const [id, suffix] of [["plan", "plan"], ["failed", "probe/fake%3Aa.png"], ["other", "history"]]) {
    emit("Network.responseReceived", { requestId: id, response: { url: "http://engine/api/features/variations/" + suffix, status: id === "failed" ? 503 : 200 } });
    emit("Network.loadingFinished", { requestId: id });
  }
  const replies = await observer.snapshot();
  assertEquals(replies.length, 2);
  assertEquals(replies[0].body, '{"count":0}');
  assertEquals(replies[1].bodyError, "body unavailable");
  emit("Network.loadingFailed", { requestId: "failed", errorText: "cancelled" });
  const error = new Error("catalogue missing");
  const output = [];
  await observer.report(error, line => output.push(line));
  assertEquals(output.length, 1);
  assertEquals(output[0].includes('"status":503'), true);
  assertEquals(error.message.includes('"reason":"source unavailable"'), true);
  assertEquals(error.message.includes('"failure":"cancelled"'), true);
  assertEquals(calls.filter(call => call.method === "Network.getResponseBody").length, 2);
  observer.close();
  assertEquals(listeners.size, 0);
});

Deno.test("summary traversal uses native Tab for every enabled intermediate control before Run", async () => {
  const controls = [{ index: 3, label: "Seed" }, { index: 6, label: "Downscale" }, { index: 7, label: "Upscale" }, { index: 8, label: "Run", run: true }];
  const calls = [];
  const cdp = {
    evaluate(text) {
      calls.push(text);
      if (calls.length === 1) return controls;
      if (text.includes('.vz-suffix").focus()')) return null;
      return { focused: true, box: { left: 2, right: 8, top: 2, bottom: 8, width: 6, height: 6 }, visible: { left: 0, right: 10, top: 0, bottom: 10 } };
    },
    keyTrusted(key, options) { calls.push({ key, options }); },
  };
  assertEquals((await tabFromSuffixToRun(cdp)).length, 4);
  assertEquals(calls.filter(call => typeof call !== "string"), controls.map(() => ({ key: "Tab", options: { vk: 9 } })));
  assertEquals(calls.filter(call => typeof call === "string" && call.includes(".focus()")).length, 1);
  await assertRejects(() => tabFromSuffixToRun({ evaluate: () => controls.slice(0, -1) }), Error, "Run must be enabled");
});
