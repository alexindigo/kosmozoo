import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { decodedRootImage } = createRequire(import.meta.url)("./e2e/resource-readiness.cjs");

for (const [name, image, expected] of [
  ["missing image", null, false],
  ["empty src", { src: "", naturalWidth: 0 }, false],
  ["correct root undecoded", { src: "http://fixture/bytes?kind=temp", naturalWidth: 0 }, false],
  ["correct root decoded", { src: "http://fixture/bytes?kind=temp", naturalWidth: 96 }, true],
  ["wrong root decoded", { src: "http://fixture/bytes?kind=input", naturalWidth: 96 }, false],
]) {
  Deno.test(`cold resource readiness: ${name}`, () => {
    assertEquals(decodedRootImage(image, "?kind=temp"), expected);
  });
}
