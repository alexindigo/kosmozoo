import { assertEquals, assertRejects, assertMatch } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { CDP } = require("./e2e/cdp.cjs");

function focusPage(states) {
  const page = Object.create(CDP.prototype), calls = [];
  let time = 0, index = 0;
  page.pollNow = () => time;
  page.pollReadStat = () => null;
  page.pollSleep = async ms => { calls.push("wait"); time += ms; };
  page.send = async method => { calls.push(method); await Promise.resolve(); calls.push("ack"); };
  page.evaluate = async expression => {
    calls.push(expression);
    assertEquals(expression, "document.hasFocus()");
    return states[Math.min(index++, states.length - 1)];
  };
  return { page, calls };
}

Deno.test("CDP focus waits for delayed focus after the front acknowledgement", async () => {
  const { page, calls } = focusPage([false, false, true]);
  await page.focus();
  calls.push("clipboard");
  assertEquals(calls, ["Page.bringToFront", "ack", "document.hasFocus()", "wait",
    "document.hasFocus()", "wait", "document.hasFocus()", "clipboard"]);
});

Deno.test("CDP focus fails clearly when focus never arrives", async () => {
  const { page, calls } = focusPage([false]);
  const error = await assertRejects(() => page.focus(), Error,
    "Document focus was not established after Page.bringToFront");
  assertMatch(error.cause.message, /poll timeout \(10000ms\).*document.hasFocus/);
  assertEquals(calls.filter(call => call === "Page.bringToFront").length, 1);
  assertEquals(calls.slice(0, 3), ["Page.bringToFront", "ack", "document.hasFocus()"]);
});

Deno.test("CDP focus accepts already focused documents without waiting", async () => {
  const { page, calls } = focusPage([true]);
  await page.focus();
  assertEquals(calls, ["Page.bringToFront", "ack", "document.hasFocus()"]);
});

Deno.test("CDP clipboard poll propagates unfocused read errors without retrying", async () => {
  const { page, calls } = focusPage([false]);
  const error = new Error("NotAllowedError: Failed to execute 'readText' on 'Clipboard': Document is not focused.");
  page.evaluate = async expression => { calls.push(expression); throw error; };
  const expression = "navigator.clipboard.readText()";
  assertEquals(await assertRejects(() => page.poll(expression, 10000, 50, { firstLoad: "counts" })), error);
  assertEquals(calls, [expression]);
});
