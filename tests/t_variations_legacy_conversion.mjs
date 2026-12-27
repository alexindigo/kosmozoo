import { assert, assertEquals, assertMatch, assertThrows } from "jsr:@std/assert";
import { createHash } from "node:crypto";
import { parseExactJson, stringifyExactJson } from "../src/parameters.mjs";
import { Store } from "../src/store.mjs";
import { Database } from "@db/sqlite";

const sha = raw => createHash("sha256").update(raw).digest("hex");
const sort = value => Array.isArray(value) ? value.map(sort) : value !== null && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
const json = value => stringifyExactJson(sort(value));
const origin = { source: "s", address: "http://fake:8188", kind: "comfy", incarnation: "source-1" };
const destination = { ...origin, source: "d", incarnation: "source-2" };
const hash = "a".repeat(64), imageHash = "b".repeat(64), photoHash = "c".repeat(64);
const seed = 18446744073709551615n;
const ref = { id: "image-0", kind: "pexels", name: "older.jpg" };
const recipe = { numeric: { seed: { exact: seed } }, images: {} };
const targets = ["🦢.png", "two.png"].map(filename => ({ id: `s:${filename}`, host: "s", filename, origin, context: { origin, graphHash: hash } }));
const graph = { 1: { class_type: "LoadImage", inputs: { image: 'x/🦢".png [output]', seed } } };
const parameterId = "1:image";
const imageResource = { id: "graph-0-0", kind: "reference", host: "s", value: graph[1].inputs.image,
  name: 'x/🦢".png', root: "output", annotated: true };
const isTarget = (target, index) => ({ id: `target-${index}`, kind: "target", name: target.filename, host: "s", root: "output" });

function seedRun(store, id, { incomplete = false, bad, large = false, epoch } = {}) {
  const captured = epoch === undefined ? targets : targets.map(t => ({ ...t, origin: { ...origin, epoch },
    context: { ...t.context, origin: { ...origin, epoch: bad === "epoch" ? "different-epoch" : epoch } } }));
  const recipeJson = json({ format: 1, cohortMode: "bulk", recipe, resources: [ref],
    destination: epoch === undefined ? destination : { ...destination, epoch } });
  const targetsJson = json(captured);
  store.variationBegin({ id, format: 1, recipeJson, targetsJson, summaryJson: '{"name":"saved"}', resources: [{ id: ref.id, descriptorJson: json(ref) }] });
  if (incomplete) return { recipeJson, targetsJson };
  const catalogue = { parameters: [{ id: parameterId, kind: "image", nodeIds: ["1"], key: "image",
    currentValue: imageResource.value, choices: large ? ["\\🦢\"\n".repeat(170_000)] : ["x"] }] };
  const prepared = targets.map((t, index) => ({ id: t.id, host: t.host, filename: t.filename, hash,
    source: { address: origin.address, kind: origin.kind }, graph: index === 0 ? graph : {},
    catalogue: index === 0 ? catalogue : { parameters: [] }, graphResources: index === 0 ? { [parameterId]: imageResource.id } : {} }));
  const resources = [
    [isTarget(targets[0], 0), hash], [imageResource, imageHash], [isTarget(targets[1], 1), hash],
    [ref, photoHash],
  ];
  for (const [descriptor, h] of resources) {
    store.variationReserve(id, descriptor.id, json(descriptor));
    store.variationAttach(id, descriptor.id, { hash: h, bytes: 3, mime: "image/png" });
  }
  const sealed = resources.map(([r, h]) => ({ ...r, hash: h, ...(r === ref && { name: "actual.webp" }) }));
  if (bad === "membership") sealed[2].hash = imageHash;
  if (bad === "order") prepared.reverse();
  if (bad === "binding") prepared[0].graphResources[parameterId] = "target-0";
  const snapshot = { format: 1, cohortMode: "bulk", recipe, resources: sealed, targets: prepared };
  let snapshotJson = json(snapshot);
  if (bad === "syntax") snapshotJson = snapshotJson.replace('"choices":["x"]', '"choices":["x",]');
  const snapshotHash = bad === "digest" ? photoHash : sha(snapshotJson);
  store.variationSeal(id, snapshotJson, snapshotHash, '{"name":"saved","submitted":1}');
  const evidence = [{ index: 0, count: 1, problem: null, counts: { exact: seed } },
    { index: 1, count: 83, problem: { code: "sample", message: "Retain the original problem" } }];
  const admission = json({ snapshotHash, targets: evidence });
  const legacyEffects = [["admission", "admission", admission, admission],
    [bad === "effect" ? "job-2-0" : "job-0-0", "permutation", json({ seed }), '{"promptId":"exact prompt id"}']];
  for (const [key, kind, request, result] of legacyEffects) {
    store.variationPrepareEffect(id, key, kind, request, sha(request));
    assert(store.variationClaimEffect(id, key));
    store.variationEffectResult(id, key, "confirmed", result);
  }
  store.variationOutcome(id, "submitted", '{"name":"saved","submitted":1}', { submitted: 1, total: 1, planned: 1 });
  store.variationLeaseAcquire(id, "editor", `draft-${id}`);
  return { recipeJson, targetsJson, snapshotJson, snapshotHash, evidence };
}

async function fixture(work) {
  const dir = await Deno.makeTempDir({ prefix: "kz-legacy-conversion-" });
  let store;
  async function open() { store?.close(); store = await Store.open(dir); return store; }
  try { await work(await open(), open, `${dir}/metadata.db`); }
  finally { store?.close(); await Deno.remove(dir, { recursive: true }); }
}

Deno.test("legacy conversion: bounded TEXT reads, exact facts, rollback data and old list unchanged across repeat startup", () => fixture(async (store, open) => {
  const id = "sealed", old = seedRun(store, id, { large: true });
  const list = store.variationList(20), before = store.variationGet(id), effects = store.variationEffects(id);
  const blobReads = [], projected = [];
  const openBlob = Database.prototype.openBlob, prepare = Database.prototype.prepare;
  Database.prototype.openBlob = function (options) {
    const blob = openBlob.call(this, options), read = blob.readSync.bind(blob);
    blob.readSync = (offset, buffer) => { blobReads.push({ ...options, offset, size: buffer.length }); return read(offset, buffer); };
    return blob;
  };
  Database.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (/SELECT\b[\s\S]*\bFROM variation_run\b/i.test(sql)) for (const method of ["get", "all", "value"]) {
      const read = statement[method].bind(statement);
      statement[method] = (...args) => { projected.push(sql); return read(...args); };
    }
    return statement;
  };
  try {
    store = await open();
    const header = store.variationLogGet(id);
    assert(blobReads.length > 1);
    assert(blobReads.every(({ table, column, readonly, size }) => table === "variation_run" && column === "snapshot_json" && readonly && size <= 65536));
    assert(!projected.some(sql => /SELECT\s+\*|\bsnapshot_json\s*,|,\s*snapshot_json\s+FROM/i.test(sql)));
    assertEquals(header.legacy, 1);
    assertEquals(header.capture_state, "complete");
    assertEquals(header.admitted_total, 1);
    assertMatch(header.manifest_digest, /^[0-9a-f]{64}$/);
    assertEquals(store.variationLogRecipe(id), old.recipeJson);
    assertEquals(parseExactJson(header.destination_json), destination);
    const first = store.variationLogTarget(id, 0, header.manifest_digest);
    assertEquals(first.content_hash, hash);
    assertEquals(first.graph_hash, sha(json(graph)));
    assertEquals(first.resource_id, "target-0");
    assertEquals(parseExactJson(first.bindings_json), [{ parameterId, nodeId: "1", input: "image", resourceId: imageResource.id,
      hash: imageHash, value: imageResource.value, root: "output" }]);
    assertEquals(parseExactJson(first.evidence_json), old.evidence[0]);
    const second = store.variationLogTarget(id, 1, header.manifest_digest);
    assertEquals(second.admitted_count, 0);
    assertEquals(parseExactJson(second.evidence_json), old.evidence[1]);
    assertEquals(parseExactJson(store.variationResource(id, ref.id).sealed_descriptor_json).name, "actual.webp");
    assertThrows(() => store.variationLogClaimExecution(id, 0, "target-0", header.manifest_digest), Error);
    const n = blobReads.length, revision = store.variationRevision();
    store = await open();
    assertEquals(blobReads.length, n);
    assertEquals(store.variationLogGet(id), header);
    assertEquals(store.variationRevision(), revision);
  } finally { Database.prototype.openBlob = openBlob; Database.prototype.prepare = prepare; }
  assertEquals(store.variationList(20), list);
  assertEquals(store.variationGet(id), before);
  assertEquals(store.variationEffects(id).map(({ target_index, ...effect }) => effect), effects.map(({ target_index, ...effect }) => effect));
  assertEquals(store.variationEffects(id).find(e => e.effect_id === "job-0-0").target_index, 0);
  assert(store.variationLease(id, `draft-${id}`));
}));

Deno.test("legacy conversion: unconvertible siblings roll back individually and stay on the old read path", () => fixture(async (store, open) => {
  const bad = ["membership", "order", "binding", "syntax", "digest", "effect"];
  const retained = bad.map(id => seedRun(store, id, { bad: id }));
  seedRun(store, "valid");
  const messages = [], warn = console.warn;
  console.warn = message => { messages.push(String(message)); };
  try { store = await open(); }
  finally { console.warn = warn; }
  assertEquals(store.variationLogGet("valid").legacy, 1);
  for (const [i, id] of bad.entries()) {
    assertEquals(store.variationLogGet(id), undefined);
    assertEquals(store.variationLogTargetRefs(id), []);
    assertEquals(store.variationResource(id, ref.id).sealed_descriptor_json, null);
    assert(store.variationEffects(id).every(e => e.target_index == null));
    assertEquals(store.variationGet(id).snapshot_json, retained[i].snapshotJson);
    assert(messages.some(m => m.includes(id)), JSON.stringify(messages));
  }
}));

Deno.test("legacy conversion: interrupted capture keeps unsealed references without guessed admission", () => fixture(async (store, open) => {
  const id = "incomplete";
  seedRun(store, id, { incomplete: true });
  // Reserved bytes may exist even if no snapshot was ever sealed.
  store.variationReserve(id, "target-0", json(isTarget(targets[0], 0)));
  store.variationAttach(id, "target-0", { hash, bytes: 3, mime: "image/png" });
  store = await open();
  const header = store.variationLogGet(id);
  assertEquals(header.capture_state, "interrupted");
  assertEquals(header.manifest_digest, null);
  assertEquals(header.admitted_total, null);
  assertEquals(store.variationLogTargetRefs(id).map(t => [t.filename, t.content_hash, t.admitted_count, t.graph_hash]),
    targets.map((t, index) => [t.filename, index === 0 ? hash : null, null, null]));
  assertEquals(store.variationResource(id, "target-0").hash, hash);
  assertEquals(store.variationGet(id).snapshot_json, null);
}));

Deno.test("legacy conversion: epoch-bearing v1 origins are exact historical data, not live authority", () => fixture(async (store, open) => {
  const saved = seedRun(store, "epoch", { epoch: "old-engine" });
  seedRun(store, "epoch-mismatch", { epoch: "old-engine", bad: "epoch" });
  seedRun(store, "epoch-invalid", { epoch: "" });
  store = await open();
  const header = store.variationLogGet("epoch");
  assertEquals(header?.legacy, 1);
  assertEquals(parseExactJson(header.destination_json), { ...destination, epoch: "old-engine" });
  const target = store.variationLogTarget("epoch", 0, header.manifest_digest);
  const original = parseExactJson(saved.targetsJson)[0];
  assertEquals(parseExactJson(target.origin_json), original.origin);
  assertEquals(parseExactJson(target.context_json), original.context);
  assertThrows(() => store.variationLogClaimExecution("epoch", 0, "target-0", header.manifest_digest), Error);
  assertEquals(store.variationLogGet("epoch-mismatch"), undefined);
  assertEquals(store.variationLogGet("epoch-invalid"), undefined);
}));
