import { assertEquals } from "jsr:@std/assert";
import { makeHistoryPicker } from "../client-solid/features/variations/history-picker.js";

Deno.test("history picker: native Tab stays open, only focus leaving closes without stealing focus", () => {
  const closes = [];
  const picker = makeHistoryPicker({ entries: () => [{ id: "a" }], selected: () => null,
    recall() {}, close: restore => closes.push(restore), reveal() {} });
  picker.open();
  assertEquals(picker.key("Tab"), null);
  assertEquals(closes, []);
  picker.focusWithin(true);
  picker.focusWithin(null);
  assertEquals(closes, []);
  picker.focusWithin(false);
  assertEquals(closes, [false]);
  picker.open();
  picker.key("Escape");
  assertEquals(closes, [false, undefined]);
  picker.dispose();
  picker.focusWithin(false);
  assertEquals(closes.length, 2);
});
