import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { editorRig } from "./helpers/variation-editor.mjs";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
import { makeRouter } from "../src/routes.mjs";
import { resourceReference, resourceReferenceValue } from "../src/parameters.mjs";
import { judgmentVisible } from "../client/js/image-visibility-model.mjs";
const id = "image.image";
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

Deno.test("picker feeds: generated references remain concrete, nested, independent of input and upload-free through Run", async () => {
  const rig = editorRig(), { editor, context } = rig;
  editor.setEnabled(id, true);
  await editor.toggleSourceInput(id, context.origin, "dir/a.png", "output");
  await editor.toggleSourceInput(id, context.origin, "dir/a.png", "input");
  assertEquals(editor.rows("images")[id].items.map(item => item.value), ["origin.png", "dir/a.png [output]", "dir/a.png"]);
  assert(editor.sourceInputState(id, context.origin, "dir/a.png", "output").selected);
  await editor.run();
  assertEquals(rig.uploads.length, 0);
  assertEquals(rig.requests[0].imageParams[id].values, ["origin.png", "dir/a.png [output]", "dir/a.png"]);
  for (const root of ["input", "output", "temp"]) for (const name of ["dir/a.png", "literal [output]"])
    assertEquals(resourceReference(resourceReferenceValue(name, root)), { name, root, annotated: root !== "input" || name.endsWith("[output]") });
  editor.dispose();
});

Deno.test("picker feeds: deferred catalogues retain exact root records, input evidence only, retry, replacement and disposal fences", async () => {
  const rig = editorRig(), { editor, context } = rig, pending = [];
  rig.services.inputList = (_host, origin, root) => { const wait = deferred(); pending.push({ ...wait, origin, root }); return wait.promise; };
  const input = editor.loadSourceInputs(context.origin, true), output = editor.loadSourceInputs(context.origin, false, "output");
  pending[1].resolve({ origin: context.origin, root: "output", files: ["nested/same.png"] }); await output;
  assertEquals(editor.rows("images")[id].files, ["origin.png", "next.png"]);
  pending[0].resolve({ origin: context.origin, root: "input", files: ["same.png"] }); await input;
  assertEquals(editor.sourceInputs(context.origin, "output").files, ["nested/same.png"]);
  assertEquals(editor.rows("images")[id].files, ["same.png"]); assert(!editor.dirty());
  const fail = editor.loadSourceInputs(context.origin, true, "output"); pending[2].reject(new Error("offline")); await fail;
  assert(editor.sourceInputs(context.origin, "output").error.includes("offline"));
  const retry = editor.loadSourceInputs(context.origin, true, "output"); pending[3].resolve({ origin: context.origin, root: "input", files: ["wrong.png"] }); await retry;
  assert(editor.sourceInputs(context.origin, "output").error.includes("root or file list mismatch"));
  const late = editor.loadSourceInputs(context.origin, true, "output"); rig.replaceSource(); pending[4].reject(new Error("retired")); await late;
  assert(!editor.sourceInputs(context.origin, "output").error.includes("retired"));
  editor.dispose();
});

Deno.test("picker feeds: foreign references bind origin/root/raw name without reads and survive catalogue changes", async () => {
  const rig = editorRig(); rig.editor.dispose();
  let other = { ...rig.context.origin, source: "other" }, pending = [];
  const editor = makeVariationEditor({ targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin: rig.context.origin }],
    services: { ...rig.services, readInput: (origin, name, root) => { const wait = deferred(); pending.push({ ...wait, origin, name, root }); return wait.promise; },
      inputList: async (_host, origin, root) => ({ origin, root, files: ["same.png"] }) }, currentOrigin: host => host === "other" ? other : rig.context.origin });
  editor.installCatalogue(rig.catalogue);
  const output = editor.toggleSourceInput(id, other, "dir/same.png", "output");
  await editor.loadSourceInputs(other, false, "input");
  const input = editor.toggleSourceInput(id, other, "dir/same.png", "input");
  assertEquals(pending, []); await output; await input;
  assertEquals(editor.rows("images")[id].items.slice(1).map(item => [item.source, item.root, item.value]),
    [["other", "output", "dir/same.png [output]"], ["other", "input", "dir/same.png"]]);
  const old = other, late = editor.toggleSourceInput(id, other, "late.png", "output");
  other = { ...other, incarnation: "new" }; await editor.loadSourceInputs(other, false, "output");
  other = old; await editor.loadSourceInputs(other, false, "output");
  // Captured references survive A/B/A catalogue browsing without being retargeted.
  const replacement = editor.toggleSourceInput(id, other, "new.png", "output");
  await late; await replacement;
  assert(editor.sourceInputState(id, old, "late.png", "output").selected);
  assert(editor.sourceInputState(id, other, "new.png", "output").selected);
  const decision = editor.toggleSourceInput(id, other, "decision.png", "output");
  editor.decision(true); editor.decision(false);
  await decision;
  assert(editor.sourceInputState(id, other, "decision.png", "output").selected);
  assertEquals(pending, []);
  editor.dispose();
});

Deno.test("picker feeds API: opt-in images-v1 preserves legacy shapes and fences origins before/after listing", async () => {
  const origin = { source: "c", address: "fake:8188", kind: "comfy", incarnation: "i" };
  let current = origin, reads = 0, gate = null;
  const files = ["nested/a.png", "down.png", "movie.mp4", "sound.wav", "hidden.png", "gone.png"].map(name => ({ name, size: 1 }));
  const inventory = Object.assign(async () => { reads++; if (gate) await gate.promise; return { items: files }; }, { capture: () => current, isCurrent: token => token === current });
  const recorded = () => [{ name: "hidden.png", hidden: 1 }, { name: "gone.png", state: "gone" }, { name: "down.png", vote: "down" }];
  const router = makeRouter({ hosts: { c: origin.address }, inventory,
    sourceActivity: { source: () => ({ ...current, sourceVersion: { epoch: "e", incarnation: current.incarnation } }) },
    backings: { backingFor: () => ({ list: async () => { reads++; if (gate) await gate.promise; return files; } }) },
    store: { entriesForCollection: recorded, entriesForListing: recorded, arrivals: { inventory: () => null } } });
  const get = (query, expected = origin) => router.handle(new Request(`http://x/api/collections/c/entries?${query}`, { headers: expected ? { "X-Kosmozoo-Origin": JSON.stringify(expected) } : {} }));
  for (const kind of ["input", "output"]) {
    const response = await get(`kind=${kind}&catalogue=images-v1`); assertEquals(response.status, 200);
    const data = await response.json(); assertEquals([data.origin, data.root], [origin, kind]);
    assertEquals(data.files.map(row => row.name), kind === "input" ? ["nested/a.png", "down.png", "hidden.png", "gone.png"] : ["nested/a.png", "down.png"]);
    assertEquals(data.files.find(row => row.name === "down.png").judgment, kind === "input" ? undefined : { vote: "down" });
  }
  assert(Array.isArray(await (await get("kind=output")).json()));
  assert(Array.isArray((await (await get("inventory=1")).json()).entries));
  assert(Array.isArray(await (await get("kind=input", null)).json()));
  assertEquals(Object.keys(await (await get("kind=input")).json()), ["files", "origin"]);
  for (const kind of ["temp", "wrong", ""]) assertEquals((await get(`kind=${kind}&catalogue=images-v1`)).status, 400);
  assertEquals((await get("kind=output&catalogue=images-v1", null)).status, 400);
  assertEquals((await router.handle(new Request("http://x/api/collections/c/entries?catalogue=images-v1", { headers: { "X-Kosmozoo-Origin": "malformed" } }))).status, 400);
  const before = reads;
  assertEquals((await get("kind=output&catalogue=images-v1", { ...origin, incarnation: "bad" })).status, 412); assertEquals(reads, before);
  for (const kind of ["input", "output"]) {
    gate = deferred(); const pending = get(`kind=${kind}&catalogue=images-v1`);
    current = { ...origin, incarnation: "replacement" }; gate.resolve();
    assertEquals((await pending).status, 412); current = origin; gate = null;
  }
});

Deno.test("picker feeds: cached judgment projection follows live prefs and optimistic votes without editing chosen work", async () => {
  const prefs = { downvoteHides: true }, votes = new Map(); let reads = 0;
  const rig = editorRig({
    outputCandidate: (_origin, record) => {
      const judgment = votes.has(record.name) ? votes.get(record.name) : record.judgment;
      return { judgment, visible: judgmentVisible(judgment, prefs) };
    },
    inputList: async (_host, origin, root) => { reads++; return { origin, root, files: [
      { name: "down.png", judgment: { vote: "down", favorite: true, bookmark: true } }, { name: "up.png", judgment: { vote: "up" } }, "plain.png",
    ] }; },
  });
  const { editor, context } = rig;
  await editor.loadSourceInputs(context.origin, false, "output");
  const names = () => editor.sourceInputs(context.origin, "output").files;
  assertEquals(names(), ["up.png", "plain.png"]);
  assertStrictEquals(names(), names(), "unchanged discovery retains its list identity");
  assert(!editor.dirty()); assertEquals(editor.revision(), 0);
  prefs.revealThumbedDown = true;
  assertEquals(names(), ["down.png", "up.png", "plain.png"]);
  assertEquals(editor.sourceInputs(context.origin, "output").markers.get("down.png").map(marker => marker.name), ["favorite", "bookmark"]);
  assertEquals(editor.sourceInputs(context.origin, "output").markers.get("up.png"), [{ name: "up", label: "up-voted" }]);
  editor.setEnabled(id, true); await editor.toggleSourceInput(id, context.origin, "down.png", "output");
  const revision = editor.revision(), items = editor.rows("images")[id].items, count = editor.preview().n;
  prefs.revealThumbedDown = false;
  assertEquals(names(), ["up.png", "plain.png"]);
  assert(editor.sourceInputState(id, context.origin, "down.png", "output").selected);
  assertEquals(editor.rows("images")[id].items, items); assertEquals(editor.preview().n, count); assertEquals(editor.revision(), revision);
  // Local optimistic downvotes override an older catalogue; rollback restores it.
  votes.set("plain.png", { vote: "down" }); assertEquals(names(), ["up.png"]);
  await editor.loadSourceInputs(context.origin, true, "output"); assertEquals(names(), ["up.png"]);
  votes.delete("plain.png"); assertEquals(names(), ["up.png", "plain.png"]);
  votes.set("down.png", null); assertEquals(names(), ["down.png", "up.png", "plain.png"], "an explicit local clear wins too");
  assertEquals(editor.sourceInputs(context.origin, "output").markers.get("down.png"), []);
  prefs.hideUp = true; assertEquals(names(), ["down.png", "plain.png"]);
  prefs.downvoteHides = false; votes.clear(); assertEquals(names(), ["down.png", "plain.png"]);
  // Same names (and even accidental judgment fields) in the input root are unjudged.
  await editor.loadSourceInputs(context.origin, true, "input");
  assertEquals(editor.sourceInputs(context.origin, "input").files, ["down.png", "up.png", "plain.png"]);
  assertEquals(editor.sourceInputs(context.origin, "input").markers.size, 0);
  assertEquals(reads, 3); assertEquals(editor.revision(), revision); assertEquals(editor.targets().length, 1);
  editor.dispose();
});

Deno.test("picker feeds: PNG, JPEG, GIF, WebP and AVIF are candidates; input collision evidence stays complete", async () => {
  const listing = ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.avif", "g.bmp", "h.svg", "icons.zip"];
  const rig = editorRig({ inputList: async (_host, origin, root) => ({ origin, root,
    files: root === "output" ? [...listing.map(name => ({ name, judgment: null })), { name: "down.png", judgment: { vote: "down" } }] : listing }) });
  const { editor, context } = rig;
  for (const root of ["input", "output"]) {
    await editor.loadSourceInputs(context.origin, true, root);
    const result = editor.sourceInputs(context.origin, root);
    assertEquals(result.files, ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.avif"]);
    assertStrictEquals(editor.sourceInputs(context.origin, root).files, result.files, "unchanged discovery retains its list identity");
    // Excluded types are not reported as hidden; a hidden down-vote still is.
    assertEquals(result.notices.map(notice => notice.numbers), root === "output" ? [{ visible: 6, listed: 7, hidden: 1, invalid: 0 }] : []);
  }
  assertEquals(editor.rows("images")[id].files, listing);
  editor.dispose();
});

Deno.test("picker feeds: default output policy applies to foreign catalogues but not input installation", async () => {
  const rig = editorRig({ inputList: async (_host, origin, root) => ({ origin, root,
    files: [{ name: "same.png", judgment: { vote: "down" } }, { name: "other.png", judgment: null }] }) });
  const foreign = { ...rig.context.origin, source: "foreign" };
  // This rig's origin accessor models both source names with their own identity.
  rig.editor.dispose();
  const editor = makeVariationEditor({ targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin: rig.context.origin }],
    services: rig.services, currentOrigin: name => name === "foreign" ? foreign : rig.context.origin });
  editor.installCatalogue(rig.catalogue);
  await editor.loadSourceInputs(foreign, false, "output");
  assertEquals(editor.sourceInputs(foreign, "output").files, ["other.png"]);
  await editor.loadSourceInputs(foreign, false, "input");
  assertEquals(editor.sourceInputs(foreign, "input").files, ["same.png", "other.png"]);
  editor.installInputs({ origin: rig.context.origin, files: [{ name: "same.png", judgment: { vote: "down" } }] });
  assertEquals(editor.rows("images")[id].files, ["same.png"]); assert(!editor.dirty());
  editor.dispose();
});

Deno.test("picker feeds: catalogue A/B/A and disposal retire success, failure and finally publication for every root", async () => {
  for (const root of ["input", "output"]) {
    const rig = editorRig(); rig.editor.dispose();
    const a = rig.context.origin, b = { ...a, incarnation: "b" }, waits = [];
    let origin = a, changes = 0;
    const editor = makeVariationEditor({ targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin: a }],
      currentOrigin: () => origin, changed: () => changes++, services: { ...rig.services,
        inputList: (_host, origin, root) => { const wait = deferred(); waits.push({ ...wait, origin, root }); return wait.promise; } } });
    editor.installCatalogue(rig.catalogue);
    const first = editor.loadSourceInputs(a, false, root);
    origin = b; const middle = editor.loadSourceInputs(b, false, root);
    origin = a; const last = editor.loadSourceInputs(a, false, root);
    const before = changes;
    waits[0].resolve({ origin: a, root, files: ["old.png"] }); await first;
    waits[1].reject(new Error("retired")); await middle;
    assertEquals(changes, before); assert(editor.sourceInputs(a, root).pending);
    waits[2].resolve({ origin: a, root, files: ["new.png"] }); await last;
    assertEquals(editor.sourceInputs(a, root).files, ["new.png"]); assert(!editor.dirty());
    const disposed = editor.loadSourceInputs(a, true, root); editor.dispose(); const retired = changes;
    waits[3].resolve({ origin: a, root, files: ["disposed.png"] }); await disposed;
    assertEquals(changes, retired);
  }
});
