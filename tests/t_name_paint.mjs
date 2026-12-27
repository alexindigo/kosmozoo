import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { analyzeNamePaint } = createRequire(import.meta.url)("./e2e/name-paint.cjs");
Deno.test("name raster recognizes blended attention and rejects quiet, absent and wrong paint", () => {
  const background = Array.from({ length: 30 }, () => [20, 20, 20]);
  const inspect = ink => analyzeNamePaint([...background, ink], "rgb(240, 120, 20)", "rgb(200, 200, 200)").painted;
  assertEquals(inspect([130, 70, 20]), true);
  assertEquals(inspect([110, 110, 110]), false);
  assertEquals(inspect([20, 20, 20]), false);
  assertEquals(inspect([20, 100, 200]), false);
});

Deno.test("name raster checks peak ink rather than LCD colored fringes from real captures", () => {
  const background = Array.from({ length: 447 }, () => [34, 34, 34]);
  // Decoded source-edge-unseen-selected/unselected-open.png, chip name region.
  const fringes = [[103, 97, 4], [96, 34, 34], [40, 62, 13], [248, 116, 19]];
  const inspect = (peak, quiet = "rgb(122, 179, 255)") =>
    analyzeNamePaint([...background, ...fringes, peak], "rgb(255, 136, 0)", quiet);
  assertEquals(inspect([255, 136, 2]).painted, true);
  assertEquals(inspect([255, 132, 4], "rgb(221, 221, 221)").painted, true);
  assertEquals(inspect([122, 179, 248]).painted, false, "quiet selected peak from the same capture");
  assertEquals(inspect([221, 221, 221]).painted, false, "quiet unselected text");
  assertEquals(inspect([255, 110, 20]).painted, false, "orange-like off-line peak is not enough");
});
