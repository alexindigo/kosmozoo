import { assert, assertEquals, assertMatch, assertThrows } from "jsr:@std/assert";
import { Store } from "../src/store.mjs";
import { Database } from "@db/sqlite";

const hash = "a".repeat(64), graphHash = "b".repeat(64);
const resourceId = index => `target-${index}`;
const reference = index => ({
  targetId: `source:folder/${index}.png`, source: "source", name: `folder/${index}.png`,
  originJson: '{"source":"source","address":"source:8188","epoch":4}',
  contextJson: null,
});
const capture = (id = "log") => ({
  id, format: 1, destinationJson: '{"source":"destination","address":"destination:8188","epoch":5}',
  cohortMode: "bulk", recipeJson: '{"recipe":{"seed":18446744073709551615}}', summaryJson: "{}",
  targets: [reference(0), reference(1)],
  resources: [0, 1].map(index => ({ id: resourceId(index), descriptorJson: `{"id":"${resourceId(index)}"}` })), now: 100,
});
const admit = (store, id, index, admittedCount = 1) => {
  store.variationAttach(id, resourceId(index), { hash, bytes: 3, mime: "image/png" });
  store.variationLogStageTarget(id, index, {
    contentHash: hash, resourceId: resourceId(index), graphHash, admittedCount,
    bindingsJson: '[{"input":"image","value":"a.png [input]"}]',
    evidenceJson: admittedCount ? '{"count":"1"}' : '{"problem":"not admitted"}',
  });
};
const seal = (store, id = "log") => {
  store.variationLogBegin(capture(id));
  admit(store, id, 0);
  admit(store, id, 1, 0);
  return store.variationLogSeal(id, '{"name":"saved run"}');
};

async function fixture(run) {
  const dir = await Deno.makeTempDir({ prefix: "kz-run-log-" });
  let store;
  const open = async () => { store?.close(); store = await Store.open(dir); return store; };
  try { await run(await open(), `${dir}/metadata.db`, open); }
  finally { store?.close(); await Deno.remove(dir, { recursive: true }); }
}

Deno.test("history log Store: hidden legacy parent, exact recipe once, idempotent begin and ordered seal", () => fixture((store, path) => {
  const body = capture(), id = body.id;
  const initial = store.variationLogBegin(body);
  assertEquals(initial.capture_state, "preparing");
  assertEquals(initial.target_count, 2);
  assertEquals(store.variationLogRecipe(id), body.recipeJson);
  assertEquals(store.variationGet(id).recipe_json, null);
  assertEquals(store.variationGet(id).snapshot_json, null);
  assert(store.variationGet(id).deleted_at !== null);
  const revision = store.variationRevision();
  assertEquals(store.variationLogBegin(body), initial);
  assertEquals(store.variationRevision(), revision);
  assertThrows(() => store.variationLogBegin({ ...body, targets: body.targets.toReversed() }), Error, "conflict");
  assertThrows(() => store.variationLogBegin({ ...body, recipeJson: "{}" }), Error, "conflict");
  assertThrows(() => store.variationLogBegin({ ...body, resources: [] }), Error, "conflict");
  admit(store, id, 0);
  assertThrows(() => store.variationLogSeal(id, "{}"), Error, "incomplete");
  assertEquals(store.variationLogGet(id).manifest_digest, null);
  admit(store, id, 1, 0);
  const sealed = store.variationLogSeal(id, '{}');
  assertEquals(store.variationLogSeal(id, '{}'), sealed);
  assertEquals(store.variationLogBegin(body), sealed);
  assertEquals(sealed.admitted_total, 1);
  assertEquals(sealed.capture_state, "complete");
  assertMatch(sealed.manifest_digest, /^[0-9a-f]{64}$/);
  assertThrows(() => admit(store, id, 0), Error, "sealed");
  const db = new Database(path);
  try {
    // The rollback image's visibility predicate ignores format.
    assertEquals(db.prepare("SELECT id FROM variation_run WHERE deleted_at IS NULL").all(), []);
    assertEquals(db.prepare("SELECT target_index,filename,admitted_count FROM variation_target ORDER BY target_index").all(), [
      { target_index: 0, filename: "folder/0.png", admitted_count: 1 },
      { target_index: 1, filename: "folder/1.png", admitted_count: 0 },
    ]);
  } finally { db.close(); }
}));

Deno.test("history log Store: point-read one payload and a covering ordered digest scan; detect tampering", () => fixture(async (store, path, reopen) => {
  const { manifest_digest: manifest } = seal(store), queries = [];
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql.includes("variation_target") || sql.includes("variation_run_log")) {
      for (const method of ["get", "all"]) {
        const read = statement[method].bind(statement);
        statement[method] = (...args) => { queries.push({ sql, args, method }); return read(...args); };
      }
    }
    return statement;
  };
  try { store = await reopen(); }
  finally { Database.prototype.prepare = prepare; }
  queries.length = 0;
  assertEquals(store.variationLogTarget("log", 0, manifest).target_id, reference(0).targetId);
  assertEquals(queries.length, 3);
  const [header, point, digests] = queries;
  assertMatch(header.sql, /WHERE l.run_id = \?/);
  assert(!/recipe_json|summary_json|targets_json|snapshot_json/.test(header.sql));
  assertEquals(point.method, "get");
  assertEquals(point.args, ["log", 0]);
  assertMatch(point.sql, /WHERE run_id = \? AND target_index = \?/);
  assertEquals(digests.args, ["log"]);
  assertMatch(digests.sql, /^SELECT target_index,target_digest FROM /);
  const db = new Database(path);
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${digests.sql}`).get("log");
    assertMatch(plan.detail, /USING COVERING INDEX variation_target_manifest/);
    db.exec("UPDATE variation_target SET bindings_json = '[1]' WHERE target_index = 1");
    assertEquals(store.variationLogTarget("log", 0, manifest).target_id, reference(0).targetId);
    assertThrows(() => store.variationLogTarget("log", 1, manifest), Error, "integrity");
    assertThrows(() => store.variationLogTarget("log", 0, hash), Error, "manifest");
    db.exec("UPDATE variation_target SET target_digest = zeroblob(32) WHERE target_index = 1");
    assertThrows(() => store.variationLogTarget("log", 0, manifest), Error, "integrity");
    db.exec("UPDATE variation_target SET target_index = 2 WHERE target_index = 1");
    assertThrows(() => store.variationLogTarget("log", 0, manifest), Error, "integrity");
    db.exec("DELETE FROM variation_target WHERE target_index = 2");
    assertThrows(() => store.variationLogTarget("log", 0, manifest), Error, "integrity");
    db.exec(`UPDATE variation_run_log SET recipe_json = '{}' WHERE run_id = 'log'`);
    assertThrows(() => store.variationLogRecipe("log"), Error, "integrity");
  } finally { db.close(); }
}));

Deno.test("history log Store: target journal, atomic claims, rollback-safe pins and startup uncertainty", () => fixture(async (store, path, reopen) => {
  const { manifest_digest: manifest } = seal(store);
  assertThrows(() => store.variationPrepareEffect("log", "dispatch", "target", "{}", hash), Error, "unavailable");
  store.variationLogPrepareEffect("log", 0, "dispatch", "target", "{}", hash, manifest);
  assertThrows(() => store.variationLogPrepareEffect("log", 1, "dispatch", "target", "{}", hash, manifest), Error, "not admitted");
  const lease = store.variationLogClaimExecution("log", 0, "dispatch", manifest);
  assert(lease);
  assertEquals(store.variationLogClaimExecution("log", 0, "dispatch", manifest), null);
  assertThrows(() => store.variationLogPrepareEffect("log", 1, "0", "permutation", "{}", hash, lease), Error, "execution unavailable");
  store.variationLogPrepareEffect("log", 0, "0", "permutation", '{"value":42}', hash, lease);
  assertEquals(store.variationLogClaimEffect("log", 0, "0", lease), true);
  store.variationLogEffectSent("log", 0, "0");
  const editor = crypto.randomUUID();
  store.variationLeaseAcquire("log", "editor", editor);
  const db = new Database(path);
  try {
    // The rollback image sees an editor-kind pin and cannot retire live resources.
    assertEquals(db.prepare("SELECT kind,target_index FROM variation_lease WHERE lease_id = ?").get(lease), { kind: "editor", target_index: 0 });
    db.exec("DELETE FROM variation_lease WHERE kind = 'execution'");
  } finally { db.close(); }
  store = await reopen();
  assertEquals(store.variationLogGet("log").outcome, "uncertain");
  assertEquals(store.variationLogEffect("log", 0, "0").state, "uncertain");
  assertEquals(store.variationLogEffect("log", 0, "0").result_json, '{"sent":true}');
  assertEquals(store.variationLogEffect("log", 1, "0"), undefined);
  assertEquals(store.variationLogClaimExecution("log", 0, "dispatch", manifest), null);
  assertEquals(store.variationLease("log", lease), undefined);
  assert(store.variationLease("log", editor));
  store.variationTombstone("log");
  store.variationLeaseRelease("log", editor);
  assertEquals(store.variationRetire("log"), []);
  assertEquals(store.variationResource("log", resourceId(0)).hash, hash);
}));
