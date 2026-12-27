// Only the migration reads a sealed snapshot this way. The input port is a
// synchronous byte range reader, independent of SQLite and archive I/O.
import { createHash } from "node:crypto";
import { parseExactJson, resourceReference, sameJsonValue, stringifyExactJson } from "../../parameters.mjs";
import { validContext, validOrigin } from "../../source-origin.mjs";

const BLOCK = 64 * 1024;
const digit = b => b >= 48 && b <= 57;
const hex = b => digit(b) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
const white = b => b === 32 || b === 10 || b === 13 || b === 9;
export const legacyObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const legacyHash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export class LegacyConversionError extends Error {}
export function requireLegacy(ok, reason) {
  if (!ok) throw new LegacyConversionError(reason);
}
export function legacyJson(text, field) {
  requireLegacy(typeof text === "string", `missing ${field}`);
  try { return parseExactJson(text); }
  catch { throw new LegacyConversionError(`invalid ${field} JSON`); }
}

class SnapshotReader {
  #bytes = new Uint8Array(BLOCK);
  #hash = createHash("sha256");
  #utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #base = 0;
  #end = 0;
  #pos = 0;

  constructor(length, read) { this.length = length; this.read = read; }
  #check(ok) { requireLegacy(ok, `invalid snapshot JSON at byte ${this.#pos}`); }
  #peek() {
    if (this.#pos >= this.length) return -1;
    if (this.#pos === this.#end) {
      this.#base = this.#end;
      const bytes = this.#bytes.subarray(0, Math.min(BLOCK, this.length - this.#base));
      this.read(this.#base, bytes);
      this.#end += bytes.length;
      this.#hash.update(bytes);
      // Validates even skipped strings, including UTF-8 split across blocks.
      try { this.#utf8.decode(bytes, { stream: this.#end < this.length }); }
      catch { throw new LegacyConversionError(`invalid snapshot UTF-8 near byte ${this.#base}`); }
    }
    return this.#bytes[this.#pos - this.#base];
  }
  #take() { const b = this.#peek(); if (b !== -1) this.#pos++; return b; }
  #space() { while (white(this.#peek())) this.#pos++; }
  #expect(b) { this.#check(this.#take() === b); }
  #accept(b) { if (this.#peek() !== b) return false; this.#pos++; return true; }

  #string() {
    this.#expect(34);
    for (;;) {
      const b = this.#take();
      if (b === 34) return;
      this.#check(b >= 32);
      if (b !== 92) continue;
      const escape = this.#take();
      if (escape === 117) for (let i = 0; i < 4; i++) this.#check(hex(this.#take()));
      else this.#check(escape > 0 && '"\\/bfnrt'.includes(String.fromCharCode(escape)));
    }
  }
  #scalar() {
    const b = this.#peek();
    if (b === 34) return this.#string();
    const literal = b === 102 ? "false" : b === 110 ? "null" : b === 116 ? "true" : null;
    if (literal) { for (const char of literal) this.#expect(char.charCodeAt(0)); return; }
    const digits = () => { this.#check(digit(this.#peek())); do this.#pos++; while (digit(this.#peek())); };
    this.#accept(45);
    if (!this.#accept(48)) digits();
    if (this.#accept(46)) digits();
    if (this.#accept(69) || this.#accept(101)) {
      if (!this.#accept(43)) this.#accept(45);
      digits();
    }
  }
  // Skip a value without constructing its strings or containers. The explicit
  // stack is proportional to nesting, not the number of elements or bytes.
  span(expected) {
    this.#space();
    const start = this.#pos, stack = [];
    if (expected !== undefined) this.#check(this.#peek() === expected);
    for (;;) {
      const object = this.#accept(123);
      if (object || this.#accept(91)) {
        const close = object ? 125 : 93;
        this.#space();
        if (!this.#accept(close)) {
          stack.push(close);
          if (object) { this.#string(); this.#space(); this.#expect(58); this.#space(); }
          continue;
        }
      } else this.#scalar();
      while (stack.length) {
        this.#space();
        if (this.#accept(stack.at(-1))) { stack.pop(); continue; }
        this.#expect(44); this.#space();
        if (stack.at(-1) === 125) { this.#string(); this.#space(); this.#expect(58); this.#space(); }
        break;
      }
      if (!stack.length) return [start, this.#pos];
    }
  }
  #range([start, end], use) {
    if (start >= this.#base && end <= this.#end) {
      use(this.#bytes.subarray(start - this.#base, end - this.#base)); return;
    }
    const scratch = new Uint8Array(Math.min(BLOCK, end - start));
    for (let offset = start; offset < end; offset += BLOCK) {
      const bytes = scratch.subarray(0, Math.min(BLOCK, end - offset));
      this.read(offset, bytes);
      use(bytes);
    }
  }
  value(span = this.span()) {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const parts = [];
    this.#range(span, bytes => parts.push(decoder.decode(bytes, { stream: true })));
    parts.push(decoder.decode());
    return legacyJson(parts.join(""), "snapshot value");
  }
  digest(span) {
    const hash = createHash("sha256");
    this.#range(span, bytes => hash.update(bytes));
    return hash.digest("hex");
  }
  #each(open, close, visit) {
    this.#space(); this.#expect(open); this.#space();
    if (this.#accept(close)) return;
    let index = 0;
    for (;;) {
      visit(index++);
      this.#space();
      if (this.#accept(close)) return;
      this.#expect(44); this.#space();
    }
  }
  array(visit) { this.#each(91, 93, visit); }
  object(visit) {
    const seen = new Set();
    this.#each(123, 125, () => {
      const start = this.#pos;
      this.#string();
      const key = this.value([start, this.#pos]);
      this.#check(!seen.has(key)); seen.add(key);
      this.#space(); this.#expect(58); this.#space();
      visit(key);
    });
  }
  finish(hash) {
    this.#space(); this.#check(this.#pos === this.length);
    requireLegacy(this.#hash.digest("hex") === hash, "snapshot byte hash mismatch");
  }
}

function imageParameters(reader) {
  const parameters = new Map();
  let sawParameters = false;
  reader.object(key => {
    if (key !== "parameters") { reader.span(); return; }
    sawParameters = true;
    reader.array(() => {
      const fields = {};
      reader.object(key => {
        const span = reader.span();
        if (["kind", "id", "key", "nodeIds", "current", "currentValue"].includes(key)) fields[key] = span;
      });
      if (!fields.kind || reader.value(fields.kind) !== "image") return;
      for (const key of ["id", "key", "nodeIds"]) requireLegacy(fields[key], "missing saved image parameter location");
      const id = reader.value(fields.id), input = reader.value(fields.key), nodes = reader.value(fields.nodeIds);
      const current = fields.currentValue ?? fields.current;
      requireLegacy(typeof id === "string" && id && !parameters.has(id) && typeof input === "string" && input &&
        Array.isArray(nodes) && nodes.length === 1 && typeof nodes[0] === "string" && current, "invalid saved image parameter location");
      parameters.set(id, { nodeId: nodes[0], input, value: reader.value(current) });
    });
  });
  requireLegacy(sawParameters, "missing saved parameter catalogue");
  return parameters;
}

// Validate the canonical v1 envelope while handing compact resources and
// individual targets to the caller. No catalogue or graph is materialized.
export function decodeLegacySnapshot(length, read, { hash, cohortMode, recipe, resource, target }) {
  const reader = new SnapshotReader(length, read);
  let fields = 0;
  reader.object(key => {
    fields++;
    switch (key) {
      case "format": requireLegacy(reader.value() === 1, "unknown snapshot format"); break;
      case "cohortMode": requireLegacy(reader.value() === cohortMode, "snapshot cohort mode mismatch"); break;
      case "recipe": requireLegacy(sameJsonValue(reader.value(), recipe), "snapshot recipe mismatch"); break;
      case "resources": reader.array(index => resource(reader.value(), index)); break;
      case "targets": reader.array(index => {
        const value = {};
        reader.object(key => {
          switch (key) {
            case "catalogue": value.parameters = imageParameters(reader); break;
            case "graph": value.graphHash = reader.digest(reader.span(123)); break;
            case "filename": case "graphResources": case "hash": case "host": case "id": case "source":
              value[key] = reader.value(); break;
            default: throw new LegacyConversionError("unknown sealed target field");
          }
        });
        requireLegacy(Object.keys(value).length === 8, "incomplete sealed target");
        target(value, index);
      }); break;
      default: throw new LegacyConversionError("unknown snapshot field");
    }
  });
  requireLegacy(fields === 5, "incomplete snapshot envelope");
  reader.finish(hash);
}

// V1 captures straddle the move from engine-epoch to persistent source
// identity. Accept exactly either saved shape at the conversion boundary;
// retain epoch verbatim in the log, never present it as current authority.
function legacyOriginShape(value) {
  if (!legacyObject(value) || !Object.hasOwn(value, "epoch")) return value;
  const { epoch, ...persistent } = value;
  return typeof epoch === "string" && epoch ? persistent : null;
}

export const validLegacyOrigin = value => validOrigin(legacyOriginShape(value));

function matchesLegacyContext(context, origin) {
  return legacyObject(context) && Object.hasOwn(context, "origin") &&
    validContext({ ...context, origin: legacyOriginShape(context.origin) }) && sameJsonValue(context.origin, origin);
}

export function legacyTargetRef(runId, index, target) {
  requireLegacy(legacyObject(target) && typeof target.filename === "string" && target.filename &&
    validLegacyOrigin(target.origin) && target.host === target.origin.source && target.id === `${target.host}:${target.filename}` &&
    (target.context === undefined || matchesLegacyContext(target.context, target.origin)),
  `invalid original target at ${index}`);
  return { run_id: runId, target_index: index, target_id: target.id, source: target.host, filename: target.filename,
    origin_json: stringifyExactJson(target.origin), context_json: target.context === undefined ? null : stringifyExactJson(target.context),
    content_hash: null, resource_id: null, admitted_count: null, evidence_json: null, graph_hash: null,
    bindings_json: null, contract_json: null };
}

export function legacyTargetResource(id, index, row, descriptor) {
  requireLegacy(id === `target-${index}` && legacyObject(descriptor) && descriptor.kind === "target" &&
    descriptor.name === row.filename && descriptor.host === row.source && descriptor.root === "output", `target resource mismatch at ${index}`);
}

export function legacySealedTarget(row, original, saved, evidence, resources, at) {
  const { target_index: index } = row;
  requireLegacy(saved.id === row.target_id && saved.host === row.source && saved.filename === row.filename &&
    sameJsonValue(saved.source, { address: original.origin.address, kind: original.origin.kind }) && legacyHash(saved.hash) &&
    (!original.context || original.context.graphHash === saved.hash), `sealed target identity mismatch at ${index}`);
  const resourceId = `target-${index}`, target = resources.get(resourceId);
  requireLegacy(target?.hash === saved.hash && target.order === at, `sealed target hash or resource order mismatch at ${index}`);
  legacyTargetResource(resourceId, index, row, target.descriptor);
  requireLegacy(legacyObject(saved.graphResources) && Object.keys(saved.graphResources).length === saved.parameters.size,
    `image binding coverage mismatch at ${index}`);
  const bindings = [], used = new Set();
  for (const [parameterId, location] of saved.parameters) {
    const resourceId = Object.hasOwn(saved.graphResources, parameterId) ? saved.graphResources[parameterId] : null;
    const resource = resources.get(resourceId), ref = resourceReference(location.value);
    const offset = resource ? resource.order - at - 1 : -1;
    requireLegacy(resource && ref && offset >= 0 && offset < saved.parameters.size && resourceId === `graph-${index}-${offset}` &&
      !used.has(resourceId) && sameJsonValue(resource.descriptor, { id: resourceId, kind: "reference", host: saved.host, ...ref, value: location.value }),
    `image binding mismatch at target ${index}`);
    used.add(resourceId);
    bindings.push({ parameterId, nodeId: location.nodeId, input: location.input, resourceId, hash: resource.hash, value: location.value, root: ref.root });
  }
  return { ...row, content_hash: saved.hash, resource_id: resourceId, graph_hash: saved.graphHash,
    bindings_json: stringifyExactJson(bindings),
    admitted_count: evidence ? (evidence.problem ? 0 : evidence.count) : null,
    evidence_json: evidence ? stringifyExactJson(evidence) : null };
}

export function legacyCheckProvenance(reserved, sealed) {
  if (sameJsonValue(reserved, sealed)) return;
  const isReference = ["input", "reference"].includes(reserved.kind);
  requireLegacy(reserved.kind === "archive" ||
    reserved.kind === "pexels" && sameJsonValue({ ...reserved, name: sealed.name }, sealed) ||
    isReference && typeof sealed.host === "string" && sameJsonValue({ ...reserved, host: sealed.host }, sealed), "sealed resource provenance mismatch");
}

export function legacyEffectAddress({ effect_id: key, kind }, targetCount) {
  if (kind === "admission" && key === "admission") return null;
  const match = /^(target|leftover|upload|job)-(0|[1-9]\d*)(?:-(.+))?$/.exec(key);
  const index = Number(match?.[2]), sub = match?.[3];
  requireLegacy(match && (match[1] === "job" ? "permutation" : match[1]) === kind && index < targetCount &&
    (kind === "upload" ? !!sub : kind === "permutation" ? /^(0|[1-9]\d*)$/.test(sub) && Number.isSafeInteger(Number(sub)) : sub === undefined),
  "invalid legacy effect ID or target index");
  return { index, sub };
}

export function legacyAdmission(effect, snapshotHash, targetCount) {
  if (!effect) return null;
  requireLegacy(effect.kind === "admission" && legacyHash(snapshotHash), "unexpected legacy admission effect");
  if (effect.state !== "confirmed") return null;
  requireLegacy(effect.request_json === effect.result_json && typeof effect.request_json === "string" &&
    createHash("sha256").update(effect.request_json).digest("hex") === effect.request_hash, "legacy admission receipt mismatch");
  const evidence = legacyJson(effect.request_json, "admission");
  requireLegacy(legacyObject(evidence) && evidence.snapshotHash === snapshotHash && Array.isArray(evidence.targets) &&
    evidence.targets.length === targetCount, "legacy admission snapshot or count mismatch");
  for (const [index, target] of evidence.targets.entries()) {
    requireLegacy(legacyObject(target) && target.index === index && Number.isSafeInteger(target.count) && target.count >= 0 &&
      (target.problem === null || legacyObject(target.problem)), `invalid legacy admission target at ${index}`);
  }
  return evidence.targets;
}
