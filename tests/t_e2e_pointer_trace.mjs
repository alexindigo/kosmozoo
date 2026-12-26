import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { observePointerTargets, hoverAt, settleFeed } = createRequire(import.meta.url)("./e2e/pointer-trace.cjs");

Deno.test("hover specifies no changed or pressed mouse button", async () => {
  const calls = [];
  await hoverAt({ mouse: (...args) => calls.push(args) }, 13, 136);
  assertEquals(calls, [["mouseMoved", 13, 136, { button: "none", buttons: 0 }]]);
});

Deno.test("rail browsing waits for the prior feed gesture and its render before moving on", async () => {
  const events = [];
  let finishSettle, started;
  const pending = new Promise(resolve => { finishSettle = resolve; });
  const observed = new Promise(resolve => { started = resolve; });
  const done = settleFeed({
    async evaluate(expression) {
      assertEquals(expression.includes("requestAnimationFrame"), true);
      events.push("frame");
    },
    async poll(expression) {
      assertEquals(expression, "(async()=>store.state.feedActivity()==='settled')()");
      events.push("observe settle");
      started();
      await pending;
      events.push("settled");
    },
  }, "store").then(() => events.push("browse"));
  await observed;
  assertEquals(events, ["frame", "observe settle"]);
  finishSettle();
  await done;
  assertEquals(events, ["frame", "observe settle", "settled", "frame", "browse"]);
});

Deno.test("pointer trace records the delivered row and handles non-rail targets", () => {
  const listeners = new Map();
  const doc = { addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: type => listeners.delete(type) };
  const trace = observePointerTargets(doc, () => 17);
  const event = { type: "pointerover", clientX: 21, clientY: 44, isTrusted: true, buttons: 0,
    target: { tagName: "DIV", id: "", className: "fr-row",
      closest: selector => selector === "#feedRail" ? { id: "feedRail" } :
        { querySelector: () => ({ dataset: { entryId: "fake:slow-a.png" } }) } } };
  listeners.get("pointerover")(event);
  assertEquals(trace.events[0], { type: "pointerover", at: 17, x: 21, y: 44,
    trusted: true, buttons: 0, tag: "DIV", id: "", rail: "feedRail", className: "fr-row", entry: "fake:slow-a.png" });
  event.target.closest = () => null;
  listeners.get("pointermove")(event);
  assertEquals(trace.events[1].entry, undefined);
  listeners.get("scroll")({ type: "scroll", target: {} });
  assertEquals(trace.events[2].entry, undefined);
  trace.dispose();
  assertEquals(listeners.size, 0);
});
