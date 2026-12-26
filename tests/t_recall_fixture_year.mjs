import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { oldestFixtureYear } = createRequire(import.meta.url)("./e2e/recall-dropdown.cjs");

Deno.test("recall older-year assertion follows the oldest fixture's local calendar year", () => {
  for (const year of [2026, 2027, 2028]) {
    const stamp = new Date(year, 0, 2, 12).getTime();
    const items = [{ createdAt: stamp }, { createdAt: stamp - 400 * 86400e3 }];
    assertEquals(oldestFixtureYear(items), String(new Date(items[1].createdAt).getFullYear()));
    assertEquals(oldestFixtureYear(items.toReversed()), oldestFixtureYear(items));
  }
});
