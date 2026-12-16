// src/store.mjs - the engine store: content / collection / entry (schema v14)
// + the discovered-node registry.
//
// content — what the bytes ARE: hash → meta, dims, workflow flag
// collection — a namespace of names: a ComfyUI host, a local folder
// entry — collection:name → hash; carries the per-instance state
// (stamp, seen/ingested/gone) and judgment columns
//
// The host-shaped surface (metaState/hashFor/inputCache*/judgment*) is what
// routes, ingest, prefetch and the plugin host consume; each method maps
// onto the three tables.

import { Database } from "@db/sqlite";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { copyFile, readFile, rename } from "node:fs/promises";
import { CorruptStateError } from "./state.mjs";
import { splitHostKey } from "./collections.mjs";
import { SourceArrivals } from "./source-arrivals.mjs";
import { isResourceRoot, sameJsonValue, parseExactJson, stringifyExactJson } from "./parameters.mjs";
import { RUN_LOG_LAYOUT, runLogRecipeHash, runLogTargetDigest, runLogTargetMatches,
  runLogCaptureDigest, runLogManifestDigest } from "./features/variations/run-log-digest.mjs";
import { decodeLegacySnapshot, legacyAdmission, LegacyConversionError, legacyCheckProvenance, legacyEffectAddress,
  legacyJson, legacyObject, legacySealedTarget, legacyTargetRef, legacyTargetResource, requireLegacy,
  validLegacyOrigin } from "./features/variations/legacy-snapshot.mjs";
import { matchesParameterCondition, normalizeFilter } from "../client/js/feed-filter-model.mjs";

const SCHEMA_VERSION = 15;
const CORE_JUDGMENT_FIELDS = new Set(["vote", "favorite", "bookmark", "notes"]);
const MAX_META_RESPONSE_BYTES = 2 * 1024 * 1024;

// @db/sqlite int64 reads already return Number for safe INTEGERs. Keep the
// Store's number-only contract for every row/tuple, including migration reads;
// an unsafe database integer must fail here, not round or leak into JSON.
function numericRow(row) {
  if (row === undefined) return row;
  for (const [column, value] of Object.entries(row)) {
    if (typeof value !== "bigint") continue;
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new RangeError(`SQLite column ${column} exceeds the safe integer range: ${value}`);
    row[column] = number;
  }
  return row;
}

function prepare(db, sql, { rawJson = false } = {}) {
  function openStatement() {
    const statement = db.prepare(sql);
    if (rawJson) statement.disableParseJson();
    return statement;
  }
  const statement = openStatement();
  return {
    run: (...args) => statement.run(...args),
    get: (...args) => numericRow(statement.get(...args)),
    all: (...args) => statement.all(...args).map(numericRow),
    value: (...args) => numericRow(statement.value(...args)),
    *iterate(...params) {
      // The driver only resets iter() when exhausted. An iteration-local
      // statement releases the read snapshot even when the caller stops early.
      const cursor = openStatement();
      try {
        for (const row of cursor.iter(...params)) yield numericRow(row);
      } finally {
        cursor.finalize();
      }
    },
  };
}

function decodeStoredMetadata(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function collectMetadataItem(items, row, remaining) {
  remaining -= Buffer.byteLength(row.meta);
  if (remaining >= 0) {
    const meta = decodeStoredMetadata(row.meta);
    if (meta !== undefined) Object.defineProperty(items, row.name, { value: meta, enumerable: true });
  }
  return remaining;
}

const MIGRATIONS = [
  // v0 → v1: create the single-table metadata store.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        host         TEXT NOT NULL,
        filename     TEXT NOT NULL,
        meta         TEXT,
        source       TEXT,
        has_workflow INTEGER NOT NULL DEFAULT 0,
        nopng        INTEGER NOT NULL DEFAULT 0,
        ext          INTEGER NOT NULL DEFAULT 0,
        updated_at   REAL NOT NULL,
        PRIMARY KEY (host, filename)
      );
    `);
  },
  // v1 → v2: add hash-identity tables (files + images); seed files from metadata.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        host     TEXT NOT NULL,
        filename TEXT NOT NULL,
        hash     TEXT,
        size     INTEGER,
        PRIMARY KEY (host, filename)
      );
      CREATE INDEX IF NOT EXISTS files_by_hash ON files(hash);

      CREATE TABLE IF NOT EXISTS images (
        hash         TEXT PRIMARY KEY,
        meta         TEXT,
        source       TEXT,
        has_workflow INTEGER NOT NULL DEFAULT 0,
        nopng        INTEGER NOT NULL DEFAULT 0,
        ext          INTEGER NOT NULL DEFAULT 0,
        updated_at   REAL NOT NULL
      );
    `);
    const rows = prepare(db, "SELECT host, filename FROM metadata").all();
    const ins = prepare(db, "INSERT OR IGNORE INTO files (host, filename) VALUES (?, ?)");
    const txn = db.transaction((rs) => {
      for (const r of rs) ins.run(r.host, r.filename);
    });
    txn(rows);
  },
  // v2 → v3: files.mtime for cache revalidation.
  (db) => {
    db.exec(`ALTER TABLE files ADD COLUMN mtime REAL`);
  },
  // v3 → v4: the node registry.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS node_registry (
        class_type TEXT PRIMARY KEY,
        title      TEXT,
        inputs     TEXT NOT NULL,
        updated_at REAL NOT NULL
      );
    `);
  },
  // v4 → v5: the input-file cache index.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS input_cache (
        host     TEXT NOT NULL,
        filename TEXT NOT NULL,
        hash     TEXT NOT NULL,
        stamp    TEXT,
        PRIMARY KEY (host, filename)
      );
    `);
  },
  // v5 → v6: files.stamp (+ input_cache.stamp rebuild for the dev-state flavor).
  (db) => {
    db.exec(`ALTER TABLE files ADD COLUMN stamp TEXT`);
    db.exec(`UPDATE files SET stamp = CAST(mtime AS TEXT) WHERE mtime IS NOT NULL`);
    const cols = prepare(db, "PRAGMA table_info(input_cache)").all().map((c) => c.name);
    if (cols.includes("mtime") && !cols.includes("stamp")) {
      db.exec(`
        CREATE TABLE input_cache_new (
          host     TEXT NOT NULL,
          filename TEXT NOT NULL,
          hash     TEXT NOT NULL,
          stamp    TEXT,
          PRIMARY KEY (host, filename)
        );
        INSERT INTO input_cache_new (host, filename, hash, stamp)
          SELECT host, filename, hash, CAST(mtime AS TEXT) FROM input_cache;
        DROP TABLE input_cache;
        ALTER TABLE input_cache_new RENAME TO input_cache;
      `);
    }
  },
  // v6 → v7: content / collection / entry. The DATA fold lives in
  // Store.#foldV7 (it needs the settings document for hosts + hidden).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS content (
        hash          TEXT PRIMARY KEY,
        width         INTEGER,
        height        INTEGER,
        meta          TEXT,
        has_workflow  INTEGER NOT NULL DEFAULT 0,
        ext           INTEGER NOT NULL DEFAULT 0,
        bytes         INTEGER,
        updated_at    REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collection (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,        -- 'comfy' | 'folder' | 'virtual'
        address       TEXT,                 -- host:port | /abs/path | null
        link          TEXT,                 -- virtual → backing collection (future)
        created_at    REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entry (
        collection    TEXT NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        kind          TEXT NOT NULL DEFAULT 'output',  -- 'output' | 'input'
        hash          TEXT REFERENCES content(hash),   -- null until ingested
        stamp         TEXT,
        state         TEXT NOT NULL DEFAULT 'seen',    -- seen | ingested | gone
        vote          TEXT, favorite INTEGER, notes TEXT, hidden INTEGER,
        plugin_fields TEXT,
        width         INTEGER, height INTEGER,         -- dims known before the hash is (the dims pass)
        first_seen    REAL NOT NULL, last_seen REAL NOT NULL,
        PRIMARY KEY (collection, name, kind)
      );
      CREATE INDEX IF NOT EXISTS entry_by_hash ON entry(hash);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    `);
  },
  // v7 → v8: independent per-entry bookmarks; existing entries stay unset.
  (db) => {
    db.exec(`ALTER TABLE entry ADD COLUMN bookmark INTEGER`);
  },
  // v8 → v9: source preferences. Column-aware for a retry after the schema
  // committed but the runner's separate version write did not.
  (db) => {
    db.transaction(() => {
      const columns = new Set(prepare(db, "PRAGMA table_info(collection)").all().map((c) => c.name));
      for (const name of ["pinned", "auto_refresh"]) {
        if (!columns.has(name)) {
          db.exec(`ALTER TABLE collection ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0 CHECK (${name} IN (0, 1))`);
        }
      }
    })();
  },
];


// v9 -> v10: isolated feature records; retry after the separate version write
// changes no old table or row. Bytes remain in the context-owned archive.
MIGRATIONS.push(db => db.transaction(() => db.exec(`
  CREATE TABLE IF NOT EXISTS variation_run (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, format INTEGER NOT NULL,
    recipe_json TEXT, targets_json TEXT, snapshot_json TEXT, snapshot_hash TEXT,
    summary_json TEXT NOT NULL, capture_state TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'preparing', planned_count TEXT,
    submitted_count INTEGER NOT NULL DEFAULT 0, total_count INTEGER,
    updated_at INTEGER NOT NULL, deleted_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS variation_asset (
    hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, mime TEXT, complete INTEGER NOT NULL CHECK(complete = 1)
  );
  CREATE TABLE IF NOT EXISTS variation_asset_ref (
    run_id TEXT NOT NULL REFERENCES variation_run(id), resource_id TEXT NOT NULL,
    hash TEXT REFERENCES variation_asset(hash), descriptor_json TEXT NOT NULL,
    PRIMARY KEY(run_id,resource_id)
  );
  CREATE TABLE IF NOT EXISTS variation_effect (
    run_id TEXT NOT NULL REFERENCES variation_run(id), effect_id TEXT NOT NULL,
    kind TEXT NOT NULL, request_json TEXT NOT NULL, request_hash TEXT NOT NULL,
    state TEXT NOT NULL, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(run_id,effect_id)
  );
  CREATE TABLE IF NOT EXISTS variation_lease (
    lease_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES variation_run(id),
    kind TEXT NOT NULL CHECK(kind IN ('editor','execution')), created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS variation_run_page ON variation_run(created_at DESC,id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS variation_refs_hash ON variation_asset_ref(hash);
  CREATE INDEX IF NOT EXISTS variation_effect_run ON variation_effect(run_id,state);
  CREATE INDEX IF NOT EXISTS variation_lease_run ON variation_lease(run_id);
  INSERT OR IGNORE INTO kv(k,v) VALUES('variations.history.revision','0');
`))());

// Every collection row has a stored incarnation. Rows can arrive without one
// from the v11 upgrade, the legacy fold or an older engine writing a schema-11
// database, so every open assigns the missing ones; assigned values never change.
function assignMissingIncarnations(db) {
  const assign = prepare(db, "UPDATE collection SET incarnation = ? WHERE id = ? AND incarnation IS NULL");
  for (const row of prepare(db, "SELECT id FROM collection WHERE incarnation IS NULL").all()) assign.run(crypto.randomUUID(), row.id);
}

// v10 -> v11: registration identity survives engine lifetimes and upgrade retries.
MIGRATIONS.push(db => db.transaction(() => {
  const columns = prepare(db, "PRAGMA table_info(collection)").all();
  if (!columns.some(column => column.name === "incarnation")) db.exec("ALTER TABLE collection ADD COLUMN incarnation TEXT");
  assignMissingIncarnations(db);
})());

// v11 -> v12: version the current output and preserve its displaced feedback.
MIGRATIONS.push(db => db.transaction(() => {
  if (!prepare(db, "PRAGMA table_info(entry)").all().some(column => column.name === "output_revision")) {
    db.exec("ALTER TABLE entry ADD COLUMN output_revision INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS output_feedback (
    incarnation TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL REFERENCES content(hash),
    vote TEXT, favorite INTEGER, bookmark INTEGER, notes TEXT, plugin_fields TEXT,
    PRIMARY KEY(incarnation, name, hash)
  );
  CREATE TRIGGER IF NOT EXISTS guard_output_hash_revision
    BEFORE UPDATE OF hash ON entry
    WHEN OLD.kind = 'output' AND OLD.hash IS NOT NULL AND NEW.hash IS NOT OLD.hash
      AND (typeof(NEW.output_revision) <> 'integer' OR NEW.output_revision <= OLD.output_revision)
    BEGIN
      SELECT RAISE(ABORT, 'output hash change requires revision advance');
  END;`);
})());

// v12 -> v13: v12 continues to list legacy runs, never new hidden FK parents.
// The lease kind's old CHECK deliberately stays as-is. A target_index on an
// editor-kind pin makes it a streamed execution pin only v13 can retire.
MIGRATIONS.push(db => db.transaction(() => {
  for (const [table, column, type] of [
    ["variation_effect", "target_index", "INTEGER"],
    ["variation_lease", "target_index", "INTEGER"],
    ["variation_asset_ref", "sealed_descriptor_json", "TEXT"],
  ]) {
    if (!prepare(db, `PRAGMA table_info(${table})`).all().some(c => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS variation_run_log (
    run_id TEXT PRIMARY KEY REFERENCES variation_run(id), layout INTEGER NOT NULL, legacy INTEGER NOT NULL,
    format INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
    destination_json TEXT, cohort_mode TEXT NOT NULL, recipe_hash TEXT NOT NULL, capture_hash TEXT,
    recipe_json TEXT, target_count INTEGER NOT NULL, manifest_digest TEXT, admitted_total INTEGER,
    summary_json TEXT, capture_state TEXT, outcome TEXT, planned_count TEXT,
    submitted_count INTEGER NOT NULL DEFAULT 0, total_count INTEGER
  );
  CREATE TABLE IF NOT EXISTS variation_target (
    run_id TEXT NOT NULL REFERENCES variation_run_log(run_id),
    target_index INTEGER NOT NULL CHECK(target_index >= 0),
    target_id TEXT NOT NULL, source TEXT NOT NULL, filename TEXT NOT NULL, origin_json TEXT NOT NULL,
    content_hash TEXT, resource_id TEXT, context_json TEXT, bindings_json TEXT,
    admitted_count INTEGER CHECK(admitted_count >= 0), evidence_json TEXT, graph_hash TEXT, contract_json TEXT,
    target_digest BLOB NOT NULL CHECK(typeof(target_digest) = 'blob' AND length(target_digest) = 32),
    PRIMARY KEY(run_id,target_index)
  );
  CREATE INDEX IF NOT EXISTS variation_run_log_page ON variation_run_log(created_at DESC,run_id DESC) WHERE legacy = 0 AND deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS variation_target_manifest ON variation_target(run_id,target_index,target_digest);
  CREATE INDEX IF NOT EXISTS variation_effect_target ON variation_effect(run_id,target_index,effect_id);
  CREATE INDEX IF NOT EXISTS variation_effect_upload_reuse ON variation_effect(run_id,json_extract(request_json,'$.reuseKey'),state)
    WHERE kind = 'upload' AND target_index IS NOT NULL AND json_valid(request_json);
  CREATE INDEX IF NOT EXISTS variation_stream_pins ON variation_lease(run_id,target_index) WHERE target_index IS NOT NULL;`);
})());

// v13 -> v14: retain history-derived graphs independently of backend history.
MIGRATIONS.push(db => {
  if (!prepare(db, "PRAGMA table_info(content)").all().some(column => column.name === "graph")) {
    db.exec("ALTER TABLE content ADD COLUMN graph TEXT");
  }
});

// v14 -> v15: old hashed rows may pair bytes with an unrelated stat. Retain
// content and feedback; force one ordinary revalidation to certify the bytes.
function invalidateUncertifiedStamps(db) {
  db.exec("UPDATE entry SET stamp = NULL WHERE hash IS NOT NULL AND stamp IS NOT NULL");
}
MIGRATIONS.push(invalidateUncertifiedStamps);

const LOG_TARGET_COLUMNS = `run_id,target_index,target_id,source,filename,origin_json,content_hash,resource_id,context_json,
  bindings_json,admitted_count,evidence_json,graph_hash,contract_json,target_digest`;
const LOG_EFFECT_COLUMNS = `run_id,target_index,effect_id,kind,request_json,request_hash,state,result_json,created_at,updated_at`;
const historyFailure = (message, status = 409) => Object.assign(new Error(`History ${message}`), { status });
const historyHash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
// v12's PK remains (run_id,effect_id); new index-qualified keys cannot alias
// a sibling's ID. Converted effects retain their exact original keys.
const logEffectKey = (index, id) => `log:${index}:${id}`;

// Every recurring statement is prepared ONCE (audit D9: a prepare per call
// is a compile per call — a 3000-file listing compiled ~10k statements).
// The registry is prepared eagerly in open right after the migrations.
const STATEMENTS = {
  variationLegacyNext: `SELECT r.rowid AS blob_row,r.id,r.format,r.created_at,r.updated_at,r.capture_state,
    r.recipe_json,r.targets_json,r.snapshot_hash,r.snapshot_json IS NOT NULL AS has_snapshot
    FROM variation_run r WHERE r.rowid > ? AND (r.deleted_at IS NULL OR r.recipe_json IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM variation_run_log l WHERE l.run_id = r.id) ORDER BY r.rowid LIMIT 1`,
  variationLegacyBegin: `INSERT INTO variation_run_log(run_id,layout,legacy,format,created_at,updated_at,destination_json,
    cohort_mode,recipe_hash,target_count) VALUES(?,?,1,?,?,?,?,?,?,?)`,
  variationLegacySeal: `UPDATE variation_run_log SET manifest_digest = ?,admitted_total = ? WHERE run_id = ? AND legacy = 1`,
  variationLegacyAssets: `SELECT r.resource_id,r.hash,r.descriptor_json,a.complete
    FROM variation_asset_ref r LEFT JOIN variation_asset a ON a.hash = r.hash WHERE r.run_id = ?`,
  variationLegacyProvenance: "UPDATE variation_asset_ref SET sealed_descriptor_json = ? WHERE run_id = ? AND resource_id = ?",
  variationLegacyAdmission: `SELECT kind,state,request_json,request_hash,result_json FROM variation_effect WHERE run_id = ? AND effect_id = 'admission'`,
  variationLegacyEffectKeys: `SELECT effect_id,kind,target_index FROM variation_effect WHERE run_id = ? AND effect_id > ? ORDER BY effect_id LIMIT 128`,
  variationLegacyEffectTarget: "UPDATE variation_effect SET target_index = ? WHERE run_id = ? AND effect_id = ?",
  variationLogHeader: `SELECT l.run_id,l.layout,l.legacy,l.format,l.destination_json,l.cohort_mode,l.recipe_hash,
    l.target_count,l.manifest_digest,l.admitted_total,
    CASE WHEN l.legacy THEN r.deleted_at ELSE l.deleted_at END AS deleted_at,
    CASE WHEN l.legacy THEN r.capture_state ELSE l.capture_state END AS capture_state
    FROM variation_run_log l JOIN variation_run r ON r.id = l.run_id WHERE l.run_id = ?`,
  variationLogGet: `SELECT l.run_id,l.layout,l.legacy,l.format,l.destination_json,l.cohort_mode,l.recipe_hash,l.capture_hash,
    l.target_count,l.manifest_digest,l.admitted_total,l.created_at,
    CASE WHEN l.legacy THEN r.updated_at ELSE l.updated_at END AS updated_at,
    CASE WHEN l.legacy THEN r.deleted_at ELSE l.deleted_at END AS deleted_at,
    CASE WHEN l.legacy THEN r.summary_json ELSE l.summary_json END AS summary_json,
    CASE WHEN l.legacy THEN r.capture_state ELSE l.capture_state END AS capture_state,
    CASE WHEN l.legacy THEN r.outcome ELSE l.outcome END AS outcome,
    CASE WHEN l.legacy THEN r.planned_count ELSE l.planned_count END AS planned_count,
    CASE WHEN l.legacy THEN r.submitted_count ELSE l.submitted_count END AS submitted_count,
    CASE WHEN l.legacy THEN r.total_count ELSE l.total_count END AS total_count
    FROM variation_run_log l JOIN variation_run r ON r.id = l.run_id WHERE l.run_id = ?`,
  variationLogRecipe: `SELECT CASE WHEN l.legacy THEN r.recipe_json ELSE l.recipe_json END AS recipe_json,l.recipe_hash
    FROM variation_run_log l JOIN variation_run r ON r.id = l.run_id WHERE l.run_id = ?`,
  variationParentState: "SELECT capture_state,deleted_at,recipe_json IS NOT NULL AS has_recipe FROM variation_run WHERE id = ?",
  variationParentBegin: `INSERT INTO variation_run(id,created_at,format,summary_json,capture_state,outcome,updated_at,deleted_at)
    VALUES(?,?,?,'{}','log','log',?,?)`,
  variationLogBegin: `INSERT INTO variation_run_log(run_id,layout,legacy,format,created_at,updated_at,destination_json,
    cohort_mode,recipe_hash,capture_hash,recipe_json,target_count,summary_json,capture_state,outcome)
    VALUES(?,?,0,?,?,?,?,?,?,?,?,?,?,'preparing','preparing')`,
  variationLogSeal: `UPDATE variation_run_log SET manifest_digest = ?,admitted_total = ?,total_count = ?,summary_json = ?,recipe_json = ?,recipe_hash = ?,planned_count = ?,
    capture_state = 'complete',updated_at = ? WHERE run_id = ?`,
  variationLogOutcome: `UPDATE variation_run_log SET outcome = ?,summary_json = ?,submitted_count = ?,total_count = ?,
    planned_count = ?,updated_at = ? WHERE run_id = ? AND legacy = 0`,
  variationLogTombstone: `UPDATE variation_run_log SET deleted_at = ?,updated_at = ?
    WHERE run_id = ? AND legacy = 0 AND deleted_at IS NULL`,
  variationLogCompact: "UPDATE variation_run_log SET recipe_json = NULL,manifest_digest = NULL WHERE run_id = ?",
  variationLogTargetsDrop: "DELETE FROM variation_target WHERE run_id = ?",
  variationLogTargetAdd: `INSERT INTO variation_target(${LOG_TARGET_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  variationLogTarget: `SELECT ${LOG_TARGET_COLUMNS} FROM variation_target WHERE run_id = ? AND target_index = ?`,
  variationLogTargetRefs: `SELECT target_index,target_id,source,filename,origin_json,content_hash,resource_id,context_json,
    admitted_count,evidence_json,graph_hash FROM variation_target WHERE run_id = ? ORDER BY target_index`,
  variationLogTargetDigests: `SELECT target_index,target_digest FROM variation_target INDEXED BY variation_target_manifest
    WHERE run_id = ? ORDER BY target_index`,
  variationLogTargetStage: `UPDATE variation_target SET content_hash = ?,resource_id = ?,context_json = ?,bindings_json = ?,
    admitted_count = ?,evidence_json = ?,graph_hash = ?,contract_json = ?,target_digest = ? WHERE run_id = ? AND target_index = ?`,
  variationLogAdmission: "SELECT COUNT(admitted_count) AS n,COALESCE(SUM(admitted_count),0) AS total FROM variation_target WHERE run_id = ?",
  variationLogEffect: `SELECT ${LOG_EFFECT_COLUMNS} FROM variation_effect WHERE run_id = ? AND target_index = ? AND effect_id = ?`,
  variationLogAdmittedIndices: `SELECT target_index FROM variation_target WHERE run_id = ? AND admitted_count > 0 ORDER BY target_index`,
  variationLogUploadReuse: `SELECT state,result_json FROM variation_effect
    WHERE run_id = ? AND kind = 'upload' AND target_index IS NOT NULL AND json_valid(request_json)
      AND json_extract(request_json,'$.reuseKey') = ? AND state IN ('confirmed','uncertain','started')
    ORDER BY state DESC LIMIT 1`,
  variationLogEffectSlice: `SELECT substr(CAST(CASE WHEN ?1 = 'request' THEN request_json
    ELSE result_json -> '$.proof' END AS BLOB),?2,?3) AS bytes FROM variation_effect
    WHERE run_id = ?4 AND target_index = ?5 AND effect_id = ?6`,
  variationLogDispositions: `SELECT (SELECT COUNT(*) FROM variation_target WHERE run_id = ?1 AND admitted_count > 0) AS admitted,
    COUNT(CASE WHEN kind = 'target' AND state = 'confirmed' THEN 1 END) AS confirmed,
    COUNT(CASE WHEN state = 'started' THEN 1 END) AS active,COUNT(CASE WHEN state = 'uncertain' THEN 1 END) AS uncertain
    FROM variation_effect WHERE run_id = ?1`,
  variationLogProblems: `SELECT t.target_index,t.filename,t.source,
    CASE WHEN json_type(t.evidence_json,'$.problem') = 'object' THEN t.evidence_json -> '$.problem' ELSE e.result_json -> '$.problem' END AS problem_json
    FROM variation_target t LEFT JOIN variation_effect e ON e.run_id = t.run_id AND e.target_index = t.target_index AND e.kind = 'target'
    WHERE t.run_id = ? AND COALESCE(json_type(t.evidence_json,'$.problem') = 'object',0) + COALESCE(json_type(e.result_json,'$.problem') = 'object',0) > 0
    ORDER BY t.target_index LIMIT 16`,
  variationLogEffectPrepare: `INSERT INTO variation_effect(run_id,target_index,effect_id,kind,request_json,request_hash,state,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'prepared',?,?)`,
  variationLogEffectSkip: `INSERT INTO variation_effect(run_id,target_index,effect_id,kind,request_json,request_hash,state,result_json,created_at,updated_at)
    VALUES(?,?,?,'permutation',?,?,'rejected',?,?,?)`,
  variationLogTargetExpire: `INSERT INTO variation_effect(run_id,target_index,effect_id,kind,request_json,request_hash,state,result_json,created_at,updated_at)
    VALUES(?,?,?,'target',?,?,'rejected',?,?,?)`,
  variationLogExecutionPin: `INSERT INTO variation_lease(lease_id,run_id,target_index,kind,created_at) VALUES(?,?,?,'editor',?)`,
  variationRecoveryLogCaptures: `UPDATE variation_run_log SET capture_state = 'interrupted',outcome = 'interrupted',updated_at = ?
    WHERE legacy = 0 AND capture_state = 'preparing'`,
  variationRecoveryLogRuns: `UPDATE variation_run_log SET outcome = CASE WHEN EXISTS
    (SELECT 1 FROM variation_effect e WHERE e.run_id = variation_run_log.run_id AND e.state = 'uncertain')
    THEN 'uncertain' ELSE 'interrupted' END,
    submitted_count = (SELECT COUNT(*) FROM variation_effect e WHERE e.run_id = variation_run_log.run_id AND e.kind = 'permutation' AND e.state IN ('confirmed','partial')),
    updated_at = ? WHERE legacy = 0 AND (outcome = 'preparing' OR (outcome <> 'uncertain' AND EXISTS
    (SELECT 1 FROM variation_effect e WHERE e.run_id = variation_run_log.run_id AND e.state = 'uncertain')))`,
  variationGet: "SELECT * FROM variation_run WHERE id = ?",
  variationLegacyRead: `SELECT id,created_at,format,summary_json,capture_state,outcome,planned_count,submitted_count,total_count,
    deleted_at,updated_at,recipe_json,targets_json,snapshot_hash FROM variation_run WHERE id = ?`,
  variationLegacySnapshot: "SELECT snapshot_json FROM variation_run WHERE id = ? AND NOT EXISTS (SELECT 1 FROM variation_run_log WHERE run_id = ?)",
  variationLegacyRecovery: `SELECT r.snapshot_json, r.snapshot_hash FROM variation_run r
    JOIN variation_run_log l ON l.run_id = r.id AND l.legacy = 1 WHERE r.id = ?`,
  variationArchiveCounts: "SELECT COUNT(*) AS total,COUNT(hash) AS saved FROM variation_asset_ref WHERE run_id = ?",
  variationArchiveMissing: "SELECT resource_id,descriptor_json FROM variation_asset_ref WHERE run_id = ? AND hash IS NULL ORDER BY resource_id LIMIT 16",
  ...Object.fromEntries([false, true].map(scoped => [scoped ? "variationTargetEffectCounts" : "variationEffectCounts",
    `WITH jobs AS (SELECT state, CASE WHEN json_valid(result_json) THEN (result_json -> '$.sent') = 'true' ELSE 0 END AS sent
    FROM variation_effect ${scoped ? "INDEXED BY variation_effect_target" : ""}
    WHERE run_id = ?1 ${scoped ? "AND target_index = ?2" : ""} AND kind = 'permutation')
    SELECT COUNT(CASE WHEN sent THEN 1 END) AS sent,
      COUNT(CASE WHEN state = 'confirmed' THEN 1 END) AS confirmed,
      COUNT(CASE WHEN state = 'partial' THEN 1 END) AS partial,
      COUNT(CASE WHEN state IN ('started','uncertain','unknown') THEN 1 END) AS unknown,
      COUNT(CASE WHEN sent OR state IN ('started','confirmed','partial','uncertain','unknown') THEN 1 END) AS attempted FROM jobs`])),
  variationInputScalingSkips: `SELECT skip.value ->> '$.reason' AS reason, COUNT(*) AS count
    FROM variation_effect e JOIN json_each(e.request_json, '$.inputScaling.skips') skip
    WHERE e.run_id = ? AND e.kind = 'permutation' GROUP BY reason`,
  variationList: `WITH legacy_page AS (
    SELECT r.id,r.created_at,r.format,r.summary_json,r.capture_state,r.outcome,r.planned_count,r.submitted_count,r.total_count,r.updated_at,
    CASE WHEN l.run_id IS NOT NULL THEN l.destination_json WHEN json_valid(r.recipe_json) THEN r.recipe_json -> '$.destination' END AS destination_json,
    CASE WHEN l.run_id IS NOT NULL THEN (SELECT json_group_array(json(t.origin_json)) FROM
      (SELECT origin_json FROM variation_target WHERE run_id = r.id ORDER BY target_index) t)
    ELSE (SELECT json_group_array(json(t.origin)) FROM (SELECT e.value -> '$.origin' AS origin
      FROM json_each(CASE WHEN json_valid(r.targets_json) THEN r.targets_json END) e WHERE e.type = 'object' ORDER BY e.key) t)
    END AS target_origins_json FROM variation_run r LEFT JOIN variation_run_log l ON l.run_id = r.id
    WHERE r.deleted_at IS NULL AND (r.created_at < ?1 OR (r.created_at = ?2 AND r.id < ?3)) ORDER BY r.created_at DESC,r.id DESC LIMIT ?4
    ), log_page AS (
    SELECT l.run_id AS id,l.created_at,l.format,l.summary_json,l.capture_state,l.outcome,l.planned_count,l.submitted_count,l.total_count,l.updated_at,l.destination_json,
    (SELECT json_group_array(json(t.origin_json)) FROM
      (SELECT origin_json FROM variation_target WHERE run_id = l.run_id ORDER BY target_index) t) AS target_origins_json
    FROM variation_run_log l WHERE l.legacy = 0 AND l.deleted_at IS NULL AND (l.created_at < ?1 OR (l.created_at = ?2 AND l.run_id < ?3))
    ORDER BY l.created_at DESC,l.run_id DESC LIMIT ?4
    ) SELECT * FROM legacy_page UNION ALL SELECT * FROM log_page ORDER BY created_at DESC,id DESC LIMIT ?4`,
  variationBegin: `INSERT INTO variation_run(id,created_at,format,recipe_json,targets_json,summary_json,capture_state,updated_at)
    VALUES(?,?,?,?,?,?,'preparing',?)`,
  variationReserve: "INSERT INTO variation_asset_ref(run_id,resource_id,descriptor_json) VALUES(?,?,?)",
  variationResource: `SELECT r.run_id,r.resource_id,r.hash,r.descriptor_json,r.sealed_descriptor_json,a.bytes
    FROM variation_asset_ref r LEFT JOIN variation_asset a ON a.hash = r.hash WHERE r.run_id = ? AND r.resource_id = ?`,
  variationResources: "SELECT run_id,resource_id,hash,descriptor_json,sealed_descriptor_json FROM variation_asset_ref WHERE run_id = ? ORDER BY rowid",
  variationAsset: "INSERT OR IGNORE INTO variation_asset(hash,bytes,mime,complete) VALUES(?,?,?,1)",
  variationAttach: "UPDATE variation_asset_ref SET hash = ? WHERE run_id = ? AND resource_id = ? AND hash IS NULL",
  variationSeal: "UPDATE variation_run SET snapshot_json = ?, snapshot_hash = ?, summary_json = ?, capture_state = 'complete', updated_at = ? WHERE id = ?",
  variationOutcome: "UPDATE variation_run SET outcome = ?, summary_json = ?, submitted_count = ?, total_count = ?, planned_count = ?, updated_at = ? WHERE id = ?",
  variationTombstone: "UPDATE variation_run SET deleted_at = ?,updated_at = ? WHERE id = ? AND deleted_at IS NULL",
  variationLease: "SELECT run_id,lease_id,kind,created_at,target_index FROM variation_lease WHERE run_id = ? AND lease_id = ?",
  variationLeaseAdd: "INSERT INTO variation_lease(lease_id,run_id,kind,created_at) VALUES(?,?,?,?)",
  variationLeaseRelease: "DELETE FROM variation_lease WHERE run_id = ? AND lease_id = ?",
  variationPins: "SELECT COUNT(*) AS n FROM variation_lease WHERE run_id = ?",
  variationExecutionPins: "SELECT COUNT(*) AS n FROM variation_lease WHERE run_id = ? AND kind = 'execution'",
  variationBusy: "SELECT COUNT(*) AS n FROM variation_effect WHERE run_id = ? AND state IN ('started','uncertain')",
  variationRefsDrop: "DELETE FROM variation_asset_ref WHERE run_id = ?",
  variationCompact: "UPDATE variation_run SET recipe_json = NULL,targets_json = NULL,snapshot_json = NULL WHERE id = ?",
  variationEffectsCompact: "UPDATE variation_effect SET request_json = 'null',result_json = NULL WHERE run_id = ?",
  variationAssetRefs: "SELECT COUNT(*) AS n FROM variation_asset_ref WHERE hash = ?",
  variationAssetForget: "DELETE FROM variation_asset WHERE hash = ? AND NOT EXISTS(SELECT 1 FROM variation_asset_ref WHERE hash = ?)",
  variationUnreferencedAssets: "SELECT hash FROM variation_asset WHERE NOT EXISTS(SELECT 1 FROM variation_asset_ref r WHERE r.hash = variation_asset.hash)",
  variationEffectGet: "SELECT * FROM variation_effect WHERE run_id = ? AND effect_id = ?",
  variationEffects: "SELECT * FROM variation_effect WHERE run_id = ? ORDER BY rowid",
  variationEffectPrepare: `INSERT INTO variation_effect(run_id,effect_id,kind,request_json,request_hash,state,created_at,updated_at)
    VALUES(?,?,?,?,?,'prepared',?,?)`,
  variationEffectClaim: "UPDATE variation_effect SET state = 'started',updated_at = ? WHERE run_id = ? AND effect_id = ? AND state = 'prepared'",
  variationEffectSent: "UPDATE variation_effect SET result_json = '{\"sent\":true}',updated_at = ? WHERE run_id = ? AND effect_id = ? AND kind = 'permutation' AND state = 'started' AND result_json IS NULL",
  variationEffectResult: "UPDATE variation_effect SET state = ?,result_json = ?,updated_at = ? WHERE run_id = ? AND effect_id = ? AND state = 'started'",
  variationRecoveryEffects: "UPDATE variation_effect SET state = 'uncertain',updated_at = ? WHERE state = 'started'",
  variationRecoveryExecutionRuns: "SELECT DISTINCT run_id FROM variation_lease WHERE kind = 'execution' OR target_index IS NOT NULL",
  variationRecoveryExecutionPins: "DELETE FROM variation_lease WHERE kind = 'execution' OR target_index IS NOT NULL",
  variationRecoveryCaptures: "UPDATE variation_run SET capture_state = 'interrupted',outcome = 'interrupted',updated_at = ? WHERE capture_state = 'preparing'",
  variationRecoveryRuns: `UPDATE variation_run SET outcome = CASE WHEN EXISTS
    (SELECT 1 FROM variation_effect e WHERE e.run_id = variation_run.id AND e.state = 'uncertain')
    THEN 'uncertain' ELSE 'interrupted' END,
    submitted_count = (SELECT COUNT(*) FROM variation_effect e WHERE e.run_id = variation_run.id AND e.kind = 'permutation' AND e.state IN ('confirmed','partial')),
    updated_at = ? WHERE outcome = 'preparing' OR (outcome <> 'uncertain' AND EXISTS
    (SELECT 1 FROM variation_effect e WHERE e.run_id = variation_run.id AND e.state = 'uncertain'))`,
  variationBump: "UPDATE kv SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) WHERE k = 'variations.history.revision'",
  kvGet: "SELECT v FROM kv WHERE k = ?",
  kvSet: "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
  bumpMeta: "UPDATE kv SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) WHERE k = 'meta_version'",
  collectionsAll: "SELECT id, kind, address, link, created_at, pinned, auto_refresh, incarnation FROM collection ORDER BY rowid",
  collectionGet: "SELECT id, kind, address, link, created_at, pinned, auto_refresh, incarnation FROM collection WHERE id = ?",
  // a re-add with a DIFFERENT address must not silently re-point the id —
  // the route answers 409; the statement itself never updates
  collectionAdd: "INSERT OR IGNORE INTO collection (id, kind, address, created_at, pinned, auto_refresh, incarnation) VALUES (?, ?, ?, ?, ?, ?, ?)",
  collectionPatch: "UPDATE collection SET pinned = COALESCE(?, pinned), auto_refresh = COALESCE(?, auto_refresh) WHERE id = ?",
  collectionRemove: "DELETE FROM collection WHERE id = ?",
  ensureCollection: "INSERT OR IGNORE INTO collection (id, kind, address, created_at, incarnation) VALUES (?, 'comfy', NULL, ?, ?)",
  nodeRegGet: "SELECT title, inputs FROM node_registry WHERE class_type = ?",
  nodeRegPut: "INSERT INTO node_registry (class_type, title, inputs, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(class_type) DO UPDATE SET title = excluded.title, inputs = excluded.inputs, updated_at = excluded.updated_at",
  nodeRegAll: "SELECT class_type, title, inputs FROM node_registry",
  resourceCacheGet: "SELECT hash, stamp FROM entry WHERE collection = ? AND name = ? AND kind = ?",
  contentPlaceholder: "INSERT OR IGNORE INTO content (hash, updated_at) VALUES (?, ?)",
  resourceCachePut: `INSERT INTO entry (collection, name, kind, hash, stamp, state, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, 'ingested', ?, ?)
       ON CONFLICT(collection, name, kind) DO UPDATE SET
         width = NULL, height = NULL,
         hash = excluded.hash, stamp = excluded.stamp, state = 'ingested', last_seen = excluded.last_seen`,
  hashFor: "SELECT hash FROM entry WHERE collection = ? AND name = ? AND kind = 'output'",
  fileInfo: "SELECT hash, stamp FROM entry WHERE collection = ? AND name = ? AND kind = 'output'",
  outputVersion: "SELECT hash, stamp, output_revision AS revision, state FROM entry WHERE collection = ? AND name = ? AND kind = 'output'",
  entryGet: "SELECT collection, name, kind, hash, stamp, state, vote, favorite, bookmark, notes, hidden, plugin_fields, width, height, first_seen, last_seen FROM entry WHERE collection = ? AND name = ? AND kind = ?",
  // one joined row per entry (entry ⟕ content) — judgment, dims and byte
  // size arrive in the SAME row, so a listing never queries per entry
  entryJoined: `SELECT e.name, e.hash, e.stamp, e.output_revision, e.state, e.hidden, e.vote, e.favorite, e.bookmark, e.notes, e.plugin_fields,
       CASE WHEN e.hash IS NULL THEN e.width ELSE c.width END AS width,
       CASE WHEN e.hash IS NULL THEN e.height ELSE c.height END AS height,
       c.bytes, c.meta
     FROM entry e LEFT JOIN content c ON c.hash = e.hash
     WHERE e.collection = ? AND e.name = ? AND e.kind = 'output'`,
  entriesForCollection: `SELECT e.name, e.hash, e.stamp, e.output_revision, e.state, e.hidden, e.vote, e.favorite, e.bookmark, e.notes, e.plugin_fields,
       CASE WHEN e.hash IS NULL THEN e.width ELSE c.width END AS width,
       CASE WHEN e.hash IS NULL THEN e.height ELSE c.height END AS height,
       c.bytes, c.meta
     FROM entry e LEFT JOIN content c ON c.hash = e.hash
     WHERE e.collection = ? AND e.kind = ?`,
  entriesForReconcile: `SELECT name, hash, stamp, output_revision, state FROM entry WHERE collection = ? AND kind = ?`,
  entriesForListing: `SELECT e.name, e.hash, e.stamp, e.output_revision, e.state, e.hidden, e.vote, e.favorite, e.bookmark, e.notes, e.plugin_fields,
       COALESCE(c.width, e.width) AS width, COALESCE(c.height, e.height) AS height, c.bytes,
       CASE WHEN c.meta IS NOT NULL THEN 1 ELSE 0 END AS has_meta,
       CASE WHEN lower(e.name) LIKE '%.zip' THEN c.meta ELSE NULL END AS meta
     FROM entry e LEFT JOIN content c ON c.hash = e.hash
     WHERE e.collection = ? AND e.kind = ?`,
  parameterMatches: `SELECT e.name, e.hash, c.meta
     FROM entry e LEFT JOIN content c ON c.hash = e.hash
     WHERE e.collection = ? AND e.kind = 'output' AND e.state <> 'gone' AND e.hidden IS NOT 1
       AND (e.hash IS NULL OR c.meta IS NOT NULL)`,
  entryInsertSeen: "INSERT OR IGNORE INTO entry (collection, name, kind, state, first_seen, last_seen) VALUES (?, ?, 'output', 'seen', ?, ?)",
  entryGone: "UPDATE entry SET state = 'gone', last_seen = ? WHERE collection = ? AND name = ? AND kind = 'output'",
  entryHide: "UPDATE entry SET hidden = 1, last_seen = ? WHERE collection = ? AND name = ? AND kind = 'output'",
  hiddenNames: "SELECT name FROM entry WHERE collection = ? AND kind = 'output' AND hidden = 1",
  votedNames: "SELECT name, vote FROM entry WHERE collection = ? AND kind = 'output' AND vote IN ('up', 'down')",
  contentGet: "SELECT hash, width, height, meta, has_workflow, ext, bytes, updated_at FROM content WHERE hash = ?",
  contentGraph: "SELECT graph FROM content WHERE hash = ?",
  contentIngest: `INSERT INTO content (hash, bytes, width, height, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(hash) DO UPDATE SET bytes = COALESCE(excluded.bytes, content.bytes),
         width = COALESCE(excluded.width, content.width),
         height = COALESCE(excluded.height, content.height)`,
  entriesByHash: "SELECT collection, name FROM entry WHERE hash = ? AND kind = 'output'",
  entryOutputIngest: `INSERT INTO entry (collection, name, kind, hash, stamp, state, first_seen, last_seen)
       VALUES (?, ?, 'output', ?, ?, 'ingested', ?, ?)
       ON CONFLICT(collection, name, kind) DO UPDATE SET
         width = NULL, height = NULL,
         hash = excluded.hash, stamp = excluded.stamp,
         state = CASE WHEN entry.state = 'gone' THEN 'gone' ELSE 'ingested' END, last_seen = excluded.last_seen`,
  archiveOutputFeedback: `INSERT OR REPLACE INTO output_feedback (incarnation, name, hash, vote, favorite, bookmark, notes, plugin_fields)
       SELECT c.incarnation, e.name, e.hash, e.vote, e.favorite, e.bookmark, e.notes, e.plugin_fields
       FROM entry e JOIN collection c ON c.id = e.collection
       WHERE e.collection = ? AND e.name = ? AND e.kind = 'output'`,
  remapOutput: `UPDATE entry SET hash = ?1, stamp = ?2, last_seen = ?3,
        width = NULL, height = NULL,
        state = CASE WHEN state = 'gone' THEN 'gone' ELSE 'ingested' END,
        output_revision = output_revision + 1,
        (vote, favorite, bookmark, notes, plugin_fields) = (
          SELECT f.vote, f.favorite, f.bookmark, f.notes, f.plugin_fields
          FROM output_feedback f JOIN collection c ON f.incarnation = c.incarnation
          WHERE c.id = entry.collection AND f.name = entry.name AND f.hash = ?1
        ) WHERE collection = ?4 AND name = ?5 AND kind = 'output'`,
  metaStateJoin: `SELECT c.meta FROM entry e JOIN content c ON c.hash = e.hash
       WHERE e.collection = ? AND e.name = ? AND e.kind = 'output'`,
  metaPut: `INSERT INTO content (hash, meta, has_workflow, ext, updated_at, graph)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(hash) DO UPDATE SET meta = excluded.meta, has_workflow = excluded.has_workflow,
         ext = excluded.ext, updated_at = excluded.updated_at, graph = excluded.graph`,
  metaForHost: `SELECT e.name, c.meta FROM entry e JOIN content c ON c.hash = e.hash
       WHERE e.collection = ? AND e.kind = 'output' AND c.meta IS NOT NULL`,
  metaFresh: `SELECT e.name FROM entry e JOIN content c ON c.hash = e.hash
       WHERE e.collection = ? AND e.kind = 'output' AND c.ext >= ?`,
  judgmentRead: "SELECT vote, favorite, bookmark, notes, plugin_fields FROM entry WHERE collection = ? AND name = ? AND kind = 'output'",
  judgmentUpdate: `UPDATE entry SET vote = ?, favorite = ?, bookmark = ?, notes = ?, plugin_fields = ?, last_seen = ?
       WHERE collection = ? AND name = ? AND kind = 'output'`,
  judgmentApply: `INSERT INTO entry (collection, name, kind, vote, favorite, bookmark, notes, plugin_fields, state, first_seen, last_seen)
       VALUES (?, ?, 'output', ?, ?, ?, ?, ?, 'seen', ?, ?)
       ON CONFLICT(collection, name, kind) DO UPDATE SET
         vote = COALESCE(excluded.vote, entry.vote),
         favorite = COALESCE(excluded.favorite, entry.favorite),
         bookmark = COALESCE(excluded.bookmark, entry.bookmark),
         notes = COALESCE(excluded.notes, entry.notes),
         plugin_fields = COALESCE(excluded.plugin_fields, entry.plugin_fields)`,
  entryInsertGone: "INSERT OR IGNORE INTO entry (collection, name, kind, state, first_seen, last_seen) VALUES (?, ?, 'output', 'gone', ?, ?)",
  entryInsertGoneHash: "INSERT OR IGNORE INTO entry (collection, name, kind, hash, state, first_seen, last_seen) VALUES (?, ?, 'output', ?, 'gone', ?, ?)",
  feedbackExport: `SELECT name, hash, vote, favorite, bookmark, notes, plugin_fields FROM entry
       WHERE collection = ? AND kind = 'output' AND (vote IS NOT NULL OR favorite IS NOT NULL OR bookmark IS NOT NULL OR notes IS NOT NULL OR plugin_fields IS NOT NULL)
       ORDER BY name`,
  instancesOf: "SELECT collection, name FROM entry WHERE hash = ? AND kind = 'output' ORDER BY collection, name",
  goneNames: "SELECT name FROM entry WHERE collection = ? AND kind = 'output' AND state = 'gone'",
  entryDims: `SELECT CASE WHEN e.hash IS NULL THEN e.width ELSE c.width END AS width,
        CASE WHEN e.hash IS NULL THEN e.height ELSE c.height END AS height
       FROM entry e LEFT JOIN content c ON c.hash = e.hash
       WHERE e.collection = ? AND e.name = ? AND e.kind = ?`,
  entryDimsPut: `INSERT INTO entry (collection, name, kind, width, height, state, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, 'seen', ?, ?)
       ON CONFLICT(collection, name, kind) DO UPDATE SET
         width = COALESCE(excluded.width, entry.width),
         height = COALESCE(excluded.height, entry.height),
         last_seen = excluded.last_seen WHERE entry.hash IS NULL`,
  dimsKnown: `SELECT e.name FROM entry e LEFT JOIN content c ON c.hash = e.hash
       WHERE e.collection = ? AND e.kind = 'output'
         AND (CASE WHEN e.hash IS NULL THEN e.width ELSE c.width END) IS NOT NULL
         AND (CASE WHEN e.hash IS NULL THEN e.height ELSE c.height END) IS NOT NULL`,
  dimsForHost: `SELECT e.name, CASE WHEN e.hash IS NULL THEN e.width ELSE c.width END AS width,
        CASE WHEN e.hash IS NULL THEN e.height ELSE c.height END AS height
       FROM entry e LEFT JOIN content c ON c.hash = e.hash
       WHERE e.collection = ? AND e.kind = 'output'
         AND (CASE WHEN e.hash IS NULL THEN e.width ELSE c.width END) IS NOT NULL
         AND (CASE WHEN e.hash IS NULL THEN e.height ELSE c.height END) IS NOT NULL`,
};

const kindFor = (address) => address?.startsWith("folder:") ? "folder" : "comfy";

export class Store {
  #db;
  #q; // prepared statement registry (see STATEMENTS)
  #ready = false;
  #collectionListeners = new Set();
  #collectionRevisions = new Map();
  // Lifecycles ask on every currency check: answer from memory, never SQL
  // (cheap, and safe for late callbacks after close).
  #incarnations = new Map();
  // Session-local change index over the durable cursor. Older/restarted
  // cursors receive a full snapshot; no delivery history enters the schema.
  #metaFloor = 0;
  #metaChanges = new Map();
  #maxMetaResponseBytes;

  static async open(stateDir, { settings, feedbackPath, maxMetaResponseBytes = MAX_META_RESPONSE_BYTES } = {}) {
    const s = new Store();
    s.#maxMetaResponseBytes = maxMetaResponseBytes;
    const dbPath = join(stateDir, "metadata.db");
    s.#db = new Database(dbPath, { int64: true });
    try {
      s.#db.exec("PRAGMA journal_mode = WAL");
      // the schema declares ON DELETE CASCADE and entry→content references —
      // without this pragma they are decoration
      s.#db.exec("PRAGMA foreign_keys = ON");
      s.#runMigrations();
      s.#q = Object.fromEntries(
        Object.entries(STATEMENTS).map(([k, sql]) => [k, prepare(s.#db, sql, { rawJson: k === "variationList" || k.startsWith("variationLog") || k.startsWith("variationLegacy") })]),
      );
      await s.#foldV7(settings);
      // After every boot-time row writer (migrations and the legacy fold).
      s.#db.transaction(() => assignMissingIncarnations(s.#db))();
      for (const row of s.#q.collectionsAll.all()) s.#incarnations.set(row.id, { incarnation: row.incarnation, address: row.address });
      s.arrivals = new SourceArrivals(s); // in-memory only; schema/settings unchanged
      const stats = await s.#importFeedbackV1(feedbackPath, settings);
      if (stats) {
        console.log(
          `feedback v1 import: ${stats.applied} applied` +
            ` (${stats.fannedOut} fanned out by hash, ${stats.orphansByRef} recovered via ref),` +
            ` ${stats.dropped} dropped`,
        );
      }
      s.#metaFloor = s.metaVersion;
      s.#db.transaction(() => {
        const now = Date.now();
        const effects = s.#q.variationRecoveryEffects.run(now);
        const captures = s.#q.variationRecoveryCaptures.run(now);
        const runs = s.#q.variationRecoveryRuns.run(now);
        const logCaptures = s.#q.variationRecoveryLogCaptures.run(now);
        const logRuns = s.#q.variationRecoveryLogRuns.run(now);
        // Request executions died with the server. Editor drafts did not; their
        // pins and durable uncertain effects independently retain resources.
        const executions = s.#q.variationRecoveryExecutionRuns.all();
        s.#q.variationRecoveryExecutionPins.run();
        for (const { run_id } of executions) s.#variationRetire(run_id);
        if (effects || captures || runs || logCaptures || logRuns) s.#q.variationBump.run();
      })();
      s.#convertLegacyVariations();
      s.#ready = true;
      return s;
    } catch (error) {
      // Ownership transfers only on return. The caller cannot close an
      // unreturned Store; the binding also retires partially prepared statements.
      try { s.close(); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Store initialization and resource cleanup failed", { cause: error });
      }
      throw error;
    }
  }

  // History owns only its feature tables and revision, never inventory cursors.
  variationRevision() { return Number(this.#kvGet("variations.history.revision") ?? 0); }
  variationGet(id) { return this.#q.variationGet.get(id); }
  variationList(limit, before = { at: Number.MAX_SAFE_INTEGER, id: "\uffff" }) {
    return this.#q.variationList.all(before.at, before.at, before.id, limit);
  }
  variationLogGet(id) { return this.#q.variationLogGet.get(id); }
  variationLegacyRead(id) { return this.#q.variationLegacyRead.get(id); }
  variationLegacySnapshot(id) { return this.#q.variationLegacySnapshot.value(id, id); }
  variationLegacyRecovery(id) { return this.#q.variationLegacyRecovery.get(id); }
  variationArchiveCounts(id) { return this.#q.variationArchiveCounts.get(id); }
  variationEffectCounts(id, total, targetIndex = null) {
    const { attempted, ...counts } = targetIndex === null ? this.#q.variationEffectCounts.get(id) : this.#q.variationTargetEffectCounts.get(id, targetIndex);
    return { ...counts, unsent: Number.isSafeInteger(total) ? Math.max(0, total - attempted) : null };
  }
  variationInputScalingSkips(id) {
    return Object.fromEntries(this.#q.variationInputScalingSkips.all(id).map(({ reason, count }) => [reason, count]));
  }
  #convertLegacyVariations() {
    let after = 0, converted = 0, unconvertible = 0;
    for (;;) {
      const row = this.#q.variationLegacyNext.get(after);
      if (!row) break;
      after = row.blob_row;
      try { this.#db.transaction(() => this.#convertLegacyVariation(row))(); converted++; }
      catch (error) {
        if (!(error instanceof LegacyConversionError)) throw error;
        unconvertible++;
        console.warn(`Variations history conversion skipped ${JSON.stringify(row.id)}: ${error.message}; retained legacy read path`);
      }
    }
    if (converted || unconvertible) console.info(`Variations history conversion: ${converted} converted, ${unconvertible} unconvertible`);
  }

  #convertLegacyVariation(row) {
    const id = row.id, capture = legacyJson(row.recipe_json, "capture recipe"), targets = legacyJson(row.targets_json, "target references");
    requireLegacy(legacyObject(capture) && row.format === 1 && capture.format === 1 && legacyObject(capture.recipe) &&
      Array.isArray(capture.resources) && Array.isArray(targets) && targets.length > 0 &&
      (capture.cohortMode === "bulk" || capture.cohortMode === "single" && targets.length === 1) &&
      (capture.destination === undefined || validLegacyOrigin(capture.destination) && capture.destination.kind === "comfy"), "invalid capture envelope");
    const complete = row.capture_state === "complete";
    requireLegacy(complete ? row.has_snapshot && historyHash(row.snapshot_hash) :
      ["failed", "interrupted"].includes(row.capture_state) && !row.has_snapshot && row.snapshot_hash === null, "capture state/snapshot mismatch");
    const header = { run_id: id, layout: RUN_LOG_LAYOUT, format: row.format,
      destination_json: capture.destination === undefined ? null : stringifyExactJson(capture.destination),
      cohort_mode: capture.cohortMode, recipe_hash: runLogRecipeHash(row.recipe_json), target_count: targets.length };
    const reserved = new Map(this.#q.variationLegacyAssets.all(id).map(asset => {
      const descriptor = legacyJson(asset.descriptor_json, "reserved descriptor");
      requireLegacy(legacyObject(descriptor) && descriptor.id === asset.resource_id && typeof descriptor.name === "string" && descriptor.name &&
        (asset.hash === null || historyHash(asset.hash) && asset.complete === 1), "invalid reserved asset membership");
      return [asset.resource_id, { hash: asset.hash, descriptor }];
    }));
    const selected = new Set();
    for (const descriptor of capture.resources) {
      requireLegacy(legacyObject(descriptor) && /^image-\d+$/.test(descriptor.id) && !selected.has(descriptor.id) &&
        sameJsonValue(reserved.get(descriptor.id)?.descriptor, descriptor), "capture recipe resource mismatch");
      selected.add(descriptor.id);
    }
    const admission = legacyAdmission(this.#q.variationLegacyAdmission.get(id), row.snapshot_hash, targets.length);
    requireLegacy(complete || !admission, "unsealed capture has admission");
    this.#q.variationLegacyBegin.run(id, header.layout, row.format, row.created_at, row.updated_at,
      header.destination_json, header.cohort_mode, header.recipe_hash, header.target_count);
    const insert = target => this.#variationLogInsertTarget({ ...target, target_digest: runLogTargetDigest(target) });
    if (complete) {
      const resources = new Map();
      let nextTarget = 0, nextResource = 0;
      const blob = this.#db.openBlob({ table: "variation_run", column: "snapshot_json", row: row.blob_row, readonly: true });
      try {
        decodeLegacySnapshot(blob.byteLength, (offset, bytes) => blob.readSync(offset, bytes), {
          hash: row.snapshot_hash, cohortMode: capture.cohortMode, recipe: capture.recipe,
          resource: (sealed, order) => {
            requireLegacy(legacyObject(sealed) && typeof sealed.id === "string" && typeof sealed.kind === "string" &&
              typeof sealed.name === "string" && sealed.name && !resources.has(sealed.id), "invalid sealed resource descriptor");
            const { hash, ...descriptor } = sealed, member = reserved.get(descriptor.id);
            requireLegacy(member && historyHash(hash) && member.hash === hash, "sealed resource hash/membership mismatch");
            legacyCheckProvenance(member.descriptor, descriptor);
            resources.set(descriptor.id, { hash, descriptor, order });
            if (!sameJsonValue(member.descriptor, descriptor)) this.#q.variationLegacyProvenance.run(stringifyExactJson(descriptor), id, descriptor.id);
          },
          target: (snapshot, index) => {
            requireLegacy(index < targets.length, "sealed target count mismatch");
            insert(legacySealedTarget(legacyTargetRef(id, index, targets[index]), targets[index], snapshot,
              admission?.[index], resources, nextResource));
            nextTarget++;
            nextResource += 1 + snapshot.parameters.size;
          },
        });
      } finally { blob.close(); }
      requireLegacy(nextTarget === targets.length && resources.size === reserved.size, "sealed target or resource count mismatch");
      for (const resourceId of selected) {
        requireLegacy(resources.get(resourceId)?.order === nextResource, "sealed recipe resource order mismatch");
        nextResource++;
      }
      requireLegacy(nextResource === resources.size, "unclaimed sealed resources");
      const admitted = this.#q.variationLogAdmission.get(id);
      const total = admission ? admitted.total : null;
      this.#q.variationLegacySeal.run(this.#variationManifest({ ...header, admitted_total: total }), total, id);
    } else {
      for (const [index, target] of targets.entries()) {
        const ref = legacyTargetRef(id, index, target), member = reserved.get(`target-${index}`);
        if (member) {
          legacyTargetResource(member.descriptor.id, index, ref, member.descriptor);
          ref.resource_id = member.descriptor.id;
          ref.content_hash = member.hash;
        }
        insert(ref);
      }
    }
    let last = "";
    for (;;) {
      const effects = this.#q.variationLegacyEffectKeys.all(id, last);
      if (!effects.length) break;
      for (const effect of effects) {
        requireLegacy(complete && effect.target_index === null, "unexpected legacy effect association");
        const address = legacyEffectAddress(effect, targets.length);
        if (!address) continue;
        const { index, sub } = address, admitted = admission?.[index];
        requireLegacy(effect.kind !== "upload" || reserved.get(sub)?.hash, "legacy upload resource missing");
        if (admitted && effect.kind !== "leftover") requireLegacy(!admitted.problem && admitted.count > 0 &&
          (effect.kind !== "permutation" || Number(sub) < admitted.count), "legacy effect has no matching target admission");
        this.#q.variationLegacyEffectTarget.run(index, id, effect.effect_id);
      }
      last = effects.at(-1).effect_id;
    }
  }

  variationLogRecipe(id) {
    const row = this.#q.variationLogRecipe.get(id);
    if (!row || row.recipe_json === null) throw historyFailure("entry unavailable", 410);
    if (runLogRecipeHash(row.recipe_json) !== row.recipe_hash) throw historyFailure("recipe integrity check failed");
    return row.recipe_json;
  }
  variationLogBegin({ id, format, destinationJson = null, cohortMode, recipeJson, summaryJson, targets, resources, now = Date.now() }) {
    if (!targets.length || !["single", "bulk"].includes(cohortMode) || cohortMode === "single" && targets.length !== 1) {
      throw historyFailure("capture target count or mode invalid");
    }
    const header = { run_id: id, layout: RUN_LOG_LAYOUT, format, destination_json: destinationJson,
      cohort_mode: cohortMode, recipe_hash: runLogRecipeHash(recipeJson), target_count: targets.length };
    const rows = targets.map((target, index) => {
      const row = { run_id: id, target_index: index, target_id: target.targetId, source: target.source, filename: target.name,
        origin_json: target.originJson, context_json: target.contextJson ?? null, content_hash: null, resource_id: null,
        bindings_json: null, admitted_count: null, evidence_json: null, graph_hash: null, contract_json: target.contractJson ?? null };
      return { ...row, target_digest: runLogTargetDigest(row) };
    });
    const captureHash = runLogCaptureDigest(header, rows, resources);
    return this.#db.transaction(() => {
      const previous = this.variationLogGet(id);
      if (previous) {
        if (previous.deleted_at !== null) throw historyFailure("entry unavailable", 410);
        if (previous.legacy || previous.capture_hash !== captureHash) throw historyFailure("capture conflict");
        return previous;
      }
      if (this.#q.variationParentState.get(id)) throw historyFailure("capture conflict");
      this.#q.variationParentBegin.run(id, now, format, now, now);
      this.#q.variationLogBegin.run(id, header.layout, format, now, now, destinationJson,
        cohortMode, header.recipe_hash, captureHash, recipeJson, targets.length, summaryJson);
      for (const row of rows) this.#variationLogInsertTarget(row);
      for (const r of resources) this.#q.variationReserve.run(id, r.id, r.descriptorJson);
      this.#q.variationBump.run();
      return this.variationLogGet(id);
    })();
  }
  #variationLogInsertTarget(row) {
    this.#q.variationLogTargetAdd.run(row.run_id, row.target_index, row.target_id, row.source, row.filename, row.origin_json,
      row.content_hash, row.resource_id, row.context_json, row.bindings_json, row.admitted_count,
      row.evidence_json, row.graph_hash, row.contract_json, row.target_digest);
  }
  #variationLogLive(id) {
    const row = this.#q.variationLogHeader.get(id);
    if (!row || row.legacy || row.deleted_at !== null) throw historyFailure("entry unavailable", 410);
    return row;
  }
  variationLogStageTarget(id, index, { contentHash = null, resourceId = null, contextJson, bindingsJson = null,
    admittedCount, evidenceJson = null, graphHash = null, contractJson = null }) {
    return this.#db.transaction(() => {
      const header = this.#variationLogLive(id);
      if (header.capture_state !== "preparing") throw historyFailure("manifest is sealed or capture closed");
      const initial = this.#q.variationLogTarget.get(id, index);
      if (!initial) throw historyFailure("target unavailable", 410);
      if (!runLogTargetMatches(initial)) throw historyFailure("target integrity check failed");
      if (!Number.isSafeInteger(admittedCount) || admittedCount < 0 ||
          admittedCount > 0 && (!contentHash || !graphHash) || graphHash !== null && !historyHash(graphHash) ||
          (contentHash !== null || resourceId !== null) &&
            (!historyHash(contentHash) || !resourceId || this.variationResource(id, resourceId)?.hash !== contentHash)) {
        throw historyFailure("target admission or archival resource invalid");
      }
      const context = contextJson === undefined ? initial.context_json : contextJson;
      const targetDigest = runLogTargetDigest({ ...initial, context_json: context, content_hash: contentHash,
        resource_id: resourceId, bindings_json: bindingsJson, admitted_count: admittedCount, evidence_json: evidenceJson,
        graph_hash: graphHash, contract_json: contractJson });
      this.#q.variationLogTargetStage.run(contentHash, resourceId, context, bindingsJson, admittedCount, evidenceJson,
        graphHash, contractJson, targetDigest, id, index);
    })();
  }
  #variationManifest(header, selected) {
    try { return runLogManifestDigest(header, this.#q.variationLogTargetDigests.all(header.run_id), selected); }
    catch (cause) { throw Object.assign(historyFailure("manifest integrity check failed"), { cause }); }
  }
  variationLogSeal(id, summaryJson, sealedRecipeJson) {
    return this.#db.transaction(() => {
      const header = this.#variationLogLive(id);
      if (header.manifest_digest) {
        if (this.#variationManifest(header) !== header.manifest_digest) throw historyFailure("manifest integrity check failed");
        return this.variationLogGet(id);
      }
      const admission = this.#q.variationLogAdmission.get(id);
      if (header.capture_state !== "preparing" || admission.n !== header.target_count) throw historyFailure("archive admission incomplete");
      const recipeJson = sealedRecipeJson ?? this.variationLogRecipe(id), recipeHash = runLogRecipeHash(recipeJson);
      const manifest = this.#variationManifest({ ...header, admitted_total: admission.total, recipe_hash: recipeHash });
      this.#q.variationLogSeal.run(manifest, admission.total, admission.total, summaryJson, recipeJson, recipeHash, String(admission.total), Date.now(), id);
      this.#q.variationBump.run();
      return this.variationLogGet(id);
    })();
  }
  variationLogTargetRefs(id) { return this.#q.variationLogTargetRefs.all(id); }
  variationLogCaptureTarget(id, index) {
    const header = this.#variationLogLive(id);
    const row = this.#q.variationLogTarget.get(id, index);
    if (header.capture_state !== "preparing" || !row || !runLogTargetMatches(row)) throw historyFailure("capture target unavailable or invalid");
    return row;
  }
  variationArchiveMissing(id) { return this.#q.variationArchiveMissing.all(id); }
  variationLogDispositions(id) { return this.#q.variationLogDispositions.get(id); }
  variationLogAdmittedIndices(id) { return this.#q.variationLogAdmittedIndices.all(id).map(row => row.target_index); }
  variationLogExpireTargets(id, manifestDigest, indices, problemFor) {
    this.#db.transaction(() => {
      const row = this.#variationLogLive(id);
      if (row.capture_state !== "complete" || row.manifest_digest !== manifestDigest) throw historyFailure("manifest mismatch or unavailable");
      const now = Date.now();
      for (const index of indices) {
        const target = this.#q.variationLogTarget.get(id, index);
        if (!(target?.admitted_count > 0) || !runLogTargetMatches(target)) throw historyFailure("target not admitted or invalid");
        const request = { id, targetIndex: index, manifestDigest, expectedTotal: target.admitted_count };
        const requestJson = JSON.stringify(request);
        const result = { ...request, state: "rejected", effectCounts: { sent: 0, confirmed: 0, partial: 0, unknown: 0, unsent: target.admitted_count },
          problem: problemFor(target) };
        this.#q.variationLogTargetExpire.run(id, index, logEffectKey(index, "target"), requestJson, runLogRecipeHash(requestJson), JSON.stringify(result), now, now);
      }
      this.#q.variationBump.run();
    })();
  }
  variationLogUploadReuse(id, reuseKey) { return this.#q.variationLogUploadReuse.get(id, reuseKey); }
  variationLogEffectSlice(id, index, effectId, field, offset, size) {
    return this.#q.variationLogEffectSlice.get(field, offset + 1, size, id, index, logEffectKey(index, effectId))?.bytes;
  }
  variationLogProblems(id) { return this.#q.variationLogProblems.all(id); }
  variationLogTarget(id, index, manifestDigest) {
    const header = this.#q.variationLogHeader.get(id);
    if (!header || header.layout !== RUN_LOG_LAYOUT || header.capture_state !== "complete" ||
        !historyHash(manifestDigest) || manifestDigest !== header.manifest_digest) throw historyFailure("manifest mismatch or unavailable");
    if (!Number.isSafeInteger(index) || index < 0 || index >= header.target_count) throw historyFailure("target unavailable", 410);
    const target = this.#q.variationLogTarget.get(id, index);
    if (!target || !runLogTargetMatches(target) || this.#variationManifest(header, target) !== manifestDigest) {
      throw historyFailure("target integrity check failed");
    }
    return target;
  }
  #variationLive(id) {
    const log = this.#q.variationLogHeader.get(id);
    const row = log && !log.legacy ? log : this.#q.variationParentState.get(id);
    if (!row || row.deleted_at !== null || row.has_recipe === 0) throw historyFailure("entry unavailable", 410);
    return row;
  }
  variationBegin({ id, format, recipeJson, targetsJson, summaryJson, resources, now = Date.now() }) {
    return this.#db.transaction(() => {
      const previous = this.variationGet(id);
      if (previous) {
        if (previous.deleted_at !== null) throw Object.assign(new Error("History entry unavailable"), { status: 410 });
        if (previous.format !== format || previous.recipe_json !== recipeJson || previous.targets_json !== targetsJson ||
          resources.some(r => this.variationResource(id, r.id)?.descriptor_json !== r.descriptorJson)) {
          throw Object.assign(new Error("History capture conflict"), { status: 409 });
        }
        return previous;
      }
      this.#q.variationBegin.run(id, now, format, recipeJson, targetsJson, summaryJson, now);
      for (const r of resources) this.#q.variationReserve.run(id, r.id, r.descriptorJson);
      this.#q.variationBump.run();
      return this.variationGet(id);
    })();
  }
  variationResources(id) { return this.#q.variationResources.all(id); }
  variationResource(id, resourceId) { return this.#q.variationResource.get(id, resourceId); }
  variationReserve(id, resourceId, descriptorJson) {
    this.#db.transaction(() => {
      const run = this.#variationLive(id), previous = this.variationResource(id, resourceId);
      if (previous) {
        if (previous.descriptor_json !== descriptorJson) throw Object.assign(new Error("History resource conflict"), { status: 409 });
        return;
      }
      if (run.capture_state !== "preparing") throw Object.assign(new Error("History snapshot is sealed"), { status: 409 });
      this.#q.variationReserve.run(id, resourceId, descriptorJson);
    })();
  }
  variationAttach(id, resourceId, { hash, bytes, mime }, sealedDescriptorJson = null) {
    this.#db.transaction(() => {
      const run = this.#variationLive(id), ref = this.variationResource(id, resourceId);
      if (!ref) throw Object.assign(new Error("History resource unavailable"), { status: 410 });
      if (ref.hash) {
        if (ref.hash !== hash || sealedDescriptorJson !== null && ref.sealed_descriptor_json !== sealedDescriptorJson) throw Object.assign(new Error("History bytes conflict"), { status: 409 });
        return;
      }
      if (run.capture_state !== "preparing") throw Object.assign(new Error("History snapshot is sealed"), { status: 409 });
      this.#q.variationAsset.run(hash, bytes, mime);
      this.#q.variationAttach.run(hash, id, resourceId);
      if (sealedDescriptorJson !== null) this.#q.variationLegacyProvenance.run(sealedDescriptorJson, id, resourceId);
    })();
  }
  variationSeal(id, snapshotJson, snapshotHash, summaryJson) {
    this.#db.transaction(() => {
      this.#variationLive(id);
      const previous = this.variationGet(id);
      if (!previous.recipe_json || previous.deleted_at !== null) throw historyFailure("entry unavailable", 410);
      if (previous.snapshot_hash) {
        if (previous.snapshot_hash !== snapshotHash || previous.snapshot_json !== snapshotJson) throw Object.assign(new Error("History snapshot conflict"), { status: 409 });
        return;
      }
      if (previous.capture_state !== "preparing" || this.variationResources(id).some(r => !r.hash)) throw Object.assign(new Error("History archive incomplete"), { status: 409 });
      this.#q.variationSeal.run(snapshotJson, snapshotHash, summaryJson, Date.now(), id);
      this.#q.variationBump.run();
    })();
  }
  variationOutcome(id, outcome, summaryJson, { submitted = 0, total = null, planned = null } = {}) {
    this.#db.transaction(() => {
      // A late result may enrich an existing tombstone but cannot recreate it.
      const fields = [outcome, summaryJson, submitted, total, planned === null ? null : String(planned), Date.now(), id];
      if (this.#q.variationLogOutcome.run(...fields) || this.#q.variationOutcome.run(...fields)) this.#q.variationBump.run();
    })();
  }
  variationLeaseAcquire(id, kind, leaseId) {
    return this.#db.transaction(() => {
      this.#variationLive(id);
      const existing = this.#q.variationLease.get(id, leaseId);
      if (existing) {
        if (existing.kind !== kind || existing.target_index !== null) throw historyFailure("lease conflict");
        return existing;
      }
      this.#q.variationLeaseAdd.run(leaseId, id, kind, Date.now());
      return this.#q.variationLease.get(id, leaseId);
    })();
  }
  variationLease(id, leaseId) { return this.#q.variationLease.get(id, leaseId); }
  variationLeaseRelease(id, leaseId) { this.#q.variationLeaseRelease.run(id, leaseId); }
  variationTombstone(id) {
    this.#db.transaction(() => {
      const now = Date.now();
      if (this.#q.variationLogTombstone.run(now, now, id) || this.#q.variationTombstone.run(now, now, id)) this.#q.variationBump.run();
    })();
  }
  variationRetire(id) {
    return this.#db.transaction(() => this.#variationRetire(id))();
  }
  #variationRetire(id) {
    const run = this.#q.variationLogHeader.get(id) ?? this.#q.variationParentState.get(id);
    if (!run || run.deleted_at === null || this.#q.variationPins.get(id).n || this.#q.variationBusy.get(id).n) return [];
    const hashes = [...new Set(this.variationResources(id).map(r => r.hash).filter(Boolean))];
    this.#q.variationRefsDrop.run(id);
    this.#q.variationLogTargetsDrop.run(id);
    this.#q.variationLogCompact.run(id);
    this.#q.variationCompact.run(id);
    this.#q.variationEffectsCompact.run(id);
    return hashes;
  }
  variationAssetRefs(hash) { return this.#q.variationAssetRefs.get(hash).n; }
  variationForgetAsset(hash) { return this.#q.variationAssetForget.run(hash, hash); }
  variationUnreferencedAssets() { return this.#q.variationUnreferencedAssets.all(); }
  variationPrepareEffect(id, effectId, kind, requestJson, requestHash) {
    return this.#db.transaction(() => {
      const run = this.#q.variationParentState.get(id);
      if (!run || run.deleted_at !== null && !this.#q.variationExecutionPins.get(id).n) throw Object.assign(new Error("History entry unavailable"), { status: 410 });
      const previous = this.#q.variationEffectGet.get(id, effectId);
      if (previous) {
        if (previous.kind !== kind || previous.request_hash !== requestHash || previous.request_json !== requestJson) throw Object.assign(new Error("History effect conflict"), { status: 409 });
        return previous;
      }
      this.#q.variationEffectPrepare.run(id, effectId, kind, requestJson, requestHash, Date.now(), Date.now());
      return this.#q.variationEffectGet.get(id, effectId);
    })();
  }
  variationClaimEffect(id, effectId) {
    return this.#db.transaction(() => {
      const run = this.#q.variationParentState.get(id);
      if (!run?.has_recipe || run.deleted_at !== null && !this.#q.variationPins.get(id).n) return false;
      return this.#q.variationEffectClaim.run(Date.now(), id, effectId) === 1;
    })();
  }
  variationClaimExecution(id, effectId) {
    return this.#db.transaction(() => {
      const row = this.#q.variationParentState.get(id);
      if (!row || row.deleted_at !== null || !row.has_recipe) throw historyFailure("entry unavailable", 410);
      if (this.#q.variationEffectClaim.run(Date.now(), id, effectId) !== 1) return null;
      // A fresh owner ID, not the replayable acknowledgement ID. Claim and pin
      // commit together, so failed duplicates never acquire or release a pin.
      const leaseId = crypto.randomUUID();
      this.#q.variationLeaseAdd.run(leaseId, id, "execution", Date.now());
      return leaseId;
    })();
  }
  variationEffectResult(id, effectId, state, resultJson) {
    if (!["confirmed", "rejected", "partial", "uncertain"].includes(state)) throw new Error("Invalid effect result state");
    this.#db.transaction(() => {
      if (this.#q.variationEffectResult.run(state, resultJson, Date.now(), id, effectId)) this.#q.variationBump.run();
    })();
  }
  variationEffectSent(id, effectId) {
    this.#q.variationEffectSent.run(Date.now(), id, effectId);
  }
  variationEffects(id) { return this.#q.variationEffects.all(id); }

  // The streamed dispatch claim validates the seal once more before admitting
  // effects. Its target-owned pin is the capability for the synchronous journal
  // operations in that dispatch, not a lease obtained by the client.
  #variationLogAdmitted(id, index, manifestDigest) {
    this.#variationLogLive(id);
    const target = this.variationLogTarget(id, index, manifestDigest);
    if (!(target.admitted_count > 0)) throw historyFailure("target not admitted");
  }
  #variationLogPinned(id, index, leaseId) {
    if (typeof leaseId !== "string" || this.variationLease(id, leaseId)?.target_index !== index) {
      throw historyFailure("target execution unavailable", 410);
    }
  }
  variationLogEffect(id, index, effectId) {
    const row = this.#q.variationLogEffect.get(id, index, logEffectKey(index, effectId));
    return row ? { ...row, effect_id: effectId } : undefined;
  }
  variationLogPrepareEffect(id, index, effectId, kind, requestJson, requestHash, authority) {
    return this.#db.transaction(() => {
      if (kind === "target") this.#variationLogAdmitted(id, index, authority);
      else this.#variationLogPinned(id, index, authority);
      const previous = this.variationLogEffect(id, index, effectId);
      if (previous) {
        if (previous.kind !== kind || previous.request_hash !== requestHash || previous.request_json !== requestJson) throw historyFailure("effect conflict");
        return previous;
      }
      const now = Date.now();
      this.#q.variationLogEffectPrepare.run(id, index, logEffectKey(index, effectId), kind, requestJson, requestHash, now, now);
      return this.variationLogEffect(id, index, effectId);
    })();
  }
  variationLogClaimExecution(id, index, effectId, manifestDigest) {
    return this.#db.transaction(() => {
      this.#variationLogAdmitted(id, index, manifestDigest);
      const effect = this.variationLogEffect(id, index, effectId);
      if (effect?.kind !== "target" || this.#q.variationEffectClaim.run(Date.now(), id, logEffectKey(index, effectId)) !== 1) return null;
      const leaseId = crypto.randomUUID();
      this.#q.variationLogExecutionPin.run(leaseId, id, index, Date.now());
      return leaseId;
    })();
  }
  variationLogSkipJob(id, index, effectId, requestJson, requestHash, resultJson, leaseId) {
    this.#db.transaction(() => {
      this.#variationLogPinned(id, index, leaseId);
      const now = Date.now();
      this.#q.variationLogEffectSkip.run(id, index, logEffectKey(index, effectId), requestJson, requestHash, resultJson, now, now);
      this.#q.variationBump.run();
    })();
  }
  variationLogClaimEffect(id, index, effectId, leaseId) {
    return this.#db.transaction(() => {
      this.#variationLogPinned(id, index, leaseId);
      const effect = this.variationLogEffect(id, index, effectId);
      return Boolean(effect && effect.kind !== "target" && this.#q.variationEffectClaim.run(Date.now(), id, logEffectKey(index, effectId)) === 1);
    })();
  }
  variationLogEffectResult(id, index, effectId, state, resultJson) {
    this.variationEffectResult(id, logEffectKey(index, effectId), state, resultJson);
  }
  variationLogEffectSent(id, index, effectId) { this.variationEffectSent(id, logEffectKey(index, effectId)); }

  // --- feedback.json v1 → entry columns (one-time) -------------------------
  // The old hash-keyed judgment document is read ONCE: each entry fans out
  // to every entry row with that hash (judgments are per entry now); legacy
  // host:filename keys name an address directly — a missing entry row is
  // created with state='gone' so nothing is lost. A hash key matching no
  // entry falls back to the judgment's own ref ("<host>:<filename>"): the
  // entry is created state='gone' with the hash set; a key with no rows and
  // no usable ref is counted as dropped and logged — nothing is silently
  // lost. The source file is copied to <path>.v1-backup-<ts> and the done
  // flag (not the file's absence) prevents re-import.
  async #importFeedbackV1(feedbackPath, settings) {
    // nothing offered — a later boot WITH a path still gets its import
    if (!feedbackPath) return;
    if (this.#kvGet("fold.feedback.v2") === "done") return;
    let doc = null;
    try {
      doc = JSON.parse(await readFile(feedbackPath, "utf-8"));
    } catch (e) {
      if (e instanceof SyntaxError) {
        const quarantined = `${feedbackPath}.corrupt-${new Date().toISOString()}`;
        await rename(feedbackPath, quarantined);
        throw new CorruptStateError(feedbackPath, quarantined, e);
      }
      if (e.code !== "ENOENT") {
        // only a missing file means "nothing to import" — a real read error
        // (EACCES on a root-owned file, EISDIR, …) stops the boot instead of
        // presenting an empty judgment table as a completed import
        throw new Error(
          `${feedbackPath}: feedback import failed (${e.code ?? "error"}): ${e.message}`,
          { cause: e },
        );
      }
      // ENOENT: nothing to import
    }
    const stats = { applied: 0, fannedOut: 0, orphansByRef: 0, dropped: 0 };
    const now = Date.now();
    const txn = this.#db.transaction(() => {
      for (const [key, j] of Object.entries(doc?.data ?? {})) {
        if (!key.includes(":")) {
          // hash key: fan out to EVERY entry row with that hash
          const rows = this.#q.entriesByHash.all(key);
          if (rows.length > 0) {
            stats.applied++;
            for (const t of rows) {
              this.#applyJudgment(t.collection, t.name, j, now);
              stats.fannedOut++;
            }
            continue;
          }
          // no entry carries this hash — the ref names where it lived
          const ref = typeof j?.ref === "string" ? j.ref : "";
          const i = ref.indexOf(":");
          if (i > 0 && ref.slice(0, i) && ref.slice(i + 1)) {
            const [collection, name] = [ref.slice(0, i), ref.slice(i + 1)];
            this.#ensureCollection(collection);
            this.#q.contentPlaceholder.run(key, now); // entry.hash references content
            this.#q.entryInsertGoneHash.run(collection, name, key, now, now);
            this.#applyJudgment(collection, name, j, now);
            stats.applied++;
            stats.orphansByRef++;
            continue;
          }
          stats.dropped++;
          console.warn(`feedback import: dropped judgment "${key}" — no entry rows, no usable ref`);
        } else {
          const [collection, name] = splitHostKey(key);
          this.#ensureCollection(collection);
          this.#q.entryInsertGone.run(collection, name, now, now);
          this.#applyJudgment(collection, name, j, now);
          stats.applied++;
        }
      }
      this.#kvSet("fold.feedback.v2", "done");
      this.#kvSet("fold.feedback.v2.stats", JSON.stringify(stats));
    });
    txn();
    // copy, never rename: the source may be a bind-mounted single file or in
    // a root-owned dir; the done flag prevents re-import either way. Only
    // when a document was actually read — ENOENT leaves nothing to copy.
    if (doc) {
      await copyFile(feedbackPath, `${feedbackPath}.v1-backup-${new Date().toISOString()}`);
    }
    // the feedbackPath setting dies with the migration (sqlite is canonical)
    if (settings?.get("core", "feedbackPath", null)) {
      await settings.set("core", "feedbackPath", null);
    }
    return stats;
  }

  // one judgment document → one entry's columns (in the caller's transaction)
  #applyJudgment(collection, name, j, now) {
    if (!j || typeof j !== "object") return;
    const { vote, favorite, notes, plugins } = this.#pruneJudgment({
      vote: j.vote ?? null,
      favorite: j.favorite ? 1 : null,
      notes: j.notes ?? null,
      plugins: j.plugins ?? null,
    });
    this.#q.judgmentApply.run(
      collection, name,
      vote, favorite, null, // legacy imports never create or clear bookmarks
      notes == null ? null : JSON.stringify(notes),
      plugins == null ? null : JSON.stringify(plugins),
      now, now,
    );
  }

  #runMigrations() {
    const [cur] = prepare(this.#db, "PRAGMA user_version").value();
    for (let v = cur; v < SCHEMA_VERSION; v++) {
      MIGRATIONS[v](this.#db);
      this.#db.exec(`PRAGMA user_version = ${v + 1}`);
    }
  }

  // --- the v6→v7 data fold -------------------------------------------------
  // metadata/files/images/input_cache rows fold into content+entry; the
  // settings hosts map folds into collection; the hidden lists fold onto
  // entries. Old tables are dropped at the end. Idempotent via kv flag, so
  // a crash mid-fold re-runs safely (all steps are INSERT OR IGNORE/UPDATE).
  // The settings-side cleanup runs on every boot until it succeeds: it checks
  // the namespaces themselves, so a settings write that failed after the
  // transaction committed is retried on the next boot.
  async #foldV7(settings) {
    if (this.#kvGet("fold.v7") !== "done") {
      const now = Date.now();
      const txn = this.#db.transaction(() => {
        const d = this.#db;
        // collections from the settings hosts map
        const map = settings?.get("core.hosts", "map", {}) ?? {};
        for (const [name, address] of Object.entries(map)) {
          prepare(d, "INSERT OR IGNORE INTO collection (id, kind, address, created_at, incarnation) VALUES (?, ?, ?, ?, ?)")
            .run(name, kindFor(address), address, now, crypto.randomUUID());
        }
        // a host the old tables know but the map doesn't gets an offline
        // placeholder: the fold cannot know its address, so kind defaults to
        // comfy — the rehearsal report lists these by name
        const known = new Set(Object.keys(map));
        for (const table of ["files", "input_cache"]) {
          for (const r of prepare(d, `SELECT DISTINCT host FROM ${table}`).all()) {
            if (known.has(r.host)) continue;
            known.add(r.host);
            console.warn(
              `fold v7: host "${r.host}" appears in ${table} but not the hosts map —` +
                ` created as an offline collection (kind comfy, no address)`,
            );
            prepare(d, "INSERT OR IGNORE INTO collection (id, kind, address, created_at, incarnation) VALUES (?, 'comfy', NULL, ?, ?)")
              .run(r.host, now, crypto.randomUUID());
          }
        }
        // content: ingested rows win; address-keyed rows only fill gaps via
        // their files.hash. nopng rows become nothing (a fresh scrape decides).
        d.exec(`
          INSERT OR IGNORE INTO content (hash, meta, has_workflow, ext, updated_at)
            SELECT hash, meta, has_workflow, ext, updated_at FROM images WHERE nopng = 0;
          INSERT OR IGNORE INTO content (hash, meta, has_workflow, ext, updated_at)
            SELECT f.hash, m.meta, m.has_workflow, m.ext, m.updated_at
            FROM metadata m JOIN files f ON f.host = m.host AND f.filename = m.filename
            WHERE m.nopng = 0 AND f.hash IS NOT NULL;
          UPDATE content SET bytes = (SELECT MAX(size) FROM files WHERE files.hash = content.hash);
          -- every entry.hash must reference a content row (FK): placeholder
          -- rows (ext=0 → stale → re-walked) for hashes whose meta was dropped
          INSERT OR IGNORE INTO content (hash, updated_at)
            SELECT hash, ${now} FROM files WHERE hash IS NOT NULL;
          INSERT OR IGNORE INTO content (hash, updated_at)
            SELECT hash, ${now} FROM input_cache;
          INSERT OR IGNORE INTO entry (collection, name, kind, hash, stamp, state, first_seen, last_seen)
            SELECT host, filename, 'output', hash, CASE WHEN hash IS NULL THEN stamp ELSE NULL END,
                   CASE WHEN hash IS NULL THEN 'seen' ELSE 'ingested' END, ${now}, ${now} FROM files;
          INSERT OR IGNORE INTO entry (collection, name, kind, hash, stamp, state, first_seen, last_seen)
            SELECT host, filename, 'input', hash, NULL, 'ingested', ${now}, ${now} FROM input_cache;
          DROP TABLE metadata; DROP TABLE files; DROP TABLE images; DROP TABLE input_cache;
        `);
        // the hidden lists land on entries (created when the name is new);
        // a hidden host with no collection row gets one first, or the FK
        // would orphan the entry
        const hidden = settings?.get("core.delete", "hidden", {}) ?? {};
        for (const [host, names] of Object.entries(hidden)) {
          this.#ensureCollection(host);
          for (const name of names) {
            prepare(d, "INSERT OR IGNORE INTO entry (collection, name, kind, state, first_seen, last_seen) VALUES (?, ?, 'output', 'seen', ?, ?)")
              .run(host, name, now, now);
            prepare(d, "UPDATE entry SET hidden = 1 WHERE collection = ? AND name = ? AND kind = 'output'")
              .run(host, name);
          }
        }
        this.#kvSet("meta_version", String(Math.floor(now)));
        this.#kvSet("fold.v7", "done");
      });
      txn();
    }
    await this.#retireFoldedSettings(settings);
  }

  // The namespaces the fold consumed: core.hosts.map and core.delete.hidden
  // moved into the db; core.scraper is renamed core.prefetch. Edited in
  // memory, persisted once; checked by namespace (not flag) so a failed
  // write re-runs here on the next boot.
  async #retireFoldedSettings(settings) {
    if (!settings) return;
    const dirty =
      settings.get("core.hosts", "map", null) != null ||
      settings.get("core.delete", "hidden", null) != null ||
      Object.keys(settings.getNs("core.scraper")).length > 0;
    if (!dirty) return;
    try {
      await settings.update((data) => {
        if (data["core.hosts"]?.map !== undefined) delete data["core.hosts"].map;
        if (data["core.delete"]?.hidden !== undefined) delete data["core.delete"].hidden;
        if (data["core.scraper"] !== undefined) {
          data["core.prefetch"] = { ...(data["core.prefetch"] ?? {}), ...data["core.scraper"] };
          delete data["core.scraper"];
        }
        for (const ns of ["core.hosts", "core.delete"]) {
          if (data[ns] && Object.keys(data[ns]).length === 0) delete data[ns];
        }
      });
    } catch (e) {
      console.warn(`fold v7: settings cleanup failed (retried next boot): ${e?.message ?? e}`);
    }
  }

  // --- kv -------------------------------------------------------------------

  #kvGet(k) {
    return this.#q.kvGet.value(k)?.[0] ?? null;
  }

  #kvSet(k, v) {
    this.#q.kvSet.run(k, v);
  }

  get metaVersion() {
    return Number(this.#kvGet("meta_version") ?? 0);
  }

  // bumped in the same transaction style as the meta write it versions
  #bumpMeta(host, name, hash = null, { meta = true, dims = true, aliasMeta = meta, aliasDims = dims, kind = "output" } = {}) {
    this.#q.bumpMeta.run();
    const v = this.metaVersion;
    const entries = hash && (aliasMeta || aliasDims) ? this.#q.entriesByHash.all(hash) : [{ collection: host, name }];
    for (const entry of entries) {
      const target = kind === "output" && entry.collection === host && entry.name === name;
      const changedMeta = target ? meta : aliasMeta, changedDims = target ? dims : aliasDims;
      if (!changedMeta && !changedDims) continue;
      const key = `${entry.collection}\0${entry.name}`;
      const previous = this.#metaChanges.get(key);
      this.#metaChanges.set(key, { ...entry,
        meta: changedMeta ? v : previous?.meta ?? 0, dims: changedDims ? v : previous?.dims ?? 0 });
    }
    // Bounded history: a reader behind this floor safely resynchronizes.
    if (this.#metaChanges.size > 10000) { this.#metaFloor = v; this.#metaChanges.clear(); }
  }

  // The current state of demanded identities, independent of any cursor: a
  // want acknowledgement carries what the engine already knows, so a delta a
  // reader could not yet apply (its inventory lacked the entry) is never lost.
  metadataFor(host, names, { meta = true } = {}) {
    const items = {}, dims = {};
    for (const name of names) {
      const row = this.entryJoined(host, name);
      if (!row) continue;
      if (meta && row.meta !== null) {
        try { items[row.name] = JSON.parse(row.meta); } catch { /* corrupt row skipped */ }
      }
      if (row.width != null && row.height != null) dims[row.name] = { width: row.width, height: row.height };
    }
    return { items, dims };
  }

  metadataSince(host, since = null) {
    const v = this.metaVersion;
    if (since !== null && Number(since) === v) return { v, changed: false };
    const cursor = since === null || since === "" ? NaN : Number(since);
    const items = {};
    let remaining = this.#maxMetaResponseBytes;
    if (!Number.isSafeInteger(cursor) || cursor < this.#metaFloor || cursor > v) {
      for (const row of this.#q.metaForHost.iterate(host)) {
        remaining = collectMetadataItem(items, row, remaining);
        if (remaining < 0) break;
      }
      const dims = this.dimsForHost(host);
      return remaining < 0 ? { v, changed: true, reset: true, items: {}, dims } : { v, changed: true, items, dims };
    }
    const dims = {};
    for (const change of this.#metaChanges.values()) {
      if (change.collection !== host || Math.max(change.meta, change.dims) <= cursor) continue;
      const row = this.entryJoined(host, change.name);
      if (!row) continue;
      if (change.meta > cursor && row.meta !== null) {
        remaining = collectMetadataItem(items, row, remaining);
        if (remaining < 0) return { v, changed: true, reset: true, items: {}, dims: this.dimsForHost(host) };
      }
      if (change.dims > cursor && row.width != null && row.height != null) {
        dims[row.name] = { width: row.width, height: row.height };
      }
    }
    return { v, changed: true, items, dims };
  }

  // --- collections ------------------------------------------------------------

  collections() {
    return this.#q.collectionsAll.all();
  }

  collectionGet(id) {
    return this.#q.collectionGet.get(id) ?? null;
  }

  // An incarnation names one registration at one address; another live
  // address for the same id is not that registration.
  collectionIncarnation(id, address) {
    const known = this.#incarnations.get(id);
    return known && (address === undefined || known.address === address) ? known.incarnation : null;
  }

  subscribeCollections(listener) {
    this.#collectionListeners.add(listener);
    return () => this.#collectionListeners.delete(listener);
  }

  collectionRevision(id) { return this.#collectionRevisions.get(id) ?? 0; }

  #collectionCommitted(id, row) {
    // Boot imports use transactions and precede subscribers. Runtime statements
    // are autocommitted before this boundary; delivery cannot roll SQL back.
    if (!this.#ready) return;
    const revision = this.collectionRevision(id) + 1;
    this.#collectionRevisions.set(id, revision);
    const event = Object.freeze({ id, row: row ? Object.freeze({ ...row }) : null, revision });
    for (const listener of this.#collectionListeners) {
      try { listener(event); }
      catch (error) { console.error("Source collection delivery failed:", error); }
    }
  }

  // { id: address } — the { name: address } shape routes, ingest, prefetch
  // and the plugin host hold (collections with no address stay out).
  collectionMap() {
    return Object.fromEntries(this.collections().filter(r => r.address).map(r => [r.id, r.address]));
  }

  collectionAdd(id, address, { pinned = false, autoRefresh = false } = {}) {
    const before = this.collectionGet(id);
    this.#q.collectionAdd.run(id, kindFor(address), address, Date.now(), pinned ? 1 : 0, autoRefresh ? 1 : 0, crypto.randomUUID());
    const row = this.collectionGet(id); this.#incarnations.set(id, { incarnation: row.incarnation, address: row.address });
    if (!before) this.#collectionCommitted(id, this.collectionGet(id));
  }

  collectionPatch(id, patch) {
    if (patch.pinned === undefined && patch.autoRefresh === undefined) return this.collectionGet(id);
    const before = this.collectionGet(id);
    this.#q.collectionPatch.run(
      patch.pinned === undefined ? null : Number(patch.pinned),
      patch.autoRefresh === undefined ? null : Number(patch.autoRefresh), id,
    );
    const row = this.collectionGet(id);
    if (row && (row.pinned !== before.pinned || row.auto_refresh !== before.auto_refresh)) this.#collectionCommitted(id, row);
    return row;
  }

  collectionRemove(id) {
    const before = this.collectionGet(id);
    this.#q.collectionRemove.run(id);
    this.#incarnations.delete(id);
    if (before) this.#collectionCommitted(id, null);
  }

  // --- node registry (discovered node types → their scalar input fields) ----

  #mergeNodeRegistry(nodes) {
    if (!Array.isArray(nodes)) return;
    const get = this.#q.nodeRegGet;
    const put = this.#q.nodeRegPut;
    for (const n of nodes) {
      if (!n?.type || !n.inputs) continue;
      const row = get.value(n.type);
      let existing = {};
      try { existing = JSON.parse(row?.[1] ?? "{}") ?? {}; } catch { existing = {}; }
      const inputs = { ...existing };
      for (const [k, v] of Object.entries(n.inputs)) inputs[k] = typeof v;
      const title = n.title ?? row?.[0] ?? null;
      put.run(n.type, title, JSON.stringify(inputs), Date.now());
    }
  }

  nodeRegistry() {
    const out = {};
    for (const row of this.#q.nodeRegAll.all()) {
      try { out[row.class_type] = { title: row.title ?? null, inputs: JSON.parse(row.inputs) }; } catch { /* corrupt row skipped */ }
    }
    return out;
  }

  // Entries can only exist under a real collection (FK). Writers call this
  // first: an unregistered collection gets an offline placeholder row, which
  // INSERT OR IGNORE preserves placeholders too; an add never rewrites them.
  #ensureCollection(id) {
    const before = this.collectionGet(id);
    this.#q.ensureCollection.run(id, Date.now(), crypto.randomUUID());
    const row = this.collectionGet(id); this.#incarnations.set(id, { incarnation: row.incarnation, address: row.address });
    if (!before) this.#collectionCommitted(id, this.collectionGet(id));
  }

  // --- referenced-resource cache index (entry kind='input'/'temp') ---------
  // Non-output roots are byte-cache rows only: no inventory, extraction or
  // judgments. Output entries keep their own adapters below.

  resourceCacheGet(host, filename, kind) {
    if (kind === "output" || !isResourceRoot(kind)) throw new TypeError(`Not a referenced-resource root: ${kind}`);
    const row = this.#q.resourceCacheGet.value(host, filename, kind);
    return row ? { hash: row[0], stamp: row[1] } : null;
  }

  resourceCachePut(host, filename, kind, hash, stamp, size = null, dims = null) {
    if (kind === "output" || !isResourceRoot(kind)) throw new TypeError(`Not a referenced-resource root: ${kind}`);
    this.#ensureCollection(host);
    const now = Date.now();
    const changedDims = this.#ingestContent(hash, Number.isSafeInteger(size) ? size : null, dims, now);
    this.#q.resourceCachePut.run(host, filename, kind, hash, stamp, now, now);
    if (changedDims) this.#bumpMeta(host, filename, hash, { kind, meta: false, dims: false, aliasDims: true });
  }

  // Compatibility facades for the input root.
  inputCacheGet(host, filename) { return this.resourceCacheGet(host, filename, "input"); }
  inputCachePut(host, filename, hash, stamp) { return this.resourceCachePut(host, filename, "input", hash, stamp); }

  // --- hash identity (entry kind='output' adapters) -------------------------

  hashFor(host, filename) {
    const row = this.#q.hashFor.value(host, filename);
    return row ? row[0] : null;
  }

  // Hash + source-content stamp as recorded at ingestion (revalidation input).
  fileInfo(host, filename) {
    const row = this.#q.fileInfo.value(host, filename);
    return row ? { hash: row[0], stamp: row[1] } : null;
  }

  // Only byte-derived evidence enters content. All roots share the upsert;
  // absent evidence never erases facts already established for this hash.
  #ingestContent(hash, size, dims, now = Date.now()) {
    const before = this.contentGet(hash);
    this.#q.contentIngest.run(hash, size, dims?.width ?? null, dims?.height ?? null, now);
    return !!dims && (before?.width !== dims.width || before?.height !== dims.height);
  }

  // Ingest's exact-cache recovery fills an existing content record, notifying
  // output aliases only, even if the requesting resource is input/temp.
  contentDimsPut(hash, dims) {
    const content = this.contentGet(hash);
    if (!content || !dims) return;
    if (this.#ingestContent(hash, content.bytes, dims)) {
      this.#bumpMeta(null, null, hash, { meta: false, dims: false, aliasDims: true });
    }
  }

  // Called when bytes are ingested: the entry points at the (new) hash.
  // opts.stamp — the source-content stamp at ingestion (null when unknown).
  // Ingest's source/observation fence runs immediately before this call. The
  // hash/stamp compare and swap, archive and restore have one SQL boundary.
  async ingestFile(host, filename, hash, size, { stamp = null, dims = null, expected } = {}) {
    this.#ensureCollection(host);
    const now = Date.now();
    const committed = this.#db.transaction(() => {
      const old = this.outputVersion(host, filename);
      if (expected && (old.hash !== expected.hash || old.stamp !== expected.stamp || old.revision !== expected.revision ||
        (old.state === "gone") !== (expected.state === "gone"))) return null;
      const remapped = !!old.hash && old.hash !== hash;
      if (remapped) this.#q.archiveOutputFeedback.run(host, filename);
      const changedDims = this.#ingestContent(hash, size, dims, now);
      if (remapped) this.#q.remapOutput.run(hash, stamp, now, host, filename);
      else this.#q.entryOutputIngest.run(host, filename, hash, stamp, now, now);
      return { changedDims, remapped };
    })();
    if (!committed) return false;
    if (committed.remapped) this.arrivals.changed(host);
    this.#bumpMeta(host, filename, hash, { aliasMeta: false, aliasDims: committed.changedDims });
    return true;
  }

  outputVersion(host, filename) {
    return this.#q.outputVersion.get(host, filename) ?? { hash: null, stamp: null, revision: 0, state: null };
  }

  // --- hidden (delete fallback on hosts that can't delete) ----------------

  // Names hidden from every listing of one collection.
  hiddenNames(collection) {
    return new Set(
      this.#q.hiddenNames.all(collection).map((r) => r.name),
    );
  }

  // Narrow judgment facts for arrival publication; no content/metadata join.
  votedNames(collection) {
    return this.#q.votedNames.all(collection);
  }

  // Hide one entry (the fallback delete on no-delete hosts).
  entryHide(collection, name) {
    this.#ensureCollection(collection);
    const now = Date.now();
    this.#q.entryInsertSeen.run(collection, name, now, now);
    this.#q.entryHide.run(now, collection, name);
    this.arrivals.changed(collection);
  }

  // The source lost the file: an entry state, never content state (C5).
  entryGone(host, filename) {
    this.#ensureCollection(host);
    const now = Date.now();
    this.#q.entryInsertSeen.run(host, filename, now, now);
    this.#q.entryGone.run(now, host, filename);
    this.arrivals.changed(host);
  }

  // --- content + entry records ------------------------------------------------

  contentGet(hash) {
    const row = this.#q.contentGet.get(hash) ?? null;
    if (!row) return null;
    let meta = null;
    try { meta = row.meta ? JSON.parse(row.meta) : null; } catch { /* corrupt meta */ }
    return { ...row, meta };
  }

  contentGraph(hash) {
    const encoded = this.#q.contentGraph.get(hash)?.graph;
    try { return encoded ? parseExactJson(encoded) : null; }
    catch { return null; }
  }

  entryGet(collection, name, kind = "output") {
    return this.#q.entryGet.get(collection, name, kind) ?? null;
  }

  // One joined row (entry ⟕ content) for the wire shape — the listing and
  // the single-entry route both map it without further queries.
  entryJoined(collection, name) {
    return this.#q.entryJoined.get(collection, name) ?? null;
  }

  // Every joined row of one collection, kind-filtered (the feed listing's
  // single statement; hidden/gone rows are excluded by the route, which
  // must also drop backing-listed names that carry those states).
  entriesForCollection(collection, kind = "output") {
    return this.#q.entriesForCollection.all(collection, kind);
  }

  entriesForReconcile(collection, kind = "output") {
    return this.#q.entriesForReconcile.all(collection, kind);
  }

  entriesForListing(collection, kind = "output") {
    return this.#q.entriesForListing.all(collection, kind);
  }

  parameterMatches(collection, condition) {
    const filter = normalizeFilter(condition);
    const names = [];
    let pending = 0;
    for (const row of this.#q.parameterMatches.iterate(collection)) {
      if (row.hash === null) pending++;
      else if (matchesParameterCondition(decodeStoredMetadata(row.meta), filter)) names.push(row.name);
    }
    return { names, pending };
  }

  // --- metadata (sqlite-backed, re-derivable) ----------------------------

  // extraction state for one image: pending (not walked yet) vs done — done
  // splits into has-meta and none (content row with NULL meta ≈ old nopng)
  metaState(host, filename) {
    const row = this.#q.metaStateJoin.value(host, filename);
    if (row) {
      return { extracted: true, nopng: row[0] === null, meta: row[0] ? JSON.parse(row[0]) : null };
    }
    return { extracted: false, nopng: false, meta: null };
  }

  // Writes extractor output for an already-ingested file. The walk ingests
  // first (D2), so there is always a hash — meta is content state.
  async metaPut(host, filename, meta, { hasWorkflow = false, ext = 1, graph = null } = {}) {
    const hash = this.hashFor(host, filename);
    if (!hash) return;
    if (meta) this.#mergeNodeRegistry(meta.nodes);
    this.#q.metaPut.run(hash, meta ? JSON.stringify(meta) : null, hasWorkflow ? 1 : 0, ext, Date.now(),
      graph ? stringifyExactJson(graph) : null);
    this.#bumpMeta(host, filename, hash, { meta: true, dims: false });
  }

  metaFresh(host, minExt) {
    const out = new Set();
    for (const row of this.#q.metaFresh.all(host, minExt)) {
      out.add(row.name);
    }
    return out;
  }

  // --- judgments (entry columns; sqlite is canonical) ---------------------

  #pruneJudgment({ vote, favorite, bookmark, notes, plugins }) {
    if (vote === "" || vote === undefined) vote = null;
    if (favorite === false || favorite === undefined) favorite = null;
    if (bookmark === false || bookmark === undefined) bookmark = null;
    if (notes && typeof notes === "object") {
      for (const k of Object.keys(notes)) {
        if (notes[k] === null || notes[k] === undefined || notes[k] === "") delete notes[k];
      }
      if (Object.keys(notes).length === 0) notes = null;
    } else if (notes === "" || notes === undefined) notes = null;
    if (plugins && typeof plugins === "object") {
      for (const ns of Object.keys(plugins)) {
        const fields = plugins[ns];
        if (fields && typeof fields === "object") {
          for (const k of Object.keys(fields)) {
            if (fields[k] === null || fields[k] === undefined || fields[k] === "") delete fields[k];
          }
        }
        if (!fields || typeof fields !== "object" || Object.keys(fields).length === 0) delete plugins[ns];
      }
      if (Object.keys(plugins).length === 0) plugins = null;
    } else if (plugins === "" || plugins === undefined) plugins = null;
    return { vote: vote ?? null, favorite: favorite ?? null, bookmark: bookmark ?? null, notes, plugins };
  }

  #readJudgment(host, filename) {
    const row = this.#q.judgmentRead.get(host, filename);
    if (!row) return null;
    const j = {};
    if (row.vote != null) j.vote = row.vote;
    if (row.favorite != null) j.favorite = !!row.favorite;
    if (row.bookmark != null) j.bookmark = !!row.bookmark;
    if (row.notes != null) { try { j.notes = JSON.parse(row.notes); } catch { /* corrupt */ } }
    if (row.plugin_fields != null) { try { j.plugins = JSON.parse(row.plugin_fields); } catch { /* corrupt */ } }
    return Object.keys(j).length ? j : null;
  }

  judgmentGet(host, filename) {
    return this.#readJudgment(host, filename);
  }

  // Whitelisted, deep-pruned, ONE statement. Fields: vote | favorite | bookmark | notes
  // | plugins.<ns>.<field>; null/"" values prune (defaults store as absent).
  judgmentPatch(host, filename, patch, { expectedRevision } = {}) {
    if (expectedRevision !== undefined && this.outputVersion(host, filename).revision !== expectedRevision) {
      return { ok: false, stale: true, error: "Output changed before saving feedback; refresh and review the current image" };
    }
    const cur = this.#readJudgment(host, filename) ?? {};
    const next = {
      vote: cur.vote ?? null,
      favorite: cur.favorite ? 1 : null,
      bookmark: cur.bookmark ? 1 : null,
      notes: cur.notes ?? null,
      plugins: cur.plugins ? Object.assign(Object.create(null), cur.plugins) : null,
    };
    for (const [field, value] of Object.entries(patch ?? {})) {
      if (CORE_JUDGMENT_FIELDS.has(field)) {
        next[field] = field === "favorite" || field === "bookmark" ? (value ? 1 : null) : value;
        continue;
      }
      if (field.startsWith("plugins.")) {
        const parts = field.split(".");
        const ns = parts[1];
        const pname = parts.slice(2).join(".");
        if (!ns || !pname) return { ok: false, error: `bad judgment field: ${field}` };
        next.plugins ??= Object.create(null);
        const fields = Object.hasOwn(next.plugins, ns) ? next.plugins[ns] : null;
        next.plugins[ns] = Object.assign(Object.create(null), fields && typeof fields === "object" ? fields : {});
        next.plugins[ns][pname] = value;
        continue;
      }
      return { ok: false, error: `unknown judgment field: ${field}` };
    }
    const pruned = this.#pruneJudgment(next);
    this.#ensureCollection(host);
    const now = Date.now();
    this.#q.entryInsertSeen
      .run(host, filename, now, now);
    this.#q.judgmentUpdate.run(
      pruned.vote, pruned.favorite, pruned.bookmark,
      pruned.notes == null ? null : JSON.stringify(pruned.notes),
      pruned.plugins == null ? null : JSON.stringify(pruned.plugins),
      now, host, filename,
    );
    this.arrivals.changed(host);
    return { ok: true, judgment: this.#readJudgment(host, filename) };
  }

  async judgmentSet(host, filename, field, value) {
    return this.judgmentPatch(host, filename, { [field]: value });
  }

  // Everywhere this content lives: [{ collection, name }] (the "what did I
  // think elsewhere" query).
  instancesOf(hash) {
    return this.#q.instancesOf.all(hash);
  }

  // Names the source no longer has: confirmed gone, never rendered.
  goneNames(collection) {
    return new Set(this.#q.goneNames.all(collection).map((r) => r.name));
  }

  // --- entry dims : dims are known before the hash is) ----------------

  // { width, height } from content once hashed, otherwise provisional entry
  // columns. A hashed-but-dimless entry is unknown. Keyed by resource root;
  // the default remains the output entry.
  entryDims(collection, name, kind = "output") {
    if (!isResourceRoot(kind)) throw new TypeError(`unknown resource root: ${kind}`);
    const row = this.#q.entryDims.get(collection, name, kind);
    if (!row || row.width == null || row.height == null) return null;
    return { width: row.width, height: row.height };
  }

  // Store dims a head read yielded. Creates the 'seen' row of that root when
  // the name has none yet; never wipes known dims with nulls. Output dims bump
  // the meta version so /meta polls deliver them; input/temp rows are
  // referenced resources, never output inventory or meta publications.
  entryDimsPut(collection, name, dims, kind = "output") {
    if (!isResourceRoot(kind)) throw new TypeError(`unknown resource root: ${kind}`);
    if (this.entryGet(collection, name, kind)?.hash) return;
    this.#ensureCollection(collection);
    const now = Date.now();
    this.#q.entryDimsPut.run(collection, name, kind, dims?.width ?? null, dims?.height ?? null, now, now);
    if (kind === "output") this.#bumpMeta(collection, name, null, { meta: false, dims: true });
  }

  // Names whose dims are known (either source) — the dims-pass queue gate.
  dimsKnown(collection) {
    return new Set(this.#q.dimsKnown.all(collection).map((r) => r.name));
  }

  // name -> { width, height } for every dimmed entry (the /meta poll payload).
  dimsForHost(collection) {
    const out = {};
    for (const r of this.#q.dimsForHost.all(collection)) {
      out[r.name] = { width: r.width, height: r.height };
    }
    return out;
  }

  // The portable judgment document, generated on demand per collection.
  feedbackExport(collection) {
    if (!this.collectionGet(collection)) return null;
    const entries = {};
    for (const row of this.#q.feedbackExport.all(collection)) {
      const e = {};
      if (row.hash != null) e.hash = row.hash;
      if (row.vote != null) e.vote = row.vote;
      if (row.favorite != null) e.favorite = !!row.favorite;
      if (row.bookmark != null) e.bookmark = !!row.bookmark;
      if (row.notes != null) { try { e.notes = JSON.parse(row.notes); } catch { /* corrupt */ } }
      if (row.plugin_fields != null) { try { e.plugins = JSON.parse(row.plugin_fields); } catch { /* corrupt */ } }
      entries[row.name] = e;
    }
    return { version: 2, collection, generated_at: new Date().toISOString(), entries };
  }

  close() {
    this.#collectionListeners.clear();
    this.#db.close();
  }
}
