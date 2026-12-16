// client/js/api.mjs — engine API client. The SPA is one client of the
// engine's public API (docs/spec.md ).
import { subscribeSources } from "./source-events.mjs";
import { validItemArrivals } from './source-events.mjs';
import { validOrigin } from '/shared/source-origin.mjs';
import { collectionEntriesUrl, entryUrl, entryBytesUrl, outputMutationUrl } from "./entry-url.mjs";
export { collectionEntriesUrl, entryUrl, entryBytesUrl, outputDisplayUrl, resourceSource, parseResourceSource } from "./entry-url.mjs";
export { compareSourceVersions, validSourceVersion, validSourceCursor, validateSourceSnapshot, validRegistryObservation } from "./source-events.mjs";
export { validItemArrivals } from './source-events.mjs';
export { containsSequence, insertRange, subtractRanges, equalRanges } from './sequence-ranges.mjs';

const BASE = ""; // same origin

export class ApiError extends Error {
  constructor(method, path, status, detail = "") {
    super(`${method} ${path}: ${status}${detail ? ` — ${detail}` : ""}`);
    this.name = "ApiError";
    this.method = method;
    this.path = path;
    this.status = status;
    this.detail = detail;
  }
}

// the ONE JSON transport — exported so feature modules (variations) share it
export async function req(method, path, body, { priority, signal, raw = false, json = JSON } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: body ? { "Content-Type": raw ? "application/octet-stream" : "application/json" } : undefined,
    body: body ? raw ? body : json.stringify(body) : undefined,
    signal,
    priority: priority === "background" ? "low" : "auto",
  });
  if (!r.ok) {
    let detail = "", problem = null;
    try {
      const payload = JSON.parse(await r.text());
      problem = payload?.problem ?? null;
      const error = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
      const reason = typeof payload?.reason === "string" ? payload.reason : "";
      detail = [typeof error === "string" ? error : "", reason].filter(Boolean).join(": ").trim().slice(0, 1024);
    } catch { /* malformed/non-JSON bodies still retain their HTTP failure */ }
    throw Object.assign(new ApiError(method, path, r.status, detail), problem ? { problem } : {});
  }
  return json.parse(await r.text());
}

// raw POST: { ok, status, text }, no throw — for endpoints whose error
// bodies carry detail the caller parses (the variations run report)
export async function postRaw(path, body, { json = JSON } = {}) {
  const r = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: json.stringify(body),
  });
  return { ok: r.ok, status: r.status, text: await r.text() };
}

const enc = encodeURIComponent;

export const api = {
  subscribeSources: callbacks => subscribeSources(callbacks, { items: true }),
  runtime: (options) => req("GET", "/api/runtime", undefined, options),
  collections: (options) => req("GET", "/api/collections", undefined, options),
  refreshCollections: () => req("POST", "/api/collections/refresh"),
  addCollection: (name, address) => req("POST", "/api/collections", { name, address }),
  removeCollection: (name) => req("DELETE", `/api/collections/${enc(name)}`),
  patchCollection: (name, attributes) => req("PATCH", `/api/collections/${enc(name)}`, attributes),
  entries: (collection) => req("GET", collectionEntriesUrl(collection)),
  inventory: async (collection) => {
    const reply = await req('GET', `${collectionEntriesUrl(collection)}?inventory=1&arrivals=items-v1`);
    if (!validOrigin(reply?.origin) || !validItemArrivals(reply?.arrivals)) throw new Error('Missing or invalid item arrival inventory');
    return reply;
  },
  entryBytesUrl,
  inputBytesUrl: (collection, name) => entryBytesUrl(collection, name, { kind: "input" }),
  setJudgment: (collection, name, fields, target) => req("PATCH", outputMutationUrl(`${entryUrl(collection, name)}/judgment`, target), fields),
  deleteEntry: (collection, name, target) => req("DELETE", outputMutationUrl(entryUrl(collection, name), target)),
  deleteDownVoted: (collection, body, origin, options) => req("POST", `/api/collections/${enc(collection)}/delete-down-voted?origin=${enc(JSON.stringify(origin))}`, body, options),
  settings: (ns) => req("GET", `/api/settings/${enc(ns)}`),
  setSettings: (ns, kv) => req("PATCH", `/api/settings/${enc(ns)}`, kv),
  prefetch: (options) => req("GET", "/api/prefetch", undefined, options),
  nodes: (options) => req("GET", "/api/nodes", undefined, options),
  setPrefetch: (kv) => req("POST", "/api/prefetch", kv),
  meta: (collection, since, options) => req("GET", `/api/collections/${enc(collection)}/meta?since=${since}&outputVersions=1`, undefined, options),
  parameterMatches: (collection, { parameter, parameterMode, parameterValue }, options) => {
    const query = new URLSearchParams({ parameter, mode: parameterMode, value: parameterValue });
    return req("GET", `/api/collections/${enc(collection)}/parameter-matches?${query}`, undefined, options);
  },
  want: (collection, files, options = {}) => req("POST", `/api/collections/${enc(collection)}/want?outputVersions=1`, { files, ...options }, options),
  // one shown entry's record: {name, hash, extracted, meta, width, height}
  entryMeta: (collection, name, options) => req("GET", `${entryUrl(collection, name)}/meta`, undefined, options),
  // byte size isn't in every listing — a HEAD on the bytes route fills it;
  // resolves null when the entry is unknown
  entrySizeProbe: (collection, name, { priority } = {}) => fetch(entryBytesUrl(collection, name), {
    method: "HEAD", priority: priority === "background" ? "low" : "auto",
  })
    .then((r) => (r.ok ? Number(r.headers.get("content-length")) || null : null))
    .catch(() => null),
};
