import { makeVariationHistory } from "./history.mjs";
import { parseExactJson, stringifyExactJson } from "../../parameters.mjs";
import { bytesResponse, readJson } from "../../routes.mjs";
import { sniffMime } from "../../extractor.mjs";
import { validOrigin } from "../../source-origin.mjs";
import { isContentHash } from "../../content-hash.mjs";
import { variationProblem, problemError, problemFrom } from "./problems.mjs";

export const historyResponse = (value, status = 200) => new Response(stringifyExactJson(value), { status, headers: { "Content-Type": "application/json" } });
export function registerHistory(app, options) {
  const owner = makeVariationHistory(app, options);
  // No SQL or archive I/O at feature registration, including legacy narrow rigs.
  const route = (method, path, handler) => app.route(method, path, (req, params) => app.lifetime.run(`history ${method} ${path}`, async () => {
    try { return await handler(req, params); }
    catch (error) { const problem = problemFrom(error, { code: "history-io", phase: "history", operation: `${method} ${path}`, runId: params?.id });
      if (method === "HEAD") return new Response(null, { status: error.status ?? 500 });
      return historyResponse({ error: problem.message, problem, ...(error.uploaded ? { uploaded: error.uploaded } : {}) }, error.status ?? 500); }
  }));
  const invalid = (field, detail, status = 400) => { throw Object.assign(problemError(variationProblem("history-request", { phase: "history", operation: "process request for", field, detail })), { status }); };
  const json = async req => {
    try { return await readJson(req, { parse: parseExactJson }); }
    catch { invalid("JSON body", "JSON body required"); }
  };
  const natural = (raw, field) => {
    const n = Number(raw);
    if (!/^(0|[1-9]\d*)$/.test(raw ?? "") || !Number.isSafeInteger(n)) invalid(field, `Valid ${field} required`);
    return n;
  };
  route("GET", "/history", req => {
    const query = new URL(req.url).searchParams, raw = query.get("limit") ?? "50";
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 100) throw Object.assign(problemError(variationProblem("history-page", { field: "limit", value: raw })), { status: 400 });
    const limit = Number(raw);
    let before;
    try {
      if (query.has("before")) {
        before = JSON.parse(atob(query.get("before")));
        if (!Number.isSafeInteger(before.at) || typeof before.id !== "string" || Object.keys(before).length !== 2) throw new Error();
      }
    } catch { throw Object.assign(problemError(variationProblem("history-page", { field: "cursor" })), { status: 400 }); }
    const rows = app.store.variationList(limit + 1, before), hasNext = rows.length > limit, page = rows.slice(0, limit);
    const last = page.at(-1);
    return historyResponse({ format: 1, revision: app.store.variationRevision(),
      items: page.map(row => ({ id: row.id, createdAt: row.created_at, format: row.format, captureState: row.capture_state, outcome: row.outcome,
        summary: owner.summary(row) })),
      nextCursor: hasNext ? btoa(JSON.stringify({ at: last.created_at, id: last.id })) : null });
  });
  route("POST", "/history", async req => {
    const body = await json(req);
    try { const row = owner.begin(body); return historyResponse({ id: row.run_id, captureState: row.capture_state }); }
    catch (error) { error.status ??= 400; throw error; }
  });
  route("GET", "/history/<id>", (_req, { id }) => historyResponse(owner.detail(id)));
  route("GET", "/history/<id>/progress", (_req, { id }) => historyResponse(owner.progress(id)));
  route("PUT", "/history/<id>/resources/<resourceId>", async (req, { id, resourceId }) => {
    if ((req.headers.get("Content-Type") ?? "").split(";", 1)[0] !== "application/octet-stream") invalid("Content-Type", "Image bytes required (application/octet-stream)", 415);
    return historyResponse(await owner.uploadBytes(id, resourceId, new Uint8Array(await req.arrayBuffer())));
  });
  route("POST", "/history/<id>/prepare", async (_req, { id }) => historyResponse(await owner.prepare(id)));
  route("POST", "/history/<id>/open", async (_req, { id }) => historyResponse(await owner.open(id)));
  route("DELETE", "/history/<id>/leases/<leaseId>", async (_req, { id, leaseId }) => { await owner.release(id, leaseId); return historyResponse({ released: true }); });
  route("GET", "/history/<id>/catalogue", async (req, { id }) => {
    const query = new URL(req.url).searchParams, index = Number(query.get("target") ?? "0");
    let destination;
    try { destination = JSON.parse(query.get("destination")); } catch { destination = null; }
    if (!Number.isSafeInteger(index) || index < 0 || !validOrigin(destination)) invalid("target/destination", "Valid target index and Run destination required");
    return historyResponse(await owner.catalogue(id, query.get("lease"), index, destination));
  });
  const resourceBytesPath = "/history/<id>/resources/<resourceId>/bytes";
  route("GET", resourceBytesPath, async (req, { id, resourceId }) => {
    const bytes = await owner.bytes(id, resourceId, new URL(req.url).searchParams.get("lease"));
    const ref = app.store.variationResource(id, resourceId);
    return bytesResponse(req, bytes, ref.hash, sniffMime(bytes));
  });
  function historyResourceHead(req, { id, resourceId }) {
    const count = owner.byteCount(id, resourceId, new URL(req.url).searchParams.get("lease"));
    const headers = { "Cache-Control": "no-store" };
    if (count != null) headers["content-length"] = String(count);
    return new Response(null, { headers });
  }
  route("HEAD", resourceBytesPath, historyResourceHead);
  route("POST", "/history/<id>/targets/<index>/run", async (req, { id, index }) => {
    const body = await json(req);
    if (!isContentHash(body?.manifestDigest) || !validOrigin(body?.destination)) invalid("manifestDigest/destination", "Valid manifest digest and Run destination required");
    return historyResponse(await owner.runTarget(id, natural(index, "target index"), body.manifestDigest, body.destination));
  });
  route("GET", "/history/<id>/targets/<index>/proof", (req, { id, index }) => {
    const query = new URL(req.url).searchParams, manifest = query.get("manifestDigest"), handle = query.get("handle");
    if (!isContentHash(manifest) || typeof handle !== "string" || handle.length !== 36) invalid("manifestDigest/handle", "Valid proof handle required");
    const job = query.get("job"), offset = natural(query.get("offset") ?? "0", "offset");
    const { bytes, next } = owner.proof(id, natural(index, "target index"), manifest, handle, job === null ? null : natural(job, "job index"), offset);
    return new Response(bytes, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store",
      ...(next === null ? {} : { "X-Kosmozoo-Next-Offset": String(next) }) } });
  });
  route("POST", "/history/<id>/finish", async (req, { id }) => historyResponse(await owner.finish(id, (await json(req)).error)));
  route("DELETE", "/history/<id>", async (_req, { id }) => { await owner.remove(id); return historyResponse({ deleted: true }); });
  return owner;
}
