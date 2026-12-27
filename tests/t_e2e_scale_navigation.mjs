import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { navigateWithSlowData } = require("./e2e/scale-navigation.cjs");

function navigationPage(fail = false) {
  const calls = [];
  const original = () => {};
  const page = {
    ws: { onmessage: original },
    async send(method, params) { calls.push([method, params]); },
    async goto(url) {
      calls.push(["navigate", url]);
      page.ws.onmessage({ data: JSON.stringify({
        method: "Fetch.requestPaused", params: { requestId: "inventory" },
      }) });
    },
    async poll(expression, timeout, interval, options) {
      calls.push(["modules", options]);
      if (fail) throw new Error("modules failed");
    },
  };
  return { page, calls, original };
}

Deno.test("scale navigation loads modules before throttling and releasing inventory on each navigation", async () => {
  const { page, calls, original } = navigationPage();
  for (const url of ["http://engine/#comfyui", "http://engine/#anton"]) {
    calls.length = 0;
    await navigateWithSlowData(page, url, 6000000);
    assertEquals(calls, [
      ["Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
      ["Fetch.enable", { patterns: [{ urlPattern: "*/api/collections/*/entries?inventory=1*", requestStage: "Request" }] }],
      ["navigate", url],
      ["modules", { firstLoad: "counts" }],
      ["Network.emulateNetworkConditions", { offline: false, latency: 3, downloadThroughput: 6000000, uploadThroughput: 3000000 }],
      ["Fetch.continueRequest", { requestId: "inventory" }],
      ["Fetch.disable", undefined],
    ]);
    assertEquals(page.ws.onmessage, original);
  }
});

Deno.test("scale navigation releases interception and restores event delivery after module failure", async () => {
  const { page, calls, original } = navigationPage(true);
  await assertRejects(() => navigateWithSlowData(page, "http://engine", 6000000), Error, "modules failed");
  assertEquals(calls.at(-1), ["Fetch.disable", undefined]);
  assertEquals(calls.some(([method]) => method === "Fetch.continueRequest"), false);
  assertEquals(page.ws.onmessage, original);
});
