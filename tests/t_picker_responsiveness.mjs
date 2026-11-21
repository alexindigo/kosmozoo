import { assert, assertEquals } from "jsr:@std/assert";
import { editorRig } from "./helpers/variation-editor.mjs";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
const id = "image.image";
function rig(options = {}) {
  const base = editorRig(); base.editor.dispose();
  const other = { ...base.context.origin, source: "another" }, reads = [];
  const services = { ...base.services, readInput: () => { reads.push("source"); throw new Error("browser byte read forbidden"); },
    readPexelsPhoto: () => { reads.push("photo"); throw new Error("browser photo read forbidden"); } };
  const editor = makeVariationEditor({ targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin: base.context.origin }],
    services, currentOrigin: source => source === "another" ? other : base.context.origin, ...options });
  editor.installCatalogue(base.catalogue); editor.setEnabled(id, true);
  return { editor, other, reads, services };
}

Deno.test("picker: twenty clicks store source references synchronously, in click order, with no pending or byte IO", async () => {
  const { editor, other, reads } = rig();
  const names = Array.from({ length: 20 }, (_, i) => `pick-${i}.png`);
  const tasks = names.map(name => {
    const task = editor.toggleSourceInput(id, other, name);
    assertEquals(editor.sourceInputState(id, other, name), { selected: true, pending: false, error: "" }); return task;
  });
  assertEquals(editor.rows("images")[id].items.slice(1).map(item => item.value), names);
  assertEquals(reads, []); await Promise.all(tasks); editor.dispose();
});

Deno.test("picker: immediate deselection preserves siblings even when source byte IO is unavailable", async () => {
  const { editor, other, reads } = rig();
  await editor.toggleSourceInput(id, other, "cancel.png");
  await editor.toggleSourceInput(id, other, "offline.png");
  await editor.toggleSourceInput(id, other, "keep.png");
  await editor.toggleSourceInput(id, other, "cancel.png");
  assert(!editor.sourceInputState(id, other, "cancel.png").selected);
  assert(editor.sourceInputState(id, other, "offline.png").selected);
  assertEquals(editor.rows("images")[id].items.slice(1).map(item => item.value), ["offline.png", "keep.png"]);
  assertEquals(reads, []); editor.dispose();
});

Deno.test("picker: source, Pexels and browser File choices retain one exact mixed order and disposal fences new edits", async () => {
  const { editor, other, reads } = rig(), file = new File(["browser-only"], "local.png");
  const first = editor.toggleSourceInput(id, other, "first.png");
  editor.addImages(id, [{ kind: "upload", name: file.name, file }]);
  const second = editor.togglePexels(id, "service", "42", "http://photos");
  assertEquals(editor.pexelsState(id, "service", "42"), { selected: true, pending: false, error: "" });
  await Promise.all([first, second]); await editor.inspectImages();
  assertEquals(editor.rows("images")[id].items.slice(1).map(item => item.kind), ["reference", "upload", "pexels"]);
  assert(editor.rows("images")[id].items[2].file === file);
  editor.dispose(); assertEquals(await editor.toggleSourceInput(id, other, "late.png"), false);
  assertEquals(reads, []);
});

Deno.test("picker: selection publishes before deferred compilation, and disposal fences deferred work", async () => {
  const tasks = []; let published = 0, selected = 0;
  const { editor, other, reads } = rig({ changed: () => published++, selectionChanged: () => selected++, defer: callback => tasks.push(callback) });
  const before = published, selectedBefore = selected;
  await editor.toggleSourceInput(id, other, "first.png");
  assertEquals(published, before, "whole-editor publication is not on the click path");
  assert(selected > selectedBefore); assert(editor.sourceInputState(id, other, "first.png").selected);
  tasks.shift()(); assert(published > before);
  await editor.toggleSourceInput(id, other, "second.png");
  const after = published; editor.dispose(); tasks.shift()();
  assertEquals(published, after); assertEquals(reads, []);
});
