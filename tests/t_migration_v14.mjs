import { assert, assertEquals } from "jsr:@std/assert";
import { Database } from "@db/sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.mjs";
import { Cache, sha256 } from "../src/cache.mjs";
import { ContentArchive } from "../src/content-archive.mjs";
import { Ingest } from "../src/ingest.mjs";
import { Settings } from "../src/settings.mjs";
import { makeRouter } from "../src/routes.mjs";
import { makeTestInventory } from "./helpers/rig.mjs";

const graph = { "1": { class_type: "SaveImage", inputs: { filename_prefix: "archive" } } };

Deno.test("migration v13 through v15: adds the graph column before clearing uncertified stamps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-v14-"));
  const path = join(dir, "metadata.db"), hosts = { c: "fake:8188" };
  let store = await Store.open(dir);
  try {
    store.collectionAdd("c", hosts.c);
    const ingest = new Ingest(store, hosts, { cache: new Cache(join(dir, "cache")) });
    const hash = await ingest.ensureBytes("c", "image.png", new Uint8Array([1, 2]), { stamp: "uncertified" });
    store.close(); store = null;

    const legacy = new Database(path);
    legacy.exec("ALTER TABLE content DROP COLUMN graph; PRAGMA user_version = 13");
    const content = legacy.prepare("SELECT * FROM content").all();
    legacy.close();

    store = await Store.open(dir);
    const migrated = new Database(path);
    assertEquals(migrated.prepare("PRAGMA user_version").value()[0], 15);
    assertEquals(migrated.prepare("SELECT * FROM content").all(), content.map(row => ({ ...row, graph: null })));
    migrated.close();
    assertEquals(store.entryGet("c", "image.png").stamp, null);
    await store.metaPut("c", "image.png", { seed: 123 }, { graph, hasWorkflow: true });
    assertEquals(store.contentGraph(hash), graph);
  } finally { store?.close(); await rm(dir, { recursive: true, force: true }); }
});

Deno.test("migration v14 to v15: old false pairs recover once through ordinary reads, preserving graphs, content, feedback and archives", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-v15-"));
  const path = join(dir, "metadata.db"), hosts = { c: "fake:8188" };
  const cache = new Cache(join(dir, "cache")), archive = new ContentArchive(join(dir, "archives"));
  const a = new Uint8Array([1, 2]), b = new Uint8Array([3, 4]), old = new Uint8Array([9]);
  const hashA = await sha256(a), hashB = await sha256(b);
  let store = await Store.open(dir);
  const settings = await Settings.open(dir), inventory = makeTestInventory(hosts);
  const run = crypto.randomUUID();
  let before, archivedFeedback;
  try {
    store.collectionAdd("c", hosts.c);
    const seed = new Ingest(store, hosts, { cache });
    await seed.ensureBytes("c", "image.png", old, { stamp: "old" });
    store.judgmentPatch("c", "image.png", { vote: "down", notes: { neg: "old feedback" } });
    for (const kind of ["input", "temp", "output"]) await seed.ensureBytes("c", "image.png", a, { kind, stamp: "B" });
    store.judgmentPatch("c", "image.png", { vote: "up", favorite: true, bookmark: true, notes: { pos: "A feedback" } });
    await store.metaPut("c", "image.png", { seed: 123 }, { ext: 1, graph, hasWorkflow: true });
    store.entryDimsPut("c", "inventory.png", { width: 2, height: 3 });
    store.variationBegin({ id: run, format: 1, recipeJson: "{}", targetsJson: "[]", summaryJson: "{}",
      resources: [{ id: "image", descriptorJson: "{}" }] });
    await archive.retain(a, record => store.variationAttach(run, "image", record));
    store.variationSeal(run, "{}", "a".repeat(64), "{}");
    store.close(); store = null;

    // v15 changes no table layout. Persist the exact v14 layout and its false
    // hash(A)/stamp(B) rows before opening it through the real migration runner.
    const legacy = new Database(path);
    legacy.exec("UPDATE entry SET stamp = 'inventory-only' WHERE name = 'inventory.png'; PRAGMA user_version = 14");
    before = legacy.prepare("SELECT * FROM entry ORDER BY name, kind").all();
    archivedFeedback = legacy.prepare("SELECT * FROM output_feedback ORDER BY name, hash").all();
    const content = legacy.prepare("SELECT * FROM content ORDER BY hash").all();
    legacy.close();

    store = await Store.open(dir);
    const check = new Database(path);
    assertEquals(check.prepare("PRAGMA user_version").value()[0], 15);
    assertEquals(check.prepare("SELECT * FROM entry ORDER BY name, kind").all(), before.map(row => ({ ...row, stamp: row.hash ? null : row.stamp })));
    assertEquals(check.prepare("SELECT * FROM content ORDER BY hash").all(), content);
    assertEquals(check.prepare("SELECT * FROM output_feedback ORDER BY name, hash").all(), archivedFeedback);
    check.close();
    assertEquals(store.contentGraph(hashA), graph);
    assertEquals(store.judgmentGet("c", "image.png"), { vote: "up", favorite: true, bookmark: true, notes: { pos: "A feedback" } });
    assertEquals(new Uint8Array(await cache.get(hashA)), a);
    assertEquals(new Uint8Array(await archive.read(hashA)), a);
    assertEquals(store.variationResources(run)[0].hash, hashA);

    // Simulate a crash after the repair SQL but before the version write.
    // Retrying the named migration is idempotent before any reacquisition.
    store.close(); store = null;
    const retry = new Database(path); retry.exec("PRAGMA user_version = 14"); retry.close();
    store = await Store.open(dir);
    const retried = new Database(path);
    assertEquals(retried.prepare("SELECT * FROM entry ORDER BY name, kind").all(), before.map(row => ({ ...row, stamp: row.hash ? null : row.stamp })));
    retried.close();

    let reads = 0;
    const backing = { stat: () => ({ stamp: "B", size: b.length }), read: () => {
      reads++; return { status: 200, body: b, stamp: "B", size: b.length };
    } };
    const ingest = new Ingest(store, hosts, { cache, backingFor: () => backing, revalidateMs: Infinity });
    const router = makeRouter({ hosts, store, settings, cache, ingest, inventory });
    for (const kind of ["input", "temp", "output"]) {
      await ingest.revalidateNow("c", "image.png", { kind });
      const response = await router.handle(new Request(`http://x/api/collections/c/entries/image.png/bytes?kind=${kind}`));
      assertEquals(new Uint8Array(await response.arrayBuffer()), b);
      assertEquals(store.entryGet("c", "image.png", kind).stamp, "B");
    }
    assertEquals(reads, 3, "unchanged upstream B is reacquired after clearing false evidence");
    assertEquals(store.fileInfo("c", "image.png").hash, hashB);
    const after = ["input", "temp", "output"].map(kind => store.entryGet("c", "image.png", kind));
    const feedback = new Database(path);
    assert(JSON.stringify(feedback.prepare("SELECT notes FROM output_feedback WHERE hash = ?").get(hashA).notes).includes("A feedback"));
    assertEquals(feedback.prepare("SELECT * FROM output_feedback WHERE hash <> ? ORDER BY name, hash").all(hashA), archivedFeedback);
    feedback.close();
    store.close(); store = await Store.open(dir);
    assertEquals(["input", "temp", "output"].map(kind => store.entryGet("c", "image.png", kind)), after, "second open keeps certified evidence");
    assertEquals(store.contentGraph(hashA), graph);
    assertEquals(new Uint8Array(await cache.get(hashA)), a);
    assertEquals(new Uint8Array(await cache.get(hashB)), b);
    assertEquals(new Uint8Array(await archive.read(hashA)), a);
    assertEquals(store.variationResources(run)[0].hash, hashA);
  } finally { store?.close(); await inventory.stop(); await rm(dir, { recursive: true, force: true }); }
});
