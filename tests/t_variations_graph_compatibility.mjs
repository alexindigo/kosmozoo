import { assertEquals } from "jsr:@std/assert";
import { objectInfoView } from "../src/backings/comfy.mjs";
import { allowsSameOriginRecorded, graphCompatibility, missingGraphClasses } from "../src/features/variations/graph-compatibility.mjs";
import { jobProjection, partitionCompatible } from "../src/features/variations/job-projection.mjs";
import { graphParameters } from "../src/parameters.mjs";

const origin = { source: "original", address: "original:8188", kind: "comfy", incarnation: "1" };
const boundGraph = { first: { class_type: "Control", inputs: { gain: 2 } },
  second: { class_type: "Control", inputs: { gain: 2 } } };
const boundSchema = objectInfoView({ Control: { input: { required: { gain: ["FLOAT", { max: 1 }] } } } });
const outcomes = results => results.map(({ nodeId, key, status }) => [nodeId, key, status]);

Deno.test("missing graph classes: installed evidence is authoritative, including an empty set", () => {
  const graph = { z: { class_type: "Z", inputs: {} }, a: { class_type: "A", inputs: {} }, again: { class_type: "Z", inputs: {} } };
  assertEquals(missingGraphClasses(graph, { installed: new Set(), missing: [] }), ["A", "Z"]);
  assertEquals(missingGraphClasses(graph, { installed: new Set(["A"]), missing: [] }), ["Z"]);
  assertEquals(missingGraphClasses(graph, { installed: new Set(["A", "Z"]), missing: ["A", "Z"] }), []);
  assertEquals(missingGraphClasses(graph, { installed: null, missing: ["Z", "Absent", "Z", "A"] }), ["A", "Z"]);
  assertEquals(missingGraphClasses(graph, { declarations: new Map() }), [], "unknown declarations do not establish absence");
  assertEquals(missingGraphClasses({}, { missing: ["A", "Z"] }), [], "only classes in the supplied graph matter");
  assertEquals(graphCompatibility(graph, { installed: new Set(["A"]), missing: [] })
    .filter(fact => fact.issue?.code === "missing-class").map(fact => fact.nodeId), ["z", "again"]);
});

Deno.test("job compatibility only checks missing classes that survive output narrowing", () => {
  const graph = { text: { class_type: "Text", inputs: { value: "old" } },
    save: { class_type: "SaveImage", inputs: { filename_prefix: "source", images: ["text", 0] } },
    retired: { class_type: "RetiredOutput", inputs: { filename_prefix: "other", images: ["text", 0] } } };
  // Output topology is supplied to the projector separately from availability.
  const schema = { ...objectInfoView({ Text: {}, SaveImage: { output_node: true } }),
    outputClasses: new Set(["SaveImage", "RetiredOutput"]) };
  const provenance = { recordedGraph: graph, origin, destination: origin };
  const parameters = graphParameters(graph, schema);
  const conflictNodes = facts => facts.filter(fact => fact.status === "conflict").map(({ nodeId, issue }) => [nodeId, issue.code]);
  assertEquals(conflictNodes(graphCompatibility(graph, schema, provenance)), [["retired", "missing-class"]]);
  const tuple = { "text.value": "new" };
  const { project } = jobProjection({ graph, schema, filename: "source_00001_.png", parameters, provenance,
    namingRequest: { ranges: {} }, currentValues: { "text.value": "old" } });
  assertEquals(Object.keys(project(tuple).final).sort(), ["save", "text"]);
  assertEquals(conflictNodes(project(tuple).facts), []);
  const { accepted, exclusions } = partitionCompatible([tuple], project, parameters, { destination: origin.source });
  assertEquals(accepted, [tuple]);
  assertEquals(exclusions, []);
});

Deno.test("same-origin recorded eligibility excludes closed-list issues", () => {
  assertEquals(allowsSameOriginRecorded(null), false);
  assertEquals(allowsSameOriginRecorded({ code: "value-choice" }), false);
  assertEquals(allowsSameOriginRecorded({ code: "value-bound" }), true);
});

Deno.test("graph compatibility: same-host closed-list mismatches are conflicts", () => {
  const recordedGraph = Object.fromEntries(["459:453", "459:477"].map(id => [id, { class_type: "CLIPLoader", inputs: { device: "cuda" } }]));
  const schema = objectInfoView({ CLIPLoader: { input: { optional: { device: [["default", "cpu"], { advanced: true }] } } } });
  const facts = graphCompatibility(recordedGraph, schema, { recordedGraph, origin, destination: origin });
  assertEquals(facts.map(({ nodeId, key, status, issue }) => [nodeId, key, status, issue.code]),
    [["459:453", "device", "conflict", "value-choice"], ["459:477", "device", "conflict", "value-choice"]]);
});

Deno.test("graph compatibility: recorded bounds require exact same-origin provenance", () => {
  for (const [targetOrigin, status] of [[origin, "recorded"], [null, "conflict"], [{ ...origin, source: "other" }, "conflict"],
    [{ ...origin, incarnation: "2" }, "conflict"]]) {
    const facts = graphCompatibility(boundGraph, boundSchema, { recordedGraph: boundGraph, origin: targetOrigin, destination: origin });
    assertEquals(outcomes(facts), [["first", "gain", status], ["second", "gain", status]]);
    assertEquals(facts.map(fact => fact.issue.code), ["value-bound", "value-bound"]);
  }
});

Deno.test("graph compatibility: even an equal explicit write is not a recorded value", () => {
  const graph = structuredClone(boundGraph), provenance = { recordedGraph: boundGraph, origin, destination: origin };
  const writes = [{ nodeId: "first", key: "gain" }];
  assertEquals(outcomes(graphCompatibility(graph, boundSchema, provenance, writes)),
    [["first", "gain", "conflict"], ["second", "gain", "recorded"]]);
  graph.first.inputs.gain = 3;
  assertEquals(outcomes(graphCompatibility(graph, boundSchema, provenance)),
    [["first", "gain", "conflict"], ["second", "gain", "recorded"]]);
  graph.first.inputs.gain = 1;
  assertEquals(outcomes(graphCompatibility(graph, boundSchema, provenance, writes)),
    [["first", "gain", "ok"], ["second", "gain", "recorded"]]);
});

Deno.test("graph compatibility: an equal literal under a changed dynamic branch is not recorded", () => {
  const schema = objectInfoView({ Control: { input: { required: {
    mode: ["COMFY_DYNAMICCOMBO_V3", { options: [
      { key: "on", inputs: { required: { gain: ["FLOAT", { default: 1, max: 1 }] } } },
      { key: "off", inputs: { required: { gain: ["FLOAT", { default: .5, max: 1 }] } } },
    ] }],
  } } } });
  const recordedGraph = { control: { class_type: "Control", inputs: { mode: "on", "mode.gain": 2 } } };
  const provenance = { recordedGraph, origin, destination: origin };
  const projected = { control: { class_type: "Control", inputs: { mode: "off", "mode.gain": 2 } } };
  assertEquals(outcomes(graphCompatibility(recordedGraph, schema, provenance)),
    [["control", "mode", "ok"], ["control", "mode.gain", "recorded"]]);
  assertEquals(outcomes(graphCompatibility(projected, schema, provenance, [{ nodeId: "control", key: "mode" }])),
    [["control", "mode", "ok"], ["control", "mode.gain", "conflict"]]);
});
