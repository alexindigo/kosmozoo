import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { makeCommandHandles } from "../client-solid/store/command-handles.js";
import * as commands from "../client-solid/store/core-commands.js";
import * as fields from "../client-solid/store/fields.js";
import { iconSvg } from "../client/js/icons.mjs";

function commandFixture() {
  const archive = { id: "h:icons.zip", host: "h", filename: "icons.zip" };
  const image = { id: "h:picture.png", host: "h", filename: "picture.png" };
  const images = [archive, image];
  const index = new Map(images.map((entry, idx) => [entry.id, idx]));
  const state = { images, imageIdxById: () => index, currentEntry: () => ({ entry: archive }),
    selected: { [archive.id]: true, [image.id]: true } };
  const calls = [];
  const handles = makeCommandHandles();
  commands.registerCoreCommands(handles, { state, ops: {
    diff: { openFromFeed: idx => calls.push(["open", idx]) },
    judgments: {
      dispatch: (id, intent) => calls.push(["judgment", id, intent]),
      dispatchMany: (ids, intent) => {
        calls.push(["judgments", ids, intent]);
        return Promise.resolve(ids.map(id => ({ id, ok: true })));
      },
    },
    images: { download: id => calls.push(["download", id]) },
    confirm: { open: request => calls.push(["delete", request.image.id]) },
    status: { info() {} },
  } });
  return { archive, image, invoke: handles.invoke, calls };
}

Deno.test("judgment intent by kind: archives strip vote and preserve other fields", () => {
  const { judgmentIntentForKind } = commands;
  assert(typeof judgmentIntentForKind === "function");
  for (const value of ["up", "down"]) {
    const intent = { type: "toggle", field: "vote", value };
    assertEquals(judgmentIntentForKind("archive", intent), null);
    assertStrictEquals(judgmentIntentForKind("image", intent), intent);
  }
  for (const field of ["favorite", "bookmark"]) {
    const intent = { type: "toggle", field };
    assertStrictEquals(judgmentIntentForKind("archive", intent), intent);
  }
  assertEquals(judgmentIntentForKind("archive", { type: "set", patch: { vote: null } }), null);
  const patch = Object.freeze({ vote: "up", favorite: true, bookmark: false });
  const intent = Object.freeze({ type: "set", patch });
  assertEquals(judgmentIntentForKind("archive", intent), { type: "set", patch: { favorite: true, bookmark: false } });
  assertStrictEquals(judgmentIntentForKind("audio", intent), intent);
  assertEquals(intent.patch.vote, "up");
  const note = { type: "note", sign: "pos", text: "saved" };
  assertStrictEquals(judgmentIntentForKind("archive", note), note);
});

Deno.test("archive judgments: direct, current and bulk vote shortcuts skip archives", async () => {
  const { archive, image, invoke, calls } = commandFixture();
  for (const intent of [
    { type: "toggle", field: "vote", value: "down" },
    { type: "toggle", field: "vote", value: "up" },
    { type: "set", patch: { vote: "up" } },
    { type: "set", patch: { vote: "down" } },
  ]) {
    calls.length = 0;
    assertEquals(invoke("judgment.apply", { id: archive.id, intent }), false);
    assertEquals(invoke("judgment.apply", { target: "current", intent }), false);
    await invoke("judgment.apply", { target: "selected", intent });
    await invoke("judgment.apply", { ids: [archive.id, image.id], intent });
    assertEquals(calls, [["judgments", [image.id], intent], ["judgments", [image.id], intent]]);
  }
});

Deno.test("archive judgments: direct, current and bulk can star or bookmark", async () => {
  const { archive, image, invoke, calls } = commandFixture();
  for (const field of ["favorite", "bookmark"]) {
    calls.length = 0;
    const toggle = { type: "toggle", field };
    const set = { type: "set", patch: { [field]: true } };
    invoke("judgment.apply", { id: archive.id, intent: toggle });
    invoke("judgment.apply", { target: "current", intent: toggle });
    await invoke("judgment.apply", { target: "selected", intent: set });
    await invoke("judgment.apply", { ids: [archive.id, image.id], intent: set });
    assertEquals(calls, [
      ["judgment", archive.id, toggle], ["judgment", archive.id, toggle],
      ["judgments", [archive.id, image.id], set], ["judgments", [archive.id, image.id], set],
    ]);
  }
});

Deno.test("archive judgments: mixed bulk patches apply per kind and keep result order", async () => {
  const { archive, image, invoke, calls } = commandFixture();
  const intent = { type: "set", patch: { vote: "down", favorite: true, bookmark: null } };
  const results = await invoke("judgment.apply", { ids: [archive.id, image.id], intent });
  assertEquals(results, [{ id: archive.id, ok: true }, { id: image.id, ok: true }]);
  assertEquals(calls.find(([, ids]) => ids.includes(archive.id)),
    ["judgments", [archive.id], { type: "set", patch: { favorite: true, bookmark: null } }]);
  assertEquals(calls.find(([, ids]) => ids.includes(image.id)), ["judgments", [image.id], intent]);
});

Deno.test("archive actions: workbench open is ignored while download and delete keep the exact ID", () => {
  const { archive, image, invoke, calls } = commandFixture();
  assertEquals(invoke("workbench.openEntry", { id: archive.id }), false);
  invoke("image.download", { id: archive.id });
  invoke("image.delete.request", { id: archive.id });
  invoke("workbench.openEntry", { id: image.id });
  assertEquals(calls, [["download", archive.id], ["delete", archive.id], ["open", 1]]);
});

Deno.test("archive face and details summary share size and extracted file-count formatting", () => {
  assert(typeof fields.archiveSummary === "function", "archive summary is available to both surfaces");
  assertEquals(fields.archiveSummary(237_568, { count: 15 }), "15 files - 232 KB");
  assertEquals(fields.archiveSummary(512, undefined), "512 B");
  assertEquals(fields.archiveSummary(22, { count: 0 }), "0 files - 22 B");
  assertEquals(fields.archiveSummary(null, { count: 1 }), "1 file");
  assertEquals(fields.archiveSummary(null, undefined), "");
});

Deno.test("archive icon has visible SVG geometry", () => {
  assert(iconSvg("archive").includes("<path"));
});
