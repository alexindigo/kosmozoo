import { assertEquals } from "jsr:@std/assert";
import { sameThumbnailResource } from "../client-solid/features/variations/thumbnail-resource.js";

const remote = { src: "/image?root=input", local: false, attempt: 0 };
const local = { src: "blob:first", local: true, attempt: 0 };
for (const [name, previous, next, equal] of [
  ["same object", remote, remote, true],
  ["equal remote projection", remote, { ...remote }, true],
  ["equal local projection", local, { ...local }, true],
  ["absent initial memo", undefined, null, true],
  ["absent resource", null, null, true],
  ["first resource", null, remote, false],
  ["resource removed", remote, null, false],
  ["remote URL changes", remote, { ...remote, src: "/image?root=output" }, false],
  ["local File URL changes", local, { ...local, src: "blob:second" }, false],
  ["local mode changes", remote, { ...remote, local: true }, false],
  ["remote Retry", remote, { ...remote, attempt: 1 }, false],
  ["local Retry", local, { ...local, attempt: 1 }, false],
]) {
  Deno.test(`thumbnail resource: ${name}`, () => {
    assertEquals(sameThumbnailResource(previous, next), equal);
    assertEquals(sameThumbnailResource(next, previous), equal);
  });
}
