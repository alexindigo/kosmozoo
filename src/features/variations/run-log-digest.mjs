import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";

export const RUN_LOG_LAYOUT = 1;
export const runLogRecipeHash = recipeJson => createHash("sha256").update(recipeJson).digest("hex");
const digest = (domain, fields) => createHash("sha256").update(`kosmozoo/variation-log/${domain}/v1\0`).update(JSON.stringify(fields));

// The ordered tuples frame exact JSON column bytes as strings; unsafe integers
// inside those columns are never passed through an ordinary JSON parser.
export function runLogTargetDigest(row) {
  return digest("target", [row.run_id, row.target_index, row.target_id, row.source, row.filename, row.origin_json,
    row.content_hash, row.resource_id, row.context_json, row.bindings_json, row.admitted_count,
    row.evidence_json, row.graph_hash, row.contract_json]).digest();
}

export function runLogCaptureDigest(header, targets, resources) {
  const hash = digest("capture", [header.run_id, header.layout, header.format, header.destination_json,
    header.cohort_mode, header.recipe_hash, header.target_count]);
  for (const target of targets) hash.update(target.target_digest);
  return hash.update(JSON.stringify(resources.map(r => [r.id, r.descriptorJson]))).digest("hex");
}

export function runLogManifestDigest(header, rows, selected = null) {
  const hash = digest("manifest", [header.run_id, header.layout, header.format, header.destination_json,
    header.cohort_mode, header.recipe_hash, header.target_count, header.admitted_total]);
  if (rows.length !== header.target_count) throw new Error("History manifest target count mismatch");
  if (selected && !Buffer.from(selected.target_digest).equals(rows[selected.target_index].target_digest)) {
    throw new Error("History manifest target digest mismatch");
  }
  for (const [index, row] of rows.entries()) {
    if (row.target_index !== index || !(row.target_digest instanceof Uint8Array) || row.target_digest.length !== 32) {
      throw new Error("History manifest target order or digest invalid");
    }
    hash.update(row.target_digest);
  }
  return hash.digest("hex");
}

export const runLogTargetMatches = row => Buffer.from(row.target_digest).equals(runLogTargetDigest(row));
