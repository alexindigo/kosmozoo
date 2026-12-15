// tests/t_folder_host.mjs — a local folder registers as a host
// (name=folder:/abs/path) and everything works off it: probe, list, bytes
// with traversal guard, and metadata extraction via the full scraper path.

import { assert, assertEquals } from "jsr:@std/assert";
import { isFolderHost, backingFor } from "../src/backings/index.mjs";
import { validateCollection } from "../src/collections.mjs";
import { parseListingEntry } from "../src/backings/comfy.mjs";
import { makeRouter } from "../src/routes.mjs";
import { Store } from "../src/store.mjs";
import { mkStateRig, makeTestInventory } from "./helpers/rig.mjs";
import { Prefetch } from "../src/prefetch.mjs";
import { Ingest } from "../src/ingest.mjs";
import { Cache } from "../src/cache.mjs";
import { mkdtemp, rm, writeFile, mkdir, utimes, open, rename } from "node:fs/promises";
import { readStableFile } from "../src/backings/folder.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURES = new URL("./fixtures", import.meta.url).pathname;

for (const kind of ["input", "output"]) Deno.test(`folder evidence: initial ${kind} acquisition without inventory uses handle stamp and size`, async () => {
  const r = await mkStateRig("folder-read-evidence");
  const addr = `folder:${r.dir}`, bytes = new Uint8Array([1, 2, 3]);
  r.hosts.c = addr;
  try {
    await writeFile(join(r.dir, "image.png"), bytes);
    const backing = backingFor(addr), evidence = await backing.stat(addr, "image.png", kind);
    const read = await backing.read(addr, "image.png", kind);
    assertEquals([read.stamp, read.size, new Uint8Array(read.body)], [evidence.stamp, bytes.length, bytes]);
    assertEquals(new Uint8Array((await r.ingest.ensure("c", "image.png", kind)).bytes), bytes);
    assertEquals(r.store.entryGet("c", "image.png", kind).stamp, evidence.stamp);
    assertEquals((await backing.read(addr, "image.png", kind, { verifyStamp: "obsolete" })).status, 409);
  } finally { await r.close(); }
});

Deno.test("folder evidence: an opened file renamed before observation retains coherent bytes; named revalidation sees replacement", async () => {
  const r = await mkStateRig("folder-rename-evidence"), path = join(r.dir, "image.png");
  const addr = `folder:${r.dir}`, a = new Uint8Array([1]), b = new Uint8Array([2, 3]);
  r.hosts.c = addr;
  let closed = false;
  try {
    await writeFile(path, a);
    await utimes(path, new Date(1000), new Date(1000));
    const result = await readStableFile(path, { opener: async () => {
      const fh = await open(path, "r");
      await rename(path, join(r.dir, "old.png"));
      await writeFile(path, b);
      await utimes(path, new Date(2000), new Date(2000));
      return { stat: () => fh.stat(), readFile: options => fh.readFile(options), close: async () => { closed = true; await fh.close(); } };
    } });
    assertEquals([result.status, result.stamp, result.size, new Uint8Array(result.bytes)], [200, "1000", 1, a]);
    assert(closed);
    await r.ingest.ensureBytes("c", "image.png", result.bytes, { kind: "input", stamp: result.stamp });
    await r.ingest.revalidateNow("c", "image.png", { kind: "input" });
    assertEquals(new Uint8Array((await r.ingest.ensure("c", "image.png", "input")).bytes), b);
    assertEquals(r.store.resourceCacheGet("c", "image.png", "input").stamp, "2000");
  } finally { await r.close(); }
});

for (const verifyStamp of [undefined, "1000"]) Deno.test(`folder evidence: in-place mutation during read rejects without evidence (${verifyStamp})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-folder-mutating-")), path = join(dir, "image.png");
  let closed = false;
  try {
    await writeFile(path, new Uint8Array([1, 2]));
    await utimes(path, new Date(1000), new Date(1000));
    const result = await readStableFile(path, { verifyStamp, opener: async () => {
      const fh = await open(path, "r");
      return { stat: () => fh.stat(), async readFile(options) {
        const bytes = await fh.readFile(options);
        await writeFile(path, new Uint8Array([3, 4, 5]));
        await utimes(path, new Date(2000), new Date(2000));
        return bytes;
      }, close: async () => { closed = true; await fh.close(); } };
    } });
    assertEquals(result, { status: 409 });
    assert(closed);
  } finally { await rm(dir, { recursive: true }); }
});

for (const change of ["mtimeMs", "ctimeMs", "size", "length", "throw"]) Deno.test(`folder evidence: ${change} invalidates handle evidence and always closes`, async () => {
  const before = { mtimeMs: 1, ctimeMs: 2, size: 3, isFile: () => true };
  let observations = 0, closed = false;
  const opener = () => ({
    stat() { return observations++ === 0 ? before : { ...before, ...(change in before ? { [change]: 99 } : {}) }; },
    readFile() { if (change === "throw") throw new Error("read failed"); return new Uint8Array(change === "length" ? 2 : 3); },
    close() { closed = true; },
  });
  const result = await readStableFile("unused", { opener }).catch(error => error);
  if (change === "throw") assertEquals(result.message, "read failed");
  else assertEquals(result, { status: 409 });
  assert(closed);
});

Deno.test("folder host: validation, probe, list newest-first, traversal guard", async () => {
  assert(isFolderHost("folder:/tmp"));
  assertEquals(await validateCollection("fixtures", "folder:" + FIXTURES), null);
  assertEquals(await validateCollection("fixtures", "folder:"), "folder: needs a path");
  assertEquals(await backingFor("folder:" + FIXTURES).probe("folder:" + FIXTURES), true);
  assertEquals(await backingFor("folder:/definitely/not/here").probe("folder:/definitely/not/here"), false);

  // list: newest first by mtime
  const dir = await mkdtemp(join(tmpdir(), "kz-fold-"));
  const watched = ["a.png", "b.png", "c.svg"];
  for (const f of watched) {
    await writeFile(join(dir, f), "junk");
  }
  const now = Date.now();
  // a is oldest (3s back), c is middle (1s back), b is newest (now)
  await utimes(join(dir, "a.png"), new Date(now - 3000), new Date(now - 3000));
  await utimes(join(dir, "c.svg"), new Date(now - 1000), new Date(now - 1000));
  const list = await backingFor("folder:" + dir).list("folder:" + dir);
  const names = list.map((f) => f.name);
  const pos = { a: names.indexOf("a.png"), b: names.indexOf("b.png"), c: names.indexOf("c.svg") };
  assert(pos.b < pos.c && pos.c < pos.a, "newest first");
  assert(list.every((f) => typeof f.size === "number" && f.size > 0), "sizes reported");
  // hidden files skipped, non-renderables skipped
  await writeFile(join(dir, "not-an-image.txt"), "x");
  await writeFile(join(dir, ".hidden.png"), "x");
  const names2 = (await backingFor("folder:" + dir).list("folder:" + dir)).map((f) => f.name);
  assert(!names2.includes("not-an-image.txt"));
  assert(!names2.includes(".hidden.png"));
  await rm(dir, { recursive: true });

  // traversal guard: basename only, no ".."
  const t1 = await backingFor("folder:" + FIXTURES).read("folder:" + FIXTURES, "../state.mjs");
  assertEquals(t1.status, 400);
  const t2 = await backingFor("folder:" + FIXTURES).read("folder:" + FIXTURES, "logo.svg");
  assertEquals(t2.status, 200);
  assertEquals(t2.headers.get("Content-Type"), "image/svg+xml");
  const t3 = await backingFor("folder:" + FIXTURES).read("folder:" + FIXTURES, "flux-basic.png");
  assertEquals(t3.status, 200);
  assertEquals(t3.headers.get("Content-Type"), "image/png");
  const t4 = await backingFor("folder:" + FIXTURES).read("folder:" + FIXTURES, "nope.png");
  assertEquals(t4.status, 404);
});

Deno.test("folder host: routes serve the folder's files and bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-fr-"));
  const rig = await mkStateRig("folder", { dir });
  const { settings, store } = rig;
  const router = makeRouter({ hosts: { fixtures: "folder:" + FIXTURES }, inventory: makeTestInventory({ fixtures: "folder:" + FIXTURES }), store, settings, plugins: null, cache: new Cache(join(dir, "cache")), ingest: new Ingest(store, { fixtures: "folder:" + FIXTURES }, { cache: new Cache(join(dir, "cache")) }) });

  const r = await router.handle(new Request("http://x/api/collections/fixtures/entries"));
  assertEquals(r.status, 200);
  const names = (await r.json()).map((i) => i.name ?? i.filename ?? i);
  assert(names.includes("flux-basic.png"));
  assert(names.includes("logo.svg"));

  const b = await router.handle(new Request("http://x/api/collections/fixtures/entries/logo.svg/bytes"));
  assertEquals(b.status, 200);
  assertEquals(b.headers.get("Content-Type"), "image/svg+xml");
  await b.arrayBuffer();

  const guard = await router.handle(new Request("http://x/api/collections/fixtures/entries/..%2fstate.mjs/bytes"));
  assertEquals(guard.status, 400);
  await guard.arrayBuffer();
  await rm(dir, { recursive: true });
});

Deno.test("folder host: the scraper path extracts metadata from ComfyUI PNGs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-fs-"));
  const rig = await mkStateRig("folder", { dir });
  const { settings, store } = rig;
  const hosts = { fixtures: "folder:" + FIXTURES };
  const s = new Prefetch({ hosts, store, settings, ingest: new Ingest(store, hosts, { cache: new Cache(join(dir, "cache")) }) });
  s.feed("fixtures", ["flux-basic.png", "flux-lora.png"]);
  s.start();
  for (let i = 0; i < 100 && s.pending("fixtures") > 0; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  s.stop();
  assertEquals(s.pending("fixtures"), 0);
  assertEquals(store.metaState("fixtures", "flux-basic.png").meta.seed, 999);
  assert(store.metaState("fixtures", "flux-basic.png").meta.prompt.includes("portrait"));
  await rm(dir, { recursive: true });
});

Deno.test("listing entries: bracket annotation never part of identity", () => {
  assertEquals(parseListingEntry("a.png [123]"), { name: "a.png", size: 123 });
  assertEquals(parseListingEntry("a.png [output]"), { name: "a.png", size: null });
  assertEquals(parseListingEntry("a.png"), { name: "a.png", size: null });
  assertEquals(parseListingEntry("a [b].png [7]"), { name: "a [b].png", size: 7 });
  assertEquals(parseListingEntry("a [b].png"), { name: "a [b].png", size: null });
});

Deno.test("folder host: delete unlinks the file, guarded like every other path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-del-"));
  await writeFile(join(dir, "gone.png"), "junk");

  const ok = await backingFor("folder:" + dir).remove("folder:" + dir, "gone.png");
  assertEquals(ok, { ok: true, mode: "unlink" });
  assertEquals(await backingFor("folder:" + dir).list("folder:" + dir), []);

  const again = await backingFor("folder:" + dir).remove("folder:" + dir, "gone.png");
  assertEquals(again.ok, false);
  assertEquals(again.detail, "already gone");

  assertEquals((await backingFor("folder:" + dir).remove("folder:" + dir, "../outside.png")).detail, "bad filename");
  assertEquals((await backingFor("folder:" + dir).remove("folder:" + dir, "a/b.png")).detail, "bad filename");
  await rm(dir, { recursive: true });
});

Deno.test("folder host: ordinary flat leaf characters are not rejected by Comfy's path grammar", async () => {
  const rig = await mkStateRig("flat-leaves"), address = "folder:" + rig.dir;
  rig.hosts.flat = address; rig.store.collectionAdd("flat", address);
  const names = ["C:file.png", "\\leaf.png", "line\n.png"];
  const { testPng } = await import("./helpers/png.mjs");
  const bytes = testPng(4, 5);
  for (const name of names) await writeFile(join(rig.dir, name), bytes);
  const router = makeRouter({ ...rig });
  try {
    const inventory = await (await router.handle(new Request("http://x/api/collections/flat/entries?inventory=1"))).json();
    assertEquals(inventory.folders, [""]);
    assertEquals(inventory.entries.map((entry) => entry.name).sort(), names.sort());
    for (const name of names) {
      const result = await router.handle(new Request(`http://x/api/collections/flat/entries/${encodeURIComponent(name)}/bytes`));
      assertEquals(result.status, 200);
      assertEquals(new Uint8Array(await result.arrayBuffer()), bytes);
    }
  } finally { await rig.close(); }
});
