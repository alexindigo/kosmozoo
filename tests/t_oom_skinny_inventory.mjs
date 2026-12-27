import { assert, assertEquals } from "jsr:@std/assert";
import { Database } from "@db/sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as filter from "../client/js/feed-filter-model.mjs";
import { compileVisibility } from "../client/js/image-visibility-model.mjs";
import { makeMetadata } from "../client-solid/store/metadata.js";
import { Ingest } from "../src/ingest.mjs";
import { makeRouter } from "../src/routes.mjs";
import { Store } from "../src/store.mjs";

const collection = "local";
const dims = { width: 80, height: 60 };
const request = path => new Request(`http://test/api/collections/${collection}/${path}`);

async function withStore(run, options) {
  const dir = await mkdtemp(join(tmpdir(), "kz-skinny-"));
  try {
    const store = await Store.open(dir, options);
    try { await run(store, join(dir, "metadata.db")); }
    finally { store.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function put(store, name, byte, meta) {
  await store.ingestFile(collection, name, byte.repeat(32), 200, { stamp: "same", dims });
  await store.metaPut(collection, name, meta);
}

function routerFor(store, names = []) {
  const items = names.map(name => ({ name, stamp: "same", size: 200 }));
  return makeRouter({
    hosts: { [collection]: "fake:8188" }, store,
    inventory: async () => ({ items, chronology: { complete: true } }),
    sourceActivity: { source: () => null },
  });
}

Deno.test("reconciliation never reads stored metadata for unchanged outputs", async () => {
  await withStore(async store => {
    await put(store, "a.png", "aa", { description: "x".repeat(128 * 1024) });
    const oldRead = store.entriesForCollection.bind(store);
    let metadataBytes = 0;
    store.entriesForCollection = (...args) => {
      const rows = oldRead(...args);
      metadataBytes += rows.reduce((sum, row) => sum + new TextEncoder().encode(row.meta ?? "").length, 0);
      return rows;
    };
    const ingest = new Ingest(store, {}, {});
    const token = { id: collection };
    await ingest.reconcileInventory(token, { items: [{ name: "a.png", stamp: "same" }] }, () => true);
    assertEquals(metadataBytes, 0);
    const [row] = store.entriesForReconcile(collection);
    assertEquals(row, { name: "a.png", hash: "aa".repeat(32), stamp: "same",
      output_revision: store.outputVersion(collection, "a.png").revision, state: store.entryGet(collection, "a.png").state });
  });
});

Deno.test("skinny inventory wire size does not grow with ordinary metadata; ZIPs and judgments still arrive", async () => {
  await withStore(async store => {
    const archive = { archive: { count: 1, files: [{ name: "a.png" }] } };
    await put(store, "a.png", "aa", { description: "short" });
    await put(store, "bundle.ZIP", "bb", archive);
    await store.judgmentPatch(collection, "a.png", { vote: "up", favorite: true, bookmark: true, notes: { pos: "keep" } });
    const router = routerFor(store, ["a.png", "bundle.ZIP", "new.png"]);
    const before = await (await router.handle(request("entries?inventory=1"))).json();
    await store.metaPut(collection, "a.png", { description: "x".repeat(1024 * 1024) });
    const after = await (await router.handle(request("entries?inventory=1"))).json();
    assertEquals(after.entries, before.entries);
    assertEquals(JSON.stringify(after.entries).length, JSON.stringify(before.entries).length);
    const [image, zip, fresh] = after.entries;
    assertEquals({ meta: image.meta, hasMeta: image.hasMeta, width: image.width, height: image.height, judgment: image.judgment },
      { meta: null, hasMeta: true, ...dims, judgment: { vote: "up", favorite: true, bookmark: true, notes: { pos: "keep" } } });
    assertEquals({ meta: zip.meta, hasMeta: zip.hasMeta }, { meta: archive, hasMeta: true });
    assertEquals(fresh.hasMeta, false);
    const [imageRow] = store.entriesForListing(collection).filter(row => row.name === image.name);
    assertEquals({ meta: imageRow.meta, has_meta: imageRow.has_meta }, { meta: null, has_meta: 1 });
    const legacy = await (await router.handle(request("entries"))).json();
    assertEquals(legacy[0].meta.description.length, 1024 * 1024);
  });
});

Deno.test("metadata budget preserves small responses and resets both fallback and incremental oversized replies", async () => {
  await withStore(async store => {
    await put(store, "a.png", "aa", { seed: 1 });
    const cursor = store.metaVersion;
    assertEquals(store.metadataSince(collection, ""), {
      v: cursor, changed: true, items: { "a.png": { seed: 1 } }, dims: { "a.png": dims },
    });
    // Raw JSON is under 128 code units, but over 128 UTF-8 bytes.
    const oversized = { text: "\u00e9".repeat(70) };
    await store.metaPut(collection, "a.png", oversized);
    const v = store.metaVersion;
    for (const since of [null, "", 0, v + 1, cursor]) {
      assertEquals(store.metadataSince(collection, since), {
        v, changed: true, reset: true, items: {}, dims: { "a.png": dims },
      });
    }
    assertEquals(store.metadataSince(collection, v), { v, changed: false });
  }, { maxMetaResponseBytes: 128 });
});

Deno.test("an early metadata iteration exit releases its SQLite read snapshot", async () => {
  await withStore(async (store, path) => {
    await put(store, "a.png", "aa", { text: "x".repeat(512) });
    await put(store, "b.png", "bb", { text: "another row" });
    const reply = store.metadataSince(collection);
    assertEquals(reply.reset, true);
    await store.metaPut(collection, "b.png", { text: "new value" });
    const writer = new Database(path);
    try {
      assertEquals(writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
    } finally { writer.close(); }
    assertEquals(store.metadataSince(collection, reply.v).items, { "b.png": { text: "new value" } });
  }, { maxMetaResponseBytes: 128 });
});

Deno.test("server parameter modes match the local compiler and pending excludes hidden/gone outputs", async () => {
  await withStore(async store => {
    const values = { "a.png": "Sea Wolf", "b.png": "sea wolf", "c.png": false, "d.png": null };
    const candidates = [];
    for (const [index, [name, value]] of Object.entries(values).entries()) {
      const meta = { nodes: [{ type: "Custom.Node", inputs: { value } }] };
      await put(store, name, String(index + 1).repeat(2), meta);
      candidates.push({ filename: name, meta });
    }
    await put(store, "hidden-match.png", "ee", candidates[0].meta);
    await put(store, "gone-match.png", "ff", candidates[0].meta);
    store.entryHide(collection, "hidden-match.png");
    store.entryGone(collection, "gone-match.png");
    store.entryHide(collection, "hidden-pending.png");
    store.entryGone(collection, "gone-pending.png");
    store.entryDimsPut(collection, "pending.png", dims);
    store.entryDimsPut(collection, "input.png", dims, "input");
    const router = routerFor(store);
    for (const [parameterMode, parameterValue] of [["present", ""], ["equals", "Sea Wolf"], ["contains", "WOLF"], ["equals", "null"]]) {
      const condition = { parameter: "Custom.Node.value", parameterMode, parameterValue };
      const names = candidates.filter(filter.compileFilter(condition)).map(entry => entry.filename);
      const expected = { names, pending: 1 };
      assertEquals(store.parameterMatches(collection, condition), expected);
      const query = new URLSearchParams({ parameter: condition.parameter, mode: parameterMode, value: parameterValue });
      const reply = await router.handle(request(`parameter-matches?${query}`));
      assertEquals(reply.status, 200);
      assertEquals(await reply.json(), expected);
    }
  });
});

Deno.test("remote parameter matches are authoritative while other conditions and local fallback still compose", () => {
  const selected = { parameter: "T.value", parameterMode: "equals", parameterValue: "0" };
  const meta = { nodes: [{ type: "T", inputs: { value: 0 } }] };
  const remote = { filename: "sub/remote.png" };
  const local = { filename: "sub/local.png", meta };
  assert(compileVisibility({ filter: selected })(local));
  const visible = compileVisibility({ filter: { ...selected, mode: "or", filename: "other" },
    folder: "sub", parameterMatches: new Set([remote.filename]) });
  assertEquals([remote, local, { filename: "sub/other.png" }, { filename: "other.png" }].map(visible),
    [true, false, true, false]);
  assert(filter.matchesParameterCondition(meta, selected));
  assertEquals(filter.registryParameterNames({ T: { inputs: ["value"] }, Empty: {}, Z: { inputs: ["a"] } }),
    ["T.value", "Z.a"]);
});

Deno.test("parameter catalogue includes registry inputs even when inventory graphs are absent", () => {
  assertEquals(filter.registryParameterNames({
    "Custom.Node": { inputs: { text: "string", enabled: "boolean" } },
    Sampler: { inputs: ["seed"] },
    Empty: {},
  }), ["Custom.Node.text", "Custom.Node.enabled", "Sampler.seed"]);
  assertEquals(filter.hasParameterCondition(filter.normalizeFilter({ parameter: "Custom.Node.text" })), true);
  assertEquals(filter.hasParameterCondition(filter.normalizeFilter({ parameter: "Custom.Node.text", parameterMode: "equals" })), false);
});

Deno.test("metadata reset applies dimensions, refreshes only shown records and advances the next poll cursor", async () => {
  const owner = { id: collection, session: 1 };
  const image = { id: "local:a.png", filename: "a.png", hash: "hash", meta: { seed: 1 } };
  const events = [], fresh = { seed: 2 };
  const acquisition = {
    windowVersion: () => 0, foregroundIds: () => [image.id],
    async submit({ run }) { return await run({ priority: "foreground", current: () => true }); },
  };
  const channel = makeMetadata({
    acquisition, owns: value => value === owner, batch: run => run(), setPending() {},
    async meta(_host, cursor) {
      events.push(["poll", cursor]);
      return cursor === 5
        ? { v: 6, changed: true, reset: true, items: {}, dims: { "a.png": dims }, pending: 0 }
        : { v: 6, changed: false, pending: 0 };
    },
    async entry(_host, name) {
      events.push(["read", name]);
      return { name, hash: image.hash, meta: fresh, extracted: true };
    },
    apply(name, _meta, dimensions) { events.push(["dims", name, dimensions]); },
    adopt(name, record) { events.push(["adopt", name, record.meta]); return "applied"; },
  });
  try {
    channel.setContext(owner);
    channel.resume(5, owner);
    channel.show([image]);
    assertEquals(events, []);
    await channel.poll();
    await channel.poll();
    assertEquals(events, [
      ["poll", 5], ["dims", "a.png", dims], ["read", "a.png"], ["adopt", "a.png", fresh], ["poll", 6],
    ]);
  } finally { channel.dispose(); }
});
