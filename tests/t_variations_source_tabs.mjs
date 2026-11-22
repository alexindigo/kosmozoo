import { assert, assertEquals } from "jsr:@std/assert";
import { editorRig } from "./helpers/variation-editor.mjs";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
const id = "image.image";
const sourceRig = () => {
  const rig = editorRig(); rig.editor.dispose();
  const other = { ...rig.context.origin, source: "another" };
  rig.editor = makeVariationEditor({ targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin: rig.context.origin }],
    services: rig.services, currentOrigin: host => host === "another" ? other : rig.context.origin });
  rig.editor.installCatalogue(rig.catalogue); rig.editor.installInputs({ origin: rig.context.origin, files: ["next.png"] });
  return { ...rig, other };
};

Deno.test("source inputs: references preserve source/root/raw name across toggles and independent rows without reading bytes", async () => {
  const rig = sourceRig(), { editor, other } = rig;
  let reads = 0;
  rig.services.readInput = () => { reads++; throw new Error("selection must not read"); };
  for (const root of ["input", "output"]) await editor.toggleSourceInput(id, other, "dir/next.png", root);
  const items = editor.rows("images")[id].items;
  assertEquals(items.slice(1).map(item => [item.kind, item.source, item.root, item.value]),
    [["reference", "another", "input", "dir/next.png"], ["reference", "another", "output", "dir/next.png [output]"]]);
  assert(items.slice(1).every(item => !item.file && item.origin.incarnation === other.incarnation));
  assertEquals(editor.sourceInputState(id, other, "dir/next.png"), { selected: true, pending: false, error: "" });
  await editor.toggleSourceInput(id, other, "dir/next.png");
  assert(!editor.sourceInputState(id, other, "dir/next.png").selected);
  await editor.toggleSourceInput(id, other, "dir/next.png");
  await editor.toggleSourceInput(id, rig.context.origin, "dir/next.png");
  assertEquals(editor.sourceInputSelection(id, other).size, 1);
  assertEquals(editor.sourceInputSelection(id, rig.context.origin).size, 2);
  assertEquals(reads, 0); editor.dispose();
});

Deno.test("source inputs: immediate toggle and blocking decisions have no pending membership or byte failures", async () => {
  const { editor, other, services } = sourceRig();
  services.readInput = () => { throw new Error("offline byte source is irrelevant to selection"); };
  const selected = editor.toggleSourceInput(id, other, "remote.png");
  assertEquals(editor.sourceInputState(id, other, "remote.png"), { selected: true, pending: false, error: "" });
  await selected; await editor.toggleSourceInput(id, other, "remote.png");
  assertEquals(editor.rows("images")[id].items.length, 1);
  editor.decision(true); assertEquals(await editor.toggleSourceInput(id, other, "blocked.png"), false);
  editor.decision(false); await editor.toggleSourceInput(id, other, "kept.png");
  editor.dispose(); assertEquals(await editor.toggleSourceInput(id, other, "late.png"), false);
  assertEquals(editor.rows("images")[id].items.length, 2);
});

Deno.test("source inputs: incarnation replacement preserves captured reference, never retargets it; listing failures keep work", async () => {
  const { editor, other, services } = sourceRig();
  await editor.toggleSourceInput(id, other, "retired.png");
  const captured = editor.rows("images")[id].items[1];
  other.incarnation = "replacement";
  assert(captured.origin.incarnation !== other.incarnation);
  assert(!editor.sourceInputState(id, other, "retired.png").selected);
  await editor.toggleSourceInput(id, other, "retired.png");
  services.inputList = async () => { throw new Error("offline"); };
  await editor.loadSourceInputs(other);
  assert(editor.sourceInputs(other).error.includes("offline"));
  services.inputList = async (_host, origin, root) => ({ origin, root, files: ["remote.png"] });
  await editor.loadSourceInputs(other, true);
  assertEquals(editor.sourceInputs(other).files, ["remote.png"]);
  assertEquals(editor.rows("images")[id].items[1], captured);
  assert(editor.dirty()); editor.dispose();
});
