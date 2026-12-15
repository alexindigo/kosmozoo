import { assert, assertEquals } from "jsr:@std/assert";
import { makeCommandHandles } from "../client-solid/store/command-handles.js";
import { registerCoreCommands } from "../client-solid/store/core-commands.js";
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
  registerCoreCommands(handles, { state, ops: {
    diff: { openFromFeed: idx => calls.push(["open", idx]) },
    judgments: {
      dispatch: id => calls.push(["judgment", id]),
      dispatchMany: ids => { calls.push(["judgments", ids]); return Promise.resolve(ids.map(() => ({ ok: true }))); },
    },
    images: { download: id => calls.push(["download", id]) },
    confirm: { open: request => calls.push(["delete", request.image.id]) },
    status: { info() {} },
  } });
  return { archive, image, invoke: handles.invoke, calls };
}

Deno.test("archive judgments: direct, current and bulk shortcuts skip archives", async () => {
  const { archive, image, invoke, calls } = commandFixture();
  for (const intent of [
    { type: "toggle", field: "vote", value: "down" },
    { type: "toggle", field: "vote", value: "up" },
    { type: "toggle", field: "favorite" },
    { type: "toggle", field: "bookmark" },
  ]) {
    assertEquals(invoke("judgment.apply", { id: archive.id, intent }), false);
    assertEquals(invoke("judgment.apply", { target: "current", intent }), false);
    await invoke("judgment.apply", { target: "selected", intent });
    await invoke("judgment.apply", { ids: [archive.id, image.id], intent });
  }
  assertEquals(calls, Array.from({ length: 8 }, () => ["judgments", [image.id]]));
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
