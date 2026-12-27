import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { settledFeed } = createRequire(import.meta.url)("./e2e/feed-readiness.cjs");

Deno.test("feed reference requires activity, virtualizer and published DOM offsets to settle", () => {
  let activity = "scrolling", scrollState = {}, top = 10;
  const state = { feedActivity: () => activity, feedVirtualizer: () => ({ scrollState }), feedScrollTop: () => top };
  const col = { scrollTop: 20 };
  assertEquals(settledFeed(state, col), false);
  activity = "settled";
  assertEquals(settledFeed(state, col), false);
  scrollState = null;
  assertEquals(settledFeed(state, col), false);
  top = 20;
  assertEquals(settledFeed(state, col), true);
  assertEquals(settledFeed(state, null), false);
});
