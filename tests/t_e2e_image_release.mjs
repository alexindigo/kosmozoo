import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";
const { releaseImageDrag } = createRequire(import.meta.url)("./e2e/variation-add-helpers.cjs");

Deno.test("image drag release waits through preview rollback for the order captured at pointerup", async () => {
  let order = ["a", "b"], pointerup, checks = 0;
  const context = createContext({ window: {}, document: {
    addEventListener(type, callback, options) {
      assertEquals(type, "pointerup");
      assertEquals(options.capture, true); assertEquals(options.once, true);
      pointerup = callback;
    },
    querySelectorAll() { return order.map(imageName => ({ dataset: { imageName } })); },
  } });
  const evaluate = expression => runInContext(expression, context);
  await releaseImageDrag({
    evaluate,
    mouse(type, x, y, options) {
      assertEquals([type, x, y, options.buttons], ["mouseReleased", 12, 34, 0]);
      order = ["b", "a"]; // A final edge-scroll frame before the actual release.
      pointerup();
      order = ["a", "b"]; // Preview rolls back before recipe publication.
    },
    poll(expression) {
      assertEquals(evaluate(expression), false); checks++;
      order = ["b", "a"];
      assertEquals(evaluate(expression), true); checks++;
    },
  }, { x: 12, y: 34 });
  assertEquals(checks, 2);
  assertEquals(context.window.__imageDropOrder, undefined);
});
