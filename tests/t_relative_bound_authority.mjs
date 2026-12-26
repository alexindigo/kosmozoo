import { assertEquals } from "jsr:@std/assert";
import { resolveRelativeRanges } from "../src/features/variations/shared.mjs";
import { planTarget } from "../src/features/variations/cohort-plan.mjs";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
import { typedRunRig } from "./helpers/typed-run.mjs";
import { objectInfoView } from "../src/backings/comfy.mjs";
import { parseExactJson } from "../src/parameters.mjs";

for (const exact of [false, true]) for (const direction of [1, -1]) {
  const magnitude = exact ? 9007199254740995n : 100, current = direction > 0 ? magnitude : -magnitude, step = exact ? 1n : 1;
  const min = direction > 0 ? 1 : -2, max = direction > 0 ? 2 : -1;
  const lo = direction > 0 ? current + step : current - step - step, hi = lo + step;
  for (const [label, bounds, expected] of [
    ["neither", {}, [lo, hi]],
    ["minimum", { min: lo }, [lo, hi]],
    ["maximum", { max: hi }, [lo, hi]],
    ["both", { min: lo, max: hi }, [lo, hi]],
    ["minimum clamps", { min: hi }, [hi, hi]],
    ["maximum clamps", { max: lo }, [lo, lo]],
  ]) {
    Deno.test(`relative bounds: ${exact ? "BigInt" : "number"} ${direction} ${label} uses destination declaration`, async () => {
      const parameter = { id: "n.denoise", schema: { status: "known", type: exact ? "INT" : "FLOAT", ...bounds } };
      const ranges = { "n.denoise": { enabled: true, min, max, increment: 1, clamp: [0, 10] } };
      const resolved = resolveRelativeRanges(ranges, { "n.denoise": current }, new Map([[parameter.id, parameter]]));
      assertEquals([resolved["n.denoise"].min, resolved["n.denoise"].max], expected);
      assertEquals(ranges["n.denoise"].clamp, [0, 10], "saved clamp tuple is not rewritten");
      const unknown = resolveRelativeRanges(ranges, { "n.denoise": current }, new Map([[parameter.id, { schema: { status: "unavailable" } }]]));
      const oldBound = direction > 0 ? exact ? 10n : 10 : exact ? 0n : 0;
      assertEquals([unknown["n.denoise"].min, unknown["n.denoise"].max], [oldBound, oldBound]);

      const schema = objectInfoView({ BasicScheduler: { input: { required: { denoise: [exact ? "INT" : "FLOAT", bounds] } } },
        SaveImage: { output_node: true } });
      const graph = { n: { class_type: "BasicScheduler", inputs: { denoise: current } },
        save: { class_type: "SaveImage", inputs: { images: ["n", 0], filename_prefix: "source" } } };
      const rig = typedRunRig({ graph, schema }), catalogue = await rig.probe(), origin = catalogue.context.origin;
      let captured;
      const target = { id: "fake:source_00001_.png", host: "fake", filename: "source_00001_.png", origin };
      const editor = makeVariationEditor({ targets: [target], cohortMode: "bulk", currentOrigin: () => origin,
        services: { history: { capture(ticket) { captured = ticket.snapshot; throw new Error("captured"); }, finish() {} } } });
      try {
        editor.installCatalogue(catalogue);
        editor.setEnabled("n.denoise", true);
        editor.edit("numeric", "n.denoise", "min", String(min));
        editor.edit("numeric", "n.denoise", "max", String(max));
        editor.edit("numeric", "n.denoise", "rawIncrement", "1");
        const count = expected[0] === expected[1] ? 1 : 2;
        assertEquals(editor.preview().n, count, "client preview");
        await editor.run();
        const plan = planTarget({ target: { ...target, graph, schema, catalogue }, cohortMode: "bulk", recipe: captured });
        assertEquals(plan.count, count, "engine plan");
        const response = await rig.run({ ...await rig.request({}, ranges), relative: true });
        assertEquals(response.data.submitted, count, "final engine execution");
        assertEquals(rig.bytes.map(body => parseExactJson(body).prompt.n.inputs.denoise), [...new Set(expected)]);
        if (label === "neither") {
          const atBoundary = structuredClone(catalogue);
          atBoundary.parameters.find(p => p.id === "n.denoise").schema = {
            status: "known", type: exact ? "INT" : "FLOAT", ...(direction > 0 ? { max: current } : { min: current }),
          };
          const stopped = planTarget({ target: { ...target, graph, schema, catalogue: atBoundary }, cohortMode: "bulk", recipe: captured,
            destination: { ...origin, source: "other", address: "other:8188" } });
          const notice = stopped.notices.find(problem => problem.code === "relative-clamped");
          assertEquals(stopped.count, 1, "a different destination still has work");
          assertEquals(direction > 0 ? notice.numbers.min : notice.numbers.max, direction > 0 ? "-infinity" : "infinity");
        }
      } finally { editor.dispose(); }
    });
  }
}
