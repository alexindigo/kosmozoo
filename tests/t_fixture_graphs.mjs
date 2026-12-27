import { assertEquals, assertMatch } from "jsr:@std/assert";
import { fixtureGraphs } from "./helpers/fixture-graphs.mjs";
import { publicationGraphError } from "./helpers/publication-graph.mjs";

Deno.test("fixture audit reaches inline, function-local and spread graphs without executing code", () => {
  const graphs = fixtureGraphs(`
    throw new Error("must not execute");
    const base = { a: { class_type: "KSampler", inputs: { steps: unknown() } } };
    function scenario() {
      const graph = { ...base, b: { class_type: "SaveImage", inputs: { images: ["a", 0] } } };
      publish({ graph });
    }
  `);
  assertEquals(graphs.length, 2);
  assertEquals(graphs[1].graph.b.inputs.images, ["a", 0]);
  assertMatch(publicationGraphError(graphs[1], {
    KSampler: { output: ["LATENT"] },
    SaveImage: { input: { required: { images: ["IMAGE"] } } },
  }), /expects IMAGE, received LATENT/);
});

Deno.test("fixture audit preserves lexical bindings, computed keys and unknown-node coverage", () => {
  const graphs = fixtureGraphs(`
    const id = "a";
    const graph = { [id]: { class_type: "LoadImage", inputs: {} } };
    function nested() {
      const graph = { x: { class_type: "Unknown", inputs: {} } };
      return { ...graph, b: { class_type: "SaveImage", inputs: { images: ["x", 0] } } };
    }
  `);
  assertEquals(graphs.map(({ graph }) => Object.keys(graph)), [["a"], ["x"], ["x", "b"]]);
  assertEquals(fixtureGraphs(`const text = "{ class_type: 'KSampler' }";`), []);
});
