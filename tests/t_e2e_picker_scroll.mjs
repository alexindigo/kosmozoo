import { assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { scrollTurn } = createRequire(import.meta.url)("./e2e/picker-acquisition-performance.cjs");

Deno.test("picker scroll continues past its old distance until 100 distinct tiles and rejects exhausted listings", () => {
  assertEquals(scrollTurn(3000, 99, false), false);
  assertEquals(scrollTurn(4500, 100, false), true);
  assertEquals(scrollTurn(4500, 100, true), true);
  assertEquals(scrollTurn(2000, 100, false), false);
  assertThrows(() => scrollTurn(4500, 99, true), Error, "at least 100 required");
});
