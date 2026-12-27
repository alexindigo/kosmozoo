import { assertEquals } from "jsr:@std/assert";
import { paramId } from "../src/parameters.mjs";
import * as edits from "../src/features/variations/graph-edits.mjs";

const classType = "ImageScaleToMaxDimension";
const schema = { installed: new Set([classType]) };
const both = { down: true, up: true };
const size = (width, height) => ({ width, height });
const load = image => ({ class_type: "LoadImage", inputs: { image } });
const consume = inputs => ({ class_type: "Consumer", inputs });

Deno.test("input scaling: switches compare the long edge, preserving both orientations", () => {
  const graph = { 1: load("large.png"), 2: load("small.png"), 3: load("exact.png"),
    4: consume({ large: ["1", 0], small: ["2", 0], exact: ["3", 0] }) };
  const dims = new Map([["large.png", size(2048, 1365)], ["small.png", size(300, 600)], ["exact.png", size(763, 1024)]]);
  const planned = toggles => edits.planInputScaling(graph, dims, toggles, schema).insertions.map(({ nodeId, original, target }) => [nodeId, original, target]);
  const down = ["1", size(2048, 1365), size(1024, 682)]; // Comfy uses ties-to-even.
  const up = ["2", size(300, 600), size(512, 1024)];
  assertEquals(planned({ down: true, up: false }), [down]);
  assertEquals(planned({ down: false, up: true }), [up]);
  assertEquals(planned(both), [down, up]);
  assertEquals(planned({ down: false, up: false }), []);
});

Deno.test("input scaling: unknown dimensions, live masks and unavailable declaration never insert", () => {
  const graph = { 1: load("unknown.png"), 2: load("masked.png"), 3: load("large.png"), 4: load("unchanged.png"),
    5: consume({ unknown: ["1", 0], masked: ["2", 0], mask: [2, 1], large: ["3", 0], unchanged: ["4", 0] }) };
  const dims = new Map([["masked.png", size(512, 512)], ["large.png", size(2048, 1024)], ["unchanged.png", size(1024, 1024)]]);
  const missing = { installed: new Set() };
  assertEquals(edits.planInputScaling(graph, dims, both, missing), {
    insertions: [], skips: [
      { nodeId: "1", image: "unknown.png", reason: "dimensions-unknown" },
      { nodeId: "2", image: "masked.png", reason: "mask-consumed" },
      { nodeId: "3", image: "large.png", reason: "node-unavailable" },
    ],
  });
  assertEquals(edits.planInputScaling(graph, new Map(), {}, missing), { insertions: [], skips: [] });
});

Deno.test("input scaling: ordinary image overrides precede insertion; every IMAGE consumer is rewired", () => {
  const graph = { 1: load("original.png"), 2: consume({ a: ["1", 0], b: [1, 0], unrelated: ["4", 0] }),
    3: consume({ a: ["1", 0] }), 4: load("missing.png"), "kz-input-scale-1": consume({ value: 99 }) };
  const before = structuredClone(graph);
  const params = [{ id: paramId("1", "image"), nodeIds: ["1"], key: "image", type: "LoadImage", valueKind: "image" }];
  const dims = new Map([["original.png", size(1024, 1024)], ["replacement.png", size(1250, 2500)]]);
  const options = { inputScaling: { dims, toggles: both, schema } };
  const { graph: job, inputScaling } = edits.mutateGraph(graph, { [params[0].id]: "replacement.png" }, params, null, options);
  assertEquals(graph, before);
  assertEquals(job[1].inputs.image, "replacement.png");
  assertEquals(job["kz-input-scale-1"], before["kz-input-scale-1"]);
  const [scaleId] = Object.keys(job).filter(id => job[id].class_type === classType);
  assertEquals(job[scaleId], { class_type: classType, inputs: { image: ["1", 0], upscale_method: "lanczos", largest_size: 1024 } });
  assertEquals(job[2].inputs, { a: [scaleId, 0], b: [scaleId, 0], unrelated: ["4", 0] });
  assertEquals(job[3].inputs, { a: [scaleId, 0] });
  assertEquals(inputScaling.insertions.map(({ nodeId, image, original, target }) => ({ nodeId, image, original, target })),
    [{ nodeId: "1", image: "replacement.png", original: size(1250, 2500), target: size(512, 1024) }]);
  assertEquals(inputScaling.skips, [{ nodeId: "4", image: "missing.png", reason: "dimensions-unknown" }]);
});
