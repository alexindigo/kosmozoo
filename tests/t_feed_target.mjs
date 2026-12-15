import { assertEquals } from "jsr:@std/assert";
import { selectFeedTarget } from "../client-solid/store/feed-target.js";

const entries = [{ id: "first" }, { id: "middle" }, { id: "last" }];
const entryAt = index => entries[index];
const items = [0, 60, 950].map((start, index) => ({ index, start, key: entryAt(index).id }));
const scrolling = { entryAt, scrollHeight: 1010, totalCount: entries.length };

Deno.test("feed target: the physical edges include short first and last cards", () => {
  for (const top of [0, 1]) assertEquals(selectFeedTarget(items, top, 300, scrolling), "first");
  assertEquals(selectFeedTarget(items, 709, 300, scrolling), "last");
  assertEquals(selectFeedTarget(items, 708, 300, scrolling), "middle");
  assertEquals(selectFeedTarget(items.slice(0, -1), 709, 300, scrolling), "middle");
  assertEquals(selectFeedTarget(items.slice(1), 0, 300, scrolling), "middle");
});

Deno.test("feed target: non-scrollable lists stay at the top; middle crosses the same midpoint", () => {
  const compact = [0, 60, 120].map((start, index) => ({ ...items[index], start }));
  assertEquals(selectFeedTarget(compact, 0, 300, { ...scrolling, scrollHeight: 300 }), "first");
  assertEquals(selectFeedTarget(compact, 2, 300, { ...scrolling, scrollHeight: 300 }), "last");
  assertEquals(selectFeedTarget(items, 800, 300, { entryAt }), "last");
  assertEquals(selectFeedTarget(items, 799, 300, { entryAt }), "middle");
});

Deno.test("feed target: invalid viewport and obsolete or invalid geometry never select an edge", () => {
  for (const top of [NaN, Infinity, -1]) assertEquals(selectFeedTarget(items, top, 300, scrolling), null);
  for (const height of [NaN, Infinity, 0, -1]) assertEquals(selectFeedTarget(items, 0, height, scrolling), null);
  for (const range of [
    null, [], [items[0], null], [items[0], { ...items[1], start: NaN }], [items[1], items[0]],
    [items[0], { ...items[1], key: "obsolete" }], [items[0], { index: 3, start: 60 }],
  ]) {
    assertEquals(selectFeedTarget(range, 0, 300, scrolling), null);
  }
});
