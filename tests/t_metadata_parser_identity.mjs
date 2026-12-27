import { assert, assertEquals } from "jsr:@std/assert";
import { metaFromBytes, sniffMime, EXTRACTOR_VERSION } from "../src/extractor.mjs";
import { MEDIA } from "../src/backings/mime.mjs";
import { mkStateRig } from "./helpers/rig.mjs";
import { testZip, archiveGraph, archiveMembers } from "./helpers/zip.mjs";

for (const ext of ["png", "webp", "mp4", "mov", "webm", "flac", "opus", "mp3", "wav", "zip"]) {
  Deno.test(`metadata parser identity: ${ext} bytes survive every admitted filename extension`, async () => {
    const bytes = ext === "zip" ? testZip(archiveMembers, JSON.stringify({ prompt: archiveGraph }))
      : await Deno.readFile(new URL(`./fixtures/media/workflow.${ext}`, import.meta.url));
    const expected = await metaFromBytes(bytes, `correct.${ext}`);
    assert(expected[0], `${ext} fixture has metadata`);
    for (const name of [undefined, "unknown.bin", ...Object.keys(MEDIA).map(ext => `renamed.${ext}`)]) {
      assertEquals(await metaFromBytes(bytes, name), expected, String(name));
    }
    const rig = await mkStateRig("parser-identity", { hosts: { c: "folder:/unused" } });
    try {
      const hash = await rig.ingest.ensureBytes("c", "first.jpg", bytes);
      await rig.ingest.ensureBytes("c", `correct.${ext}`, bytes);
      assertEquals(rig.store.metaState("c", `correct.${ext}`).meta, expected[0]);
      assertEquals(await rig.ingest.graph(hash), expected[2]);
      assertEquals(rig.store.contentGet(hash).ext, EXTRACTOR_VERSION);
    } finally { await rig.close(); }
  });
}

Deno.test("metadata parser identity: unknown container signature retains filename fallback", async () => {
  const bytes = await Deno.readFile(new URL("./fixtures/media/workflow.mov", import.meta.url));
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const withoutBrand = bytes.subarray(size);
  assertEquals(sniffMime(withoutBrand), null);
  assertEquals(await metaFromBytes(withoutBrand, "unbranded.mov"), await metaFromBytes(bytes, "correct.mov"));
});

Deno.test("metadata parser identity: recognized non-metadata image kinds retain empty metadata", async () => {
  const text = value => new TextEncoder().encode(value);
  for (const [ext, bytes] of [
    ["jpg", new Uint8Array([255, 216, 255, 217])],
    ["jpeg", new Uint8Array([255, 216, 255, 217])],
    ["gif", text("GIF89a")], ["bmp", text("BM00")],
    ["svg", text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ["avif", await Deno.readFile(new URL("./fixtures/media/picker.avif", import.meta.url))],
  ]) {
    assertEquals(sniffMime(bytes), MEDIA[ext].mime);
    assertEquals(await metaFromBytes(bytes, `correct.${ext}`), [null, false, null]);
    assertEquals(await metaFromBytes(bytes, "wrong.png"), [null, false, null]);
  }
});
