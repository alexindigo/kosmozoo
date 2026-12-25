import { assertEquals, assertMatch } from "jsr:@std/assert";
import { publicationGraphError } from "./helpers/publication-graph.mjs";

const declarations = {
  LoadImage: { output: ["IMAGE", "MASK"] },
  BasicScheduler: { output: ["SIGMAS"] },
  SaveImage: { input: { required: { images: ["IMAGE"] } } },
};
function publication(source = "LoadImage", extra = {}) {
  return { graph: {
    9: { class_type: source, inputs: {} },
    66: { class_type: "SaveImage", inputs: { images: ["9", 0] } },
  }, ...extra };
}

Deno.test("publication accepts compatible declared links", () => {
  assertEquals(publicationGraphError(publication(), declarations), null);
  assertEquals(publicationGraphError({}, declarations), null);
});
Deno.test("publication rejects incompatible links with node, input and both types", () => {
  const error = publicationGraphError(publication("BasicScheduler"), declarations);
  assertMatch(error, /66\.images.*SaveImage.*IMAGE.*SIGMAS.*9.*BasicScheduler.*slot 0/);
});
Deno.test("publication preserves deliberately unknown class coverage", () => {
  assertEquals(publicationGraphError(publication("Unknown"), declarations), null);
  assertEquals(publicationGraphError(publication(), {}), null);
});
Deno.test("publication requires an explicit boolean incompatible-graph flag", () => {
  assertEquals(publicationGraphError(publication("BasicScheduler", { allowIncompatibleGraph: true }), declarations), null);
  assertMatch(publicationGraphError(publication("BasicScheduler", { allowIncompatibleGraph: "true" }), declarations), /SIGMAS/);
});
