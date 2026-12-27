import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { scrollTallCard } = require("./e2e/sticky-foot.cjs");

Deno.test("tall-card input waits for landing before measuring and dispatching a native wheel", async () => {
  let settle;
  const landing = new Promise(resolve => { settle = resolve; });
  const events = [];
  let evaluations = 0, polls = 0;
  const page = {
    poll() {
      if (++polls === 1) { events.push("waiting"); return landing; }
      events.push("travel observed");
    },
    evaluate() {
      if (++evaluations === 1) { events.push("render turn"); return; }
      events.push("measure"); return { x: 2, y: 57, delta: 28 };
    },
    mouse(...args) { events.push(args); },
  };
  const task = scrollTallCard(page, "store", ".card");
  await Promise.resolve();
  assertEquals(events, ["render turn", "waiting"]);
  settle();
  await task;
  assertEquals(events, ["render turn", "waiting", "measure",
    ["mouseWheel", 2, 57, { deltaY: 28, deltaX: 0 }], "travel observed"]);
});
