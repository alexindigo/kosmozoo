import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const adapters = require("./e2e/qualification-cases.cjs");
const checkbox = require("./e2e/variations-checkbox.cjs");
const { primaryFakeOrigin } = require("./e2e/unseen-final.cjs");
const scaling = require("./e2e/variations-input-scaling.cjs");

Deno.test("parameter adapter prepares stock numeric row and forwards compatibility parameters", async () => {
  const page = {}, calls = [], check = () => {};
  await adapters.runAdapter("parameter-removal", { page, engine: "http://engine", evidence: "disk", check }, {
    prepareParameterRow: (...args) => calls.push(["prepare", ...args]),
    checkbox: args => calls.push(["checkbox", args]),
  });
  assertEquals(calls, [["prepare", page, "http://engine", "9.denoise"], ["checkbox", { cdp: page, check, parameterId: "9.denoise" }]]);
  assertThrows(() => adapters.adapterOptions("missing"), Error, "Unknown qualification adapter");
});

Deno.test("parameter preparation invokes the stock target and real catalogue add", async () => {
  const calls = [], page = {
    goto: url => calls.push(["goto", url]), poll: probe => calls.push(["poll", probe]),
    evaluate: probe => { calls.push(["evaluate", probe]); return false; }, clickAt: selector => calls.push(["click", selector]),
  };
  await adapters.prepareParameterRow(page, "http://engine", "9.denoise");
  assertEquals(calls[0], ["goto", "http://engine/#fake"]);
  assert(calls.some(([kind, value]) => kind === "evaluate" && value.includes("variations.open") && value.includes("fake:flux-controlnet.png")));
  assert(calls.some(([kind, value]) => kind === "click" && value === '[data-catalogue-id="9.denoise"] .vz-catalogue-add'));
});

Deno.test("parameterId compatibility reaches shared pointer/Space removal and catalogue re-add owner", async () => {
  const calls = [], reports = [], geometry = { header: { right: 40 }, button: { right: 40, width: 24, height: 24 },
    gaps: [4, 4, 4, 4], checkboxes: 0, native: true, enabled: true, name: "Remove Denoise" };
  const cdp = {
    evaluate: probe => probe.includes("getBoundingClientRect") ? geometry : false,
    clickAt: selector => calls.push(["pointer", selector]), poll: probe => calls.push(["poll", probe]),
    keyTrusted: (...args) => calls.push(["key", ...args]),
  };
  await checkbox({ cdp, check: (...args) => reports.push(args), parameterId: "9.denoise", size: 999, selector: "unused-obsolete-checkbox" });
  assertEquals(calls.filter(([kind]) => kind === "pointer").map(([, selector]) => selector),
    ['[data-param-key="9.denoise"] .vz-parameter-remove', '[data-catalogue-id="9.denoise"] .vz-catalogue-add', '[data-catalogue-id="9.denoise"] .vz-catalogue-add']);
  assertEquals(calls.filter(([kind]) => kind === "key"), [["key", " ", { code: "Space", vk: 32 }]]);
  assertEquals(calls.filter(([kind, probe]) => kind === "poll" && probe.includes("getClientRects")).length, 2);
  assert(reports[0][0].startsWith("parameter removal:")); assertEquals(reports[0][1], true);
});

Deno.test("unseen adapter forwards native viewport and callable full capture without dropping consumer values", async () => {
  const page = {}, calls = [], capture = () => {};
  await adapters.runAdapter("unseen-native-capture", { page, evidence: "disk" }, {
    captureFullPage: (...args) => { calls.push(args); return capture; },
    unseen: (...args) => calls.push(args),
  });
  assertEquals(calls, [[page, "disk"], [page, { nativeViewport: true, captureFull: capture }]]);
  let received;
  await adapters.runAdapter("judgment-native-capture", { page, engine: "http://engine", evidence: "disk" }, {
    captureFullPage: () => capture, judgments: options => { received = options; },
  });
  assertEquals(received, { page, engine: "http://engine", evidence: "disk", nativeViewport: true, captureFull: capture });
});

Deno.test("full capture persists the complete browser surface and corresponding consumer observation", async () => {
  const root = await Deno.makeTempDir({ prefix: "qualification-capture-" }), calls = [];
  try {
    const page = { send: (method, args) => {
      calls.push([method, args]);
      return method === "Page.getLayoutMetrics" ? { cssContentSize: { width: 1800, height: 2400 } } : { data: btoa("capture bytes") };
    } };
    await adapters.captureFullPage(page, root)("retained", { unseen: true });
    assertEquals(calls[1], ["Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1800, height: 2400, scale: 1 } }]);
    assertEquals(await Deno.readTextFile(root + "/retained-full.png"), "capture bytes");
    assertEquals(JSON.parse(await Deno.readTextFile(root + "/retained-full.json")), { unseen: true });
    await adapters.captureFullPage(page, root)("judgment");
    assertEquals(await Deno.readTextFile(root + "/judgment-full.png"), "capture bytes");
    assertEquals([...Deno.readDirSync(root)].filter(entry => entry.name === "judgment-full.json"), []);
  } finally { await Deno.remove(root, { recursive: true }); }
});

Deno.test("adapter preflight rejects unknown inputs and releases its page after scenario/error collector failures", async () => {
  await assertRejects(() => adapters.main("bad", {}), Error, "Unknown");
  await assertRejects(() => adapters.main("parameter-removal", {}), Error, "required");
  for (const failing of ["scenario", "collector", "page-errors", "none"]) {
    let closed = 0;
    const ports = { launch: () => ({ close: () => closed++ }),
      collectPageErrors: () => { if (failing === "collector") throw Error("collector"); return failing === "page-errors" ? ["error"] : []; },
      runAdapter: () => { if (failing === "scenario") throw Error("scenario"); },
    };
    const run = () => adapters.main("parameter-removal", { E2E_ENGINE: "http://engine", E2E_EVIDENCE: "disk" }, ports);
    if (failing === "none") await run(); else await assertRejects(run);
    assertEquals(closed, 1);
  }
  assertThrows(() => adapters.assertCheck("consumer", false), Error, "consumer");
});

Deno.test("explicit nonadjacent primary and scaling evidence inputs retain historical fallbacks", () => {
  assertEquals(primaryFakeOrigin({ E2E_PRIMARY_FAKE: "http://127.0.0.1:18261", E2E_FAKE: "http://127.0.0.1:18262" }), "http://127.0.0.1:18261");
  assertEquals(primaryFakeOrigin({ E2E_PRIMARY_FAKE: "http://127.0.0.1:19912", E2E_FAKE: "http://127.0.0.1:19911" }), "http://127.0.0.1:19912");
  assertEquals(primaryFakeOrigin({ E2E_FAKE: "http://127.0.0.1:20482" }), "http://127.0.0.1:20481");
  assertEquals(primaryFakeOrigin({}), "http://127.0.0.1:20481");
  assertEquals(scaling.inputScalingPaths({ E2E_INPUT_SCALING_OUTPUT: "/work/run/capture", E2E_INPUT_SCALING_BASELINE: "/work/run/baseline" }),
    { output: "/work/run/capture", baseDir: "/work/run/baseline" });
  assert(scaling.inputScalingPaths({}).output.endsWith("/evidence/input-scaling-capture"));
  assert(scaling.inputScalingPaths({}).baseDir.endsWith("/evidence/red-base/evidence/input-scaling-capture"));
});
