import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { assertSummaryTabFrame, tabFromSuffixToRun, observeVariationReplies } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");

Deno.test("unknown presentation publishes typed inputs but no source declaration", async () => {
  const { publishUnknownSourceInfo } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");
  const calls = [];
  await publishUnknownSourceInfo("http://fake", (url, options) => {
    calls.push({ url, options });
    return Promise.resolve(options ? new Response("{}") : Response.json({ LoadImage: { output: ["IMAGE"] }, TypedSource: { output: ["IMAGE"] } }));
  });
  assertEquals(calls.map(call => call.url), ["http://fake/api/object_info", "http://fake/__test/activity"]);
  const info = JSON.parse(calls[1].options.body).objectInfo;
  assertEquals(info.TypedSource, undefined);
  assertEquals(info.LoadImage.output, ["IMAGE"]);
  assertEquals(info.TypedUI.input.required.connection, ["IMAGE", {}]);
  assertEquals(calls[1].options.method, "POST");
  await assertRejects(() => publishUnknownSourceInfo("http://fake", () => Promise.resolve(new Response("", { status: 503 }))), Error, "object info: 503");
});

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
  assertEquals(output.length, 2);
  assertEquals(output[0], "Original scenario failure:");
  assertEquals(output[1].includes('"status":503'), true);
  assertEquals(error.message.includes('"reason":"source unavailable"'), true);
  assertEquals(error.message.includes('"failure":"cancelled"'), true);
  assertEquals(calls.filter(call => call.method === "Network.getResponseBody").length, 2);
  observer.close();
  assertEquals(listeners.size, 0);
});

Deno.test("variation reply diagnostics preserve a failure when the page is gone", async () => {
  const cdp = {
    ws: { addEventListener() {}, removeEventListener() {} },
    send: async () => ({}),
    evaluate() { throw Error("page gone"); },
  };
  const observer = await observeVariationReplies(cdp);
  const error = new Error("original"), output = [];
  await observer.report(error, (...args) => output.push(args));
  assertEquals(error.message, "original");
  assertEquals(output[0][1], error);
  assertEquals(output[1][1].message, "page gone");
  observer.close();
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

Deno.test("preview diagnostic intersects viewport and independently clipping ancestor axes", () => {
  const { clippedPreviewRect } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");
  const rect = { left: -5, top: 5, right: 90, bottom: 120 };
  const viewport = { width: 100, height: 100 };
  assertEquals(clippedPreviewRect(rect, viewport, []), { left: 0, top: 5, right: 90, bottom: 100, width: 90, height: 95 });
  assertEquals(clippedPreviewRect(rect, viewport, [{ box: { left: 20, top: 50, right: 80, bottom: 60 }, x: true, y: false }]),
    { left: 20, top: 5, right: 80, bottom: 100, width: 60, height: 95 });
  assertEquals(clippedPreviewRect(rect, viewport, [{ box: { left: 20, top: 50, right: 80, bottom: 60 }, x: false, y: true }]),
    { left: 0, top: 50, right: 90, bottom: 60, width: 90, height: 10 });
  assertEquals(clippedPreviewRect({ left: 5, right: 10, top: 110, bottom: 120 }, viewport, []).height, 0);
});

Deno.test("preview pointer uses the visible intersection and rejects fully clipped triggers", () => {
  const { previewPointer } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");
  assertEquals(previewPointer({ left: 20, right: 80, top: 50, bottom: 60, width: 60, height: 10 }), { x: 50, y: 55 });
  assertThrows(() => previewPointer({ width: 0, height: 10 }), Error, "no visible area");
  assertThrows(() => previewPointer({ width: 10, height: 0 }), Error, "no visible area");
});

Deno.test("capture readiness requires every visible image while fully clipped lazy images may remain unloaded", () => {
  const { captureImagesReady } = createRequire(import.meta.url)("./e2e/recipe-helpers.cjs");
  const ready = { visible: { width: 10, height: 10 }, complete: true, naturalWidth: 640, pending: false };
  const clipped = { visible: { width: 10, height: 0 }, complete: true, naturalWidth: 0, pending: true };
  assertEquals(captureImagesReady([ready, clipped]), true);
  assertEquals(captureImagesReady([clipped]), false);
  assertEquals(captureImagesReady([]), false);
  for (const changed of [{ complete: false }, { naturalWidth: 0 }, { pending: true }]) {
    assertEquals(captureImagesReady([ready, { ...ready, ...changed }]), false);
  }
});

Deno.test("disabled Run traversal requires its visible reason and reveals every enabled control", async () => {
  const controls = [{ index: 3, label: "Seed" }, { index: 6, label: "Downscale" }];
  let tabs = 0;
  const cdp = {
    evaluate(text) {
      if (text.includes("const side=")) return controls;
      if (text.includes("disabled:run.disabled")) return { disabled: true, visible: true, reason: "TypedSource is not described" };
      if (text.includes('.vz-suffix").focus()')) return null;
      return { focused: true, box: { left: 2, right: 8, top: 2, bottom: 8, width: 6, height: 6 }, visible: { left: 0, right: 10, top: 0, bottom: 10 } };
    },
    keyTrusted() { tabs++; },
  };
  assertEquals((await tabFromSuffixToRun(cdp, { disabledReason: /TypedSource.*not described/ })).length, 2);
  assertEquals(tabs, 2);
  await assertRejects(() => tabFromSuffixToRun(cdp, { disabledReason: /different reason/ }));
});
