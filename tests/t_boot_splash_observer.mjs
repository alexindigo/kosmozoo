import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { observeFirstChrome, appStylesApplied } = require("./e2e/boot-splash.cjs");

function fakeDocument() {
  const elements = new Map();
  let deliver, observed, disconnected = 0, time = 0;
  const environment = {
    document: { querySelector: selector => elements.get(selector) ?? null },
    MutationObserver: class {
      constructor(callback) { deliver = callback; }
      observe(target, options) { observed = { target, options }; }
      disconnect() { disconnected++; }
    },
    getComputedStyle: element => element,
    performance: { now: () => time },
  };
  return {
    environment, elements, deliver: () => deliver(), observed: () => observed,
    disconnected: () => disconnected, time: value => { time = value; },
  };
}

Deno.test("boot observer records visibility and four colours at first chrome insertion", () => {
  const fake = fakeDocument();
  fake.elements.set("#bootSplash", { display: "flex", backgroundColor: "rgb(17, 17, 17)", color: "rgb(221, 221, 221)" });
  fake.elements.set(".boot-spinner", { borderRightColor: "rgb(51, 51, 51)", borderTopColor: "rgb(119, 119, 119)" });
  observeFirstChrome(fake.environment);
  assertEquals(fake.observed(), { target: fake.environment.document, options: { childList: true, subtree: true } });
  fake.deliver();
  assertEquals(fake.environment.__bootFirstChrome, undefined);
  fake.time(4200);
  fake.elements.set("#chrome", {});
  fake.deliver();
  const first = fake.environment.__bootFirstChrome;
  assertEquals(first, {
    at: 4200, splashPresent: true, splashDisplay: "flex",
    colours: ["rgb(17, 17, 17)", "rgb(221, 221, 221)", "rgb(51, 51, 51)", "rgb(119, 119, 119)"],
  });
  assertEquals(fake.disconnected(), 1);
  // Timer retirement and later observation cannot rewrite the recorded event.
  fake.time(9000);
  fake.elements.delete("#bootSplash");
  fake.elements.delete(".boot-spinner");
  fake.deliver();
  assertEquals(fake.environment.__bootFirstChrome, first);
  assertEquals(fake.disconnected(), 1);
});

Deno.test("boot observer records a real missing splash instead of concealing wrong order", () => {
  const fake = fakeDocument();
  observeFirstChrome(fake.environment);
  fake.elements.set("#chrome", {});
  fake.time(6000);
  fake.deliver();
  assertEquals(fake.environment.__bootFirstChrome, {
    at: 6000, splashPresent: false, splashDisplay: null, colours: null,
  });
  assertEquals(fake.disconnected(), 1);
});

Deno.test("boot observer retains hidden splash state for the existing assertion", () => {
  const fake = fakeDocument();
  fake.elements.set("#chrome", {});
  fake.elements.set("#bootSplash", { display: "none", backgroundColor: "a", color: "b" });
  fake.elements.set(".boot-spinner", { borderRightColor: "c", borderTopColor: "d" });
  observeFirstChrome(fake.environment);
  assertEquals(fake.environment.__bootFirstChrome.splashPresent, true);
  assertEquals(fake.environment.__bootFirstChrome.splashDisplay, "none");
  assertEquals(fake.environment.__bootFirstChrome.colours, ["a", "b", "c", "d"]);
  assertEquals(fake.disconnected(), 1);
});

Deno.test("boot palette waits for the released app stylesheet to apply", () => {
  const fake = fakeDocument();
  assertEquals(appStylesApplied(fake.environment.document), false);
  const link = { sheet: null, media: "print" };
  fake.elements.set('link[data-app-style][href="/css/app.css"]', link);
  assertEquals(appStylesApplied(fake.environment.document), false);
  link.sheet = {};
  assertEquals(appStylesApplied(fake.environment.document), false);
  link.media = "all";
  assertEquals(appStylesApplied(fake.environment.document), true);
});
