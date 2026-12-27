import { assertEquals } from "jsr:@std/assert";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
import { makeHistoryClient } from "../client-solid/features/variations/history-client.js";
import { editorRig } from "./helpers/variation-editor.mjs";

Deno.test("new capture anchors implicit references; explicit origins and old encoding remain unchanged", () => {
  const origin = { source: "opening", address: "a:8188", kind: "comfy", incarnation: "A" };
  const other = { ...origin, source: "other", incarnation: "B" }, recipe = makeVariationRecipe();
  recipe.seed("images", "image.image", {}, { enabled: true, items: [
    { kind: "reference", value: "same.png" },
    { kind: "reference", value: "explicit.png", origin: other, source: other.source, root: "input" },
  ] });
  const raw = recipe.capture(), id = crypto.randomUUID(), encoded = encodeHistoryRecipe(raw, id, origin);
  assertEquals(encoded.resources.map(resource => resource.origin), [origin, other, origin, other]);
  assertEquals(encoded.resources.map(resource => resource.source), ["opening", "other", "opening", "other"]);
  assertEquals(encodeHistoryRecipe(raw, id).resources[0].origin, undefined, "legacy callers keep their target-relative reference");
  assertEquals(raw.images["image.image"].values.items[0].origin, undefined, "encoding does not rewrite the editor");
});

Deno.test("removing the opening target keeps its source in preview and durable capture", async () => {
  const base = editorRig(); base.editor.dispose();
  const opening = base.context.origin, other = { ...opening, source: "other", address: "other:8188", incarnation: "other" };
  const targets = [opening, other].map(origin => ({ id: `${origin.source}:image.png`, host: origin.source, filename: "image.png", origin }));
  const plans = [], timers = []; let captured;
  const client = makeHistoryClient({ api: { historyBegin(body) { captured = body; throw new Error("capture observed"); } } });
  const editor = makeVariationEditor({ targets, currentOrigin: source => source === opening.source ? opening : other,
    setTimer(callback, ms) { const timer = { callback, ms }; timers.push(timer); return timer; }, clearTimer() {},
    services: { ...base.services, plan: async body => { plans.push(body); return body.targets.map((_, index) => ({ index, count: 1, problem: null })); },
      history: { capture: client.capture, finish() {} } } });
  try {
    editor.installCatalogue(base.catalogue);
    editor.setEnabled("n.denoise", true);
    editor.edit("numeric", "n.denoise", "mode", "value");
    editor.edit("numeric", "n.denoise", "value", "0.9");
    editor.removeTarget(targets[0].id);
    await timers.findLast(timer => timer.ms === 150).callback();
    assertEquals(plans.at(-1).resources[0].origin, opening);
    await editor.run();
    assertEquals(captured.targets.map(target => target.host), ["other"]);
    assertEquals(captured.resources[0].origin, opening);
  } finally { editor.dispose(); await client.dispose(); }
});
