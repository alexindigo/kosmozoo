import { assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { scrollTurn, viewportPainted } = createRequire(import.meta.url)("./e2e/picker-acquisition-performance.cjs");

Deno.test("picker scroll continues past its old distance until 100 distinct tiles and rejects exhausted listings", () => {
  assertEquals(scrollTurn(3000, 99, false), false);
  assertEquals(scrollTurn(4500, 100, false), true);
  assertEquals(scrollTurn(4500, 100, true), true);
  assertEquals(scrollTurn(2000, 100, false), false);
  assertThrows(() => scrollTurn(4500, 99, true), Error, "at least 100 required");
});

Deno.test("picker stopped viewport rejects a never-painted tile without imposing a speed limit", () => {
  const painted = { complete: true, naturalWidth: 40, opacity: 1 };
  assertEquals(viewportPainted([painted, { ...painted }]), true);
  assertEquals(viewportPainted([]), false);
  for (const missing of [
    { complete: false, naturalWidth: 0, opacity: 1 },
    { complete: true, naturalWidth: 0, opacity: 1 },
    { complete: true, naturalWidth: 40, opacity: 0 },
  ]) {
    const viewport = [painted, missing];
    assertEquals(viewportPainted(viewport), false);
    assertEquals(viewportPainted(viewport), false, "waiting alone never makes an unpainted tile pass");
    viewport[1] = painted;
    assertEquals(viewportPainted(viewport), true, "only painting the missing tile completes the viewport");
  }
});
