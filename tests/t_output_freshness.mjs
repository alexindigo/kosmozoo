import { assert, assertEquals, assertNotEquals, assertRejects } from "jsr:@std/assert";
import { Database } from "@db/sqlite";
import { buildContext } from "../src/context.mjs";
import { Ingest } from "../src/ingest.mjs";
import { makeCollectionInventory } from "../src/backings/index.mjs";
import { mkStateRig } from "./helpers/rig.mjs";

Deno.test("output inventory verifies replacement bytes without a browser byte request or metadata worker", async () => {
  const port = 18358, address = `127.0.0.1:${port}`, upstream = `http://${address}`;
  const fake = new Deno.Command(Deno.execPath(), { args: ["run", "--cached-only", "--allow-net", "--allow-read",
    new URL("./fake-comfy.mjs", import.meta.url).pathname, "--port", String(port)], stdout: "null", stderr: "null" }).spawn();
  let rig, built;
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try {
        const result = await fetch(upstream + "/api/system_stats", { signal: AbortSignal.timeout(250) });
        await result.arrayBuffer();
        if (result.ok) { ready = true; break; }
      } catch { /* boot */ }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert(ready, "fake ComfyUI booted");
    const name = "acropolis.png", mtime = 2_000_000_001;
    const activity = async (body) => {
      const response = await fetch(upstream + "/__test/activity", { method: "POST",
        body: JSON.stringify(body) });
      assertEquals(response.status, 200);
      await response.json();
    };
    const publish = (fixture, at) => activity({ publish: [{ name, fixture, mtime: at }], clearHistory: true });
    const reads = async () => await (await fetch(upstream + "/read-order")).json();
    const expectedHash = async (fixture) => new Uint8Array(await crypto.subtle.digest("SHA-256",
      await Deno.readFile(new URL(`./fixtures/${fixture}`, import.meta.url)))).toHex();
    const oldFixture = "flux-basic.png", newFixture = "flux-lora.png";
    const oldHash = await expectedHash(oldFixture), newHash = await expectedHash(newFixture);
    assertNotEquals(oldHash, newHash);
    await publish(oldFixture, mtime);
    rig = await mkStateRig("output-freshness");
    rig.store.collectionAdd("acropolis", address);
    built = await buildContext({ start: false, env: { HOME: rig.dir }, fakes: {
      stateDir: rig.dir, store: rig.store, settings: rig.settings, cache: rig.cache, hosts: { acropolis: address },
      plugins: { discover: async () => [], list: () => [] }, features: [],
    } });
    const url = "http://engine/api/collections/acropolis/entries";
    const inventory = async () => {
      const response = await built.router.handle(new Request(`${url}?inventory=1`));
      assertEquals(response.status, 200);
      return (await response.json()).entries.find(entry => entry.name === name);
    };
    assertEquals((await inventory()).hash, null);
    assertEquals((await built.ctx.ingest.ensure("acropolis", name)).hash, oldHash);
    const vote = await built.router.handle(new Request(`${url}/${name}/judgment`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vote: "down" }),
    }));
    assertEquals(vote.status, 200);
    assertEquals(await vote.json(), { vote: "down" });
    const before = await inventory();
    assertEquals({ hash: before.hash, judgment: before.judgment }, { hash: oldHash, judgment: { vote: "down" } });
    const bulkDelete = body => built.router.handle(new Request("http://engine/api/collections/acropolis/delete-down-voted", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    const preview = await (await bulkDelete({ preview: true })).json();
    assertEquals(preview.targets, [{ name, outputRevision: before.outputRevision }]);
    const view = `${upstream}/api/view?filename=${name}&type=output`;
    const oldHead = await fetch(view, { method: "HEAD" });
    assertEquals(oldHead.status, 200);
    await publish(newFixture, mtime + 1);
    const newHead = await fetch(view, { method: "HEAD" });
    assertEquals(newHead.status, 200);
    assertEquals(newHead.headers.get("last-modified"), new Date((mtime + 1) * 1000).toUTCString());
    assertNotEquals(newHead.headers.get("etag"), oldHead.headers.get("etag"));

    built.ctx.comfy("acropolis").invalidateInventory();
    const after = await inventory();
    assertEquals(after.modified?.atMs, (mtime + 1) * 1000, "inventory already reports the replacement stamp's source time");
    assertEquals({ hash: after.hash, judgment: after.judgment }, { hash: newHash, judgment: null });
    assertEquals(after.arrivalSeq, before.arrivalSeq, "same name does not mint an arrival");

    const origin = (await (await built.router.handle(new Request(`${url}?inventory=1&arrivals=items-v1`))).json()).origin;
    const patch = (revision, expected = origin, vote = "up") => built.router.handle(new Request(
      `${url}/${name}/judgment?origin=${encodeURIComponent(JSON.stringify(expected))}&outputRevision=${revision}`,
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vote }) },
    ));
    assertEquals((await patch(before.outputRevision)).status, 409, "stale feedback/Undo cannot affect replacement bytes");
    assertEquals((await inventory()).judgment, null);
    assertEquals((await patch(after.outputRevision, { ...origin, incarnation: "retired" })).status, 412);
    assertEquals((await patch(after.outputRevision)).status, 200);
    assertEquals((await inventory()).judgment, { vote: "up" });
    assertEquals((await patch(after.outputRevision, origin, "down")).status, 200);
    const confirmed = await (await bulkDelete({ targets: preview.targets })).json();
    assertEquals(confirmed.deleted, []);
    assertEquals(confirmed.skipped.map(target => target.name), [name], "stale review cannot delete an independently down-voted replacement");
    assertEquals((await inventory()).hash, newHash);
    const replacementFeedback = { vote: "up", favorite: true, bookmark: true, notes: { pos: "new", neg: "recent" }, plugins: { test: { rating: 4 } } };
    // Persist all fields together and verify the public export's current-only projection.
    const rawPatch = (feedback) => built.router.handle(new Request(`${url}/${name}/judgment?outputRevision=${after.outputRevision}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(feedback),
    }));
    const { plugins: _plugins, ...coreFeedback } = replacementFeedback;
    const saved = await rawPatch({ ...coreFeedback, "plugins.test.rating": 4 });
    assertEquals(saved.status, 200);
    assertEquals(await saved.json(), replacementFeedback);
    const getExport = async () => (await (await built.router.handle(new Request("http://engine/api/collections/acropolis/feedback.json"))).json()).entries;
    assertEquals((await getExport())[name], { hash: newHash, ...replacementFeedback });

    const baselineReads = await reads();
    built.ctx.comfy("acropolis").invalidateInventory();
    assertEquals((await inventory()).judgment, replacementFeedback);
    assertEquals(await reads(), baselineReads, "a relist must not GET unchanged output bytes");
    await publish(newFixture, mtime + 2);
    built.ctx.comfy("acropolis").invalidateInventory();
    const touched = await Promise.all([inventory(), inventory()]);
    assertEquals(touched[0], touched[1]);
    assertEquals(touched[0].modified.atMs, (mtime + 2) * 1000);
    assertEquals(touched[0].outputRevision, after.outputRevision);
    assertEquals(touched[0].judgment, replacementFeedback);
    assertEquals(await reads(), [...baselineReads, name], "concurrent readers share the one touch check");

    await activity({ publish: [{ name: `nested/${name}`, fixture: newFixture }], publishInputs: [{ name, fixture: newFixture }],
      publishTemps: [{ name, fixture: newFixture }] });
    assertEquals((await built.ctx.ingest.ensure("acropolis", name, "input")).hash, newHash);
    assertEquals((await built.ctx.ingest.ensure("acropolis", name, "temp")).hash, newHash);
    assertEquals((await built.ctx.ingest.ensure("acropolis", `nested/${name}`)).hash, newHash);
    for (const kind of ["input", "temp"]) assertEquals(rig.store.entryGet("acropolis", name, kind).vote, null);
    assertEquals(rig.store.judgmentGet("acropolis", `nested/${name}`), null);
    await publish(oldFixture, mtime + 3);
    built.ctx.comfy("acropolis").invalidateInventory();
    const returned = await inventory();
    assertEquals(returned.hash, oldHash);
    assertEquals(returned.judgment, { vote: "down" });
    assertEquals(returned.arrivalSeq, before.arrivalSeq);
    assertEquals((await getExport())[name], { hash: oldHash, vote: "down" });
    await publish(newFixture, mtime + 4);
    built.ctx.comfy("acropolis").invalidateInventory();
    assertEquals((await inventory()).judgment, replacementFeedback);
  } finally {
    await built?.close();
    await rig?.close();
    fake.kill("SIGTERM");
    await fake.status;
  }
});

Deno.test("overlapping observations of the same output stamp do not inherit a retired verification", async () => {
  const hosts = { h: "127.0.0.1:1" }, rig = await mkStateRig("freshness-overlap", { hosts });
  const old = await Deno.readFile(new URL("./fixtures/flux-basic.png", import.meta.url));
  const bytes = await Deno.readFile(new URL("./fixtures/flux-lora.png", import.meta.url));
  const snapshot = () => Object.freeze({ items: [{ name: "out.png", stamp: "new" }] });
  let seen = snapshot(), reads = 0;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const bind = { inventory: () => seen, peekInventory: () => seen, disposeInventory: async () => {} };
  const inventory = makeCollectionInventory(hosts, { bindingFactory: () => bind,
    reconcileSnapshot: (...args) => ingest.reconcileInventory(...args) });
  const ingest = new Ingest(rig.store, hosts, { cache: rig.cache, capture: inventory.capture, isCurrent: inventory.isCurrent,
    observedInventory: inventory.peek, backingFor: () => ({ async read() {
      if (++reads === 1) { started.resolve(); await release.promise; }
      return { status: 200, stamp: "new", body: bytes };
    } }) });
  try {
    await ingest.ensureBytes("h", "out.png", old, { stamp: "old" });
    rig.store.judgmentPatch("h", "out.png", { vote: "down" });
    const first = inventory("h");
    await started.promise;
    seen = snapshot();
    const second = inventory("h");
    await Promise.resolve(); await Promise.resolve();
    release.resolve();
    assertEquals(await Promise.all([first, second]), [seen, seen]);
    assertEquals(rig.store.fileInfo("h", "out.png").stamp, "new");
    assertEquals(rig.store.judgmentGet("h", "out.png"), null);
    assertEquals(reads, 2, "the owner cannot reuse an obsolete flight to satisfy a new observation");
  } finally { release.resolve(); await inventory.stop(); await rig.close(); }
});

Deno.test("failed verification withholds replacement facts, without losing the old entry or disrupting a sibling", async () => {
  const name = "out.png", sibling = "sibling.png", bytes = new Uint8Array([1, 2, 3, 4]);
  const time = ms => new Date(ms).toUTCString();
  let mode = "seed", reads = 0;
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, req => {
    const url = new URL(req.url);
    if (url.pathname === "/internal/files/output") return Response.json([name, sibling]);
    if (url.pathname !== "/api/view") return new Response(null, { status: 404 });
    const target = url.searchParams.get("filename") === name;
    const modified = !target ? 2000 : mode === "seed" ? 1000 : 3000;
    const headers = { "Last-Modified": time(modified), "Content-Length": "4", ...(mode === "length" && { ETag: '"one-tag"' }) };
    if (req.method === "HEAD") return new Response(null, { headers });
    reads++;
    if (mode === "missing") return new Response(null, { status: 404 });
    const delivered = mode === "short" || mode === "length" ? bytes.slice(0, 3) : bytes;
    return new Response(delivered, { headers: { ...headers, "Content-Length": String(delivered.length) } });
  });
  const address = `127.0.0.1:${server.addr.port}`, rig = await mkStateRig("freshness-verification-errors");
  let built;
  try {
    rig.store.collectionAdd("h", address);
    built = await buildContext({ start: false, env: { HOME: rig.dir }, fakes: { stateDir: rig.dir,
      store: rig.store, settings: rig.settings, cache: rig.cache, hosts: { h: address },
      plugins: { discover: async () => [], list: () => [] }, features: [] } });
    const url = "http://fixture/api/collections/h/entries";
    const get = async suffix => {
      const reply = await built.router.handle(new Request(url + suffix));
      assertEquals(reply.status, 200);
      return reply.json();
    };
    await get("?inventory=1");
    const seeded = await built.ctx.ingest.ensure("h", name);
    assertEquals(seeded.status, 200);
    rig.store.judgmentPatch("h", name, { vote: "down" });
    const original = await get(`/${name}`);
    const revision = original.outputRevision;
    assertEquals(original.modified.atMs, 1000);
    for (const failure of ["missing", "short", "length"]) {
      mode = failure;
      const before = reads;
      built.ctx.comfy("h").invalidateInventory();
      const listing = await get("?inventory=1&arrivals=items-v1");
      assertEquals(reads, before + 1, `${failure} checked only the known replacement`);
      assertEquals(listing.chronology.complete, false);
      assertEquals(listing.entries.map(row => row.name), [sibling, name], "unverified timestamp cannot move the old output ahead of the sibling");
      const row = listing.entries[1];
      assertEquals(row.modified, null);
      assertEquals(row.size, original.size);
      assertEquals(row.hash, original.hash);
      assertEquals(row.judgment, { vote: "down" });
      assertEquals(row.outputRevision, revision);
      const { arrivalSeq: _arrivalSeq, hasMeta, ...facts } = row;
      assertEquals(hasMeta, original.meta !== null);
      assertEquals(await get(`/${name}`), facts);
      const catalogue = await get(`?catalogue=images-v1&origin=${encodeURIComponent(JSON.stringify(listing.origin))}`);
      assertEquals(catalogue.files.map(row => [row.name, row.hash, row.judgment]), listing.entries.map(row => [row.name, row.hash, row.judgment]));
    }
    mode = "touch";
    built.ctx.comfy("h").invalidateInventory();
    const resolved = await get("?inventory=1");
    assertEquals(resolved.chronology.complete, true);
    assertEquals(resolved.entries.map(row => row.name), [name, sibling]);
    assertEquals(resolved.entries[0].hash, original.hash);
    assertEquals(resolved.entries[0].judgment, { vote: "down" });
    assertEquals(resolved.entries[0].outputRevision, revision);
  } finally { await built?.close(); await rig.close(); await server.shutdown(); }
});

Deno.test("output archive and hash remap roll back together, and same bytes never share feedback across sources", async () => {
  const rig = await mkStateRig("freshness-sql");
  const db = new Database(`${rig.dir}/metadata.db`);
  const name = "out.png", a = "a".repeat(64), b = "b".repeat(64);
  try {
    rig.store.collectionAdd("left", "fake:123");
    rig.store.collectionAdd("right", "fake:123");
    await rig.store.ingestFile("left", name, a, 12, { stamp: "old" });
    await rig.store.ingestFile("right", name, a, 12, { stamp: "old" });
    rig.store.judgmentPatch("left", name, { vote: "down", notes: { neg: "left" } });
    rig.store.entryHide("left", name);
    const before = rig.store.entryJoined("left", name);
    db.exec(`CREATE TRIGGER reject_remap BEFORE UPDATE OF output_revision ON entry
      BEGIN SELECT RAISE(ABORT, 'test failed remap'); END`);
    await assertRejects(() => rig.store.ingestFile("left", name, b, 16, { stamp: "new" }), Error, "test failed remap");
    assertEquals(rig.store.entryJoined("left", name), before);
    assertEquals(db.prepare("SELECT * FROM output_feedback").all(), []);
    assertEquals(db.prepare("SELECT hash FROM content WHERE hash = ?").all(b), []);
    db.exec("DROP TRIGGER reject_remap");
    await rig.store.ingestFile("left", name, b, 16, { stamp: "new" });
    assertEquals(rig.store.entryJoined("left", name).hidden, 1);
    await rig.store.ingestFile("right", name, b, 16, { stamp: "new" });
    await rig.store.ingestFile("right", name, a, 12, { stamp: "returns" });
    assertEquals(rig.store.judgmentGet("right", name), null);
    rig.store.collectionRemove("left");
    rig.store.collectionAdd("left", "fake:123");
    await rig.store.ingestFile("left", name, b, 16, { stamp: "replacement" });
    await rig.store.ingestFile("left", name, a, 12, { stamp: "returns" });
    assertEquals(rig.store.judgmentGet("left", name), null, "re-registered collection cannot recover its previous incarnation's feedback");
  } finally { db.close(); await rig.close(); }
});

Deno.test("v12 rejects the legacy output writer changing a known hash without advancing its revision", async () => {
  const rig = await mkStateRig("freshness-legacy-writer");
  const db = new Database(`${rig.dir}/metadata.db`);
  const host = "legacy", name = "out.png", a = "a".repeat(64), b = "b".repeat(64);
  const feedback = { vote: "down", favorite: true, bookmark: true, notes: { neg: "old bytes" } };
  try {
    rig.store.collectionAdd(host, "fake:123");
    rig.store.judgmentPatch(host, name, feedback);
    // e5e16a9 Store's output UPSERT: it has no revision or archive fields.
    const legacyWrite = db.prepare(`INSERT INTO entry (collection, name, kind, hash, stamp, state, first_seen, last_seen)
      VALUES (?, ?, 'output', ?, ?, 'ingested', ?, ?)
      ON CONFLICT(collection, name, kind) DO UPDATE SET
        width = NULL, height = NULL,
        hash = excluded.hash, stamp = excluded.stamp, state = 'ingested', last_seen = excluded.last_seen`);
    db.exec(`INSERT INTO content (hash, updated_at) VALUES ('${a}', 1), ('${b}', 1)`);
    legacyWrite.run(host, name, a, "first", 1, 1);
    legacyWrite.run(host, name, a, "touch", 2, 2);
    assertEquals(rig.store.outputVersion(host, name), { hash: a, stamp: "touch", revision: 0, state: "ingested" });
    assertEquals(rig.store.judgmentGet(host, name), feedback);
    const before = rig.store.entryJoined(host, name);

    await assertRejects(async () => legacyWrite.run(host, name, b, "replacement", 3, 3), Error, "output hash change requires revision advance");
    await assertRejects(async () => db.exec("UPDATE entry SET hash = NULL WHERE kind = 'output'"), Error, "output hash change requires revision advance");
    assertEquals(rig.store.entryJoined(host, name), before);
    assertEquals(db.prepare("SELECT * FROM output_feedback").all(), []);

    for (const kind of ["input", "temp"]) {
      rig.store.resourceCachePut(host, name, kind, a, "first");
      rig.store.resourceCachePut(host, name, kind, b, "replacement");
      assertEquals(rig.store.resourceCacheGet(host, name, kind), { hash: b, stamp: "replacement" });
    }
    await rig.store.ingestFile(host, name, b, 16, { stamp: "replacement" });
    assertEquals(rig.store.outputVersion(host, name), { hash: b, stamp: "replacement", revision: 1, state: "ingested" });
    assertEquals(rig.store.judgmentGet(host, name), null);
    await rig.store.ingestFile(host, name, a, 12, { stamp: "returns" });
    assertEquals(rig.store.outputVersion(host, name), { hash: a, stamp: "returns", revision: 2, state: "ingested" });
    assertEquals(rig.store.judgmentGet(host, name), feedback);
  } finally { db.close(); await rig.close(); }
});
