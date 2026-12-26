// tests/fake-comfy.mjs — thin ComfyUI-compatible API for offline testing.
//
// Serves the four GET endpoints the kosmozoo engine calls, nothing else.
// Fixture PNGs live in tests/fixtures/; each fixture carries an embedded
// ComfyUI prompt/workflow graph, and this host *derives* its /api/history
// response from those embedded graphs so both ingestion paths (live history
// merge and PNG scrape) are driven from one source of truth — which is also
// how the real system behaves.
//
// Modes:
//   --fixtures <dir>     serve the PNG fixtures found in <dir> (default tests/fixtures)
//   --bulk <N>           additionally serve N synthetic 640x360 images
//   --bulk-unique        deterministic unique pixels, uncompressed (~900 KiB)
//   --port <n>           listen port (default 8188)
//   --mutable-dir <dir>  serve any file found in <dir> straight from disk,
//                        with a stat-derived ETag — the reused-filename
//                        revalidation e2e rewrites one in place
//
// Quirk reproduced on purpose: the real /internal/files/output listing
// appends " [123]" (a size suffix) to each entry; the engine strips it via
// clean_file_name. If the fake omitted the suffix the port would never
// exercise the stripping and a real fleet would break it.
//
// Another real-ComfyUI trait: /api/view always carries an aiohttp-style
// ETag ("<mtime_ns_hex>-<size_hex>") — the engine's revalidation stamp.

import { parseArgs } from "node:util";
import { readdir, readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { join, basename } from "node:path";
import { loadImage, loadImageOutput, batchImagesNode, saveVideoDeclaration } from "./helpers/comfy-object-info.mjs";
import { makeHistoryBaselineGate } from "./helpers/history-baseline-gate.mjs";

// the input dir: the node-referenced images the fixture graphs carry
const FIXTURE_INPUT_IMAGES = ["canny.png", "ref.png"];
import { isEntryPath, splitEntryPath } from "../src/entry-path.mjs";
import { testPng } from "./helpers/png.mjs";
import { bulkFixtureName, bulkFixtureIndex } from "./helpers/bulk-fixtures.mjs";
import { MEDIA, EXT_MIME, mediaExtension } from "../src/backings/mime.mjs";
import { metaFromBytes } from "../src/extractor.mjs";
import { publicationGraphError } from "./helpers/publication-graph.mjs";

// ---------------------------------------------------------------------------
// Minimal PNG tEXt chunk reader — just enough to pull the embedded
// `prompt` / `workflow` JSON out of a fixture. Mirrors the engine's parser:
// stops at the first IDAT, caps the scan at 256 KB.

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function readPngText(buf) {
  const out = {};
  if (buf.length < 8) return out;
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIG[i]) return out;
  let off = 8;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const cap = Math.min(buf.length, 256 * 1024);
  while (off + 12 <= cap) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    if (type === "IDAT") break;
    if (type === "tEXt") {
      const data = buf.subarray(off + 8, off + 8 + len);
      const nul = data.indexOf(0);
      if (nul > 0) {
        const key = new TextDecoder("latin1").decode(data.subarray(0, nul));
        const val = new TextDecoder("utf-8").decode(data.subarray(nul + 1));
        out[key] = val;
      }
    }
    off += 12 + len; // length + type + data + crc
  }
  return out;
}

// A 640x360 solid PNG, used for synthetic bulk images. Real pixels at a real
// size — the client never upscales past natural size, so the substrate's
// images must be honest about their dimensions.
const BULK_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAoAAAAFoCAYAAADHMkpRAAAGoUlEQVR4nO3WIQEAIADAMHKhCED/OtACxCfmLz/m2gcAgI7xOwAAgLcMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgBgDCAAQYwABAGIMIABAjAEEAIgxgAAAMQYQACDGAAIAxBhAAIAYAwgAEGMAAQBiDCAAQIwBBACIMYAAADEGEAAgxgACAMQYQACAGAMIABBjAAEAYgwgAECMAQQAiDGAAAAxBhAAIMYAAgDEGEAAgJgLPB/xSa0K3n4AAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);

const { values } = parseArgs({
  options: {
    fixtures: { type: "string", default: new URL("./fixtures", import.meta.url).pathname },
    bulk: { type: "string", default: "0" },
    "bulk-unique": { type: "boolean", default: false },
    port: { type: "string", default: "8188" },
    "mutable-dir": { type: "string", default: "" },
  },
});

const fixtureDir = values.fixtures;
const bulkCount = parseInt(values.bulk, 10);
const port = parseInt(values.port, 10);
const mutableDir = values["mutable-dir"];
// Level zero gives every generated color exactly the same encoded length,
// so listing/HEAD metadata never needs to generate 5,000 pixel buffers.
const uniqueBulkSize = values["bulk-unique"] ? testPng(640, 360, undefined, null, null, { compressionLevel: 0 }).length : 0;
const bulkSize = uniqueBulkSize || BULK_PNG.length;
function bulkBytes(name) {
  if (!values["bulk-unique"]) return BULK_PNG;
  const index = bulkFixtureIndex(name);
  return testPng(640, 360, [index & 255, (index >> 8) & 255, index * 17 & 255, 255], null, null, { compressionLevel: 0 });
}

// Load fixtures once at startup: filename -> { bytes, promptGraph|null }
const fixtures = new Map();
try {
  for (const f of await readdir(fixtureDir)) {
    if (!Object.hasOwn(MEDIA, mediaExtension(f))) continue;
    const bytes = await readFile(join(fixtureDir, f));
    let promptGraph = null;
    if (f.endsWith(".png")) {
      const text = readPngText(bytes);
      if (text.prompt) {
        try {
          promptGraph = JSON.parse(text.prompt);
        } catch {
          // fixture with unparseable prompt chunk — serves as a negative
        }
      }
    }
    fixtures.set(f, { bytes, promptGraph });
  }
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}

// One filename that must 404, to drive the permanent-failure path.
const MISSING = "missing-404.png";
// Publication-only fixtures never change the default image suite inventory.
const mediaFixtures = new Map();
for (const name of ["workflow.webm", "workflow.mp4", "workflow.mov", "workflow.flac", "workflow.mp3", "workflow.opus", "workflow.wav", "geometry.webm", "square.png", "wide.png", "picker.webp", "picker.avif"]) {
  const bytes = await readFile(new URL(`./fixtures/media/${name}`, import.meta.url));
  const [, , promptGraph] = await metaFromBytes(bytes, name);
  mediaFixtures.set(`media/${name}`, { bytes, promptGraph });
}
const fixtureTimes = new Map([...fixtures.keys()].map((name, i) => [name, (1_900_000_000 - i) * 1000]));

// One stable per-file model, independent of enumeration/arrival order.
function fileMetadata(name) {
  if (mutableDir) {
    try {
      const s = statSync(join(mutableDir, name));
      if (s.isFile()) return { timeMs: s.mtimeMs, size: s.size };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const publishedFile = published.get(name);
  const bulk = bulkFixtureIndex(name);
  return {
    timeMs: publishedFile ? publishedFile.mtime * 1000 : fixtureTimes.get(name) ??
      (bulk !== null ? (1_800_000_000 - bulk) * 1000 : 1_700_000_000_000),
    size: (publishedFile ?? fixtures.get(name))?.bytes.length ?? (name === MISSING ? 0 : bulkSize),
  };
}

function sourceHeaders(name, type = "image/png") {
  const { timeMs, size } = fileMetadata(name);
  const ns = BigInt(Math.trunc(timeMs)) * 1_000_000n;
  return { "Content-Type": type, "Content-Length": String(size),
    "Last-Modified": new Date(timeMs).toUTCString(), ETag: `"${ns.toString(16)}-${size.toString(16)}"` };
}

// full-read order for tests that assert drain priority (dims head reads are
// excluded — they exercise the same file with a Range header)
const readOrder = [];

// aiohttp's FileResponse honors Range and answers 206; the dims pass's head
// reads exercise the real path (a server that ignores it answers 200 with
// the full body — callers accept both)
function ranged(req, bytes, headers) {
  const range = req.headers.get("range");
  const m = range && /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!m) return new Response(bytes, { headers });
  const start = Number(m[1]);
  const end = Math.min(Number(m[2]) + 1, bytes.length);
  const h = new Headers(headers);
  h.set("Content-Range", `bytes ${start}-${end - 1}/${bytes.length}`);
  h.set("Content-Length", String(end - start));
  return new Response(bytes.subarray(start, end), { status: 206, headers: h });
}

function fileNames() {
  const names = [...published.keys(), ...fixtures.keys()];
  for (let i = 0; i < bulkCount; i++) {
    names.push(bulkFixtureName(i));
  }
  names.push(MISSING);
  return names.filter((name) => !removed.has(name));
}

function fileList() {
  // Real ComfyUI suffixes each entry with " [size]"; the engine strips it.
  return fileNames().map((name) => ({ name, ...fileMetadata(name) }))
    .filter(({ name }) => !name.includes("/"))
    .sort((a, b) => b.timeMs - a.timeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name: n }) => n + " [" +
    ((published.get(n) ?? fixtures.get(n))?.bytes.length ?? (n === MISSING ? 0 : bulkSize)) + "]");
}

function history() {
  // Synthesise one history entry per fixture that carries a prompt graph.
  const out = {};
  let pid = 0;
  for (const [fname, fx] of fixtures) {
    if (!fx.promptGraph) continue;
    const id = "fixture-" + pid++;
    out[id] = {
      prompt: [2, id, fx.promptGraph],
      outputs: {
        "9": { images: [{ filename: fname, type: "output" }] },
      },
      status: { completed: true, status_str: "success", messages: [["execution_success", {}]] },
    };
  }
  return out;
}

// Explicit test-only external activity. Named output bytes are real fixture
// bytes, acquired by the production engine's ordinary GET/HEAD/range path.
const published = new Map();
const publishedInputs = new Map();
// The temp root: served only for type=temp, like ComfyUI's temp directory.
const publishedTemps = new Map();
const removed = new Set();
let terminalHistory = history();
let running = [], pending = [], logs = [], failures = {}, delays = {};
let publishRevision = 0;
let captureEnqueue = false, enqueues = [], enqueueHosts = [], assetsPlusDelete = false;
let enqueueGate = null;
let metadataBombs = new Set(), assetsHidden = new Set();
let listingRecords = { root: [], nested: [] };
const telemetryRequests = { queue: 0, history: 0, logs: 0 };
const activeLogs = new Set();
let logSequence = 0;
const historyBaselineGate = makeHistoryBaselineGate();
const sockets = new Map();
let promptData = {}, customObjectInfo = null, objectInfoByHost = {};

function publication(description) {
  if (description.fixture === "undecodable") {
    return { bytes: new TextEncoder().encode("not a decodable PNG\n"), promptGraph: null };
  }
  const fixture = description.fixture === "bulk" ? { bytes: BULK_PNG, promptGraph: null }
    : fixtures.get(description.fixture ?? "flux-basic.png") ?? mediaFixtures.get(description.fixture);
  if (!fixture) return null;
  if (description.width || description.height || description.color || description.graphPrefix || description.graph || description.lineage) {
    const width = description.width ?? new DataView(fixture.bytes.buffer, fixture.bytes.byteOffset).getUint32(16);
    const height = description.height ?? new DataView(fixture.bytes.buffer, fixture.bytes.byteOffset).getUint32(20);
    if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 3072)) return null;
    const graph = description.graph ? structuredClone(description.graph) : fixture.promptGraph ? structuredClone(fixture.promptGraph) : null;
    if (description.graphPrefix && graph) {
      for (const node of Object.values(graph)) if (node.class_type === "SaveImage") node.inputs.filename_prefix = description.graphPrefix;
    }
    return { bytes: testPng(width, height, description.color, graph, description.lineage), promptGraph: graph };
  }
  return fixture;
}

function queueRows(ids) {
  return ids.map((id, index) => {
    const data = promptData[id];
    return [index, id, data?.graph ?? {}, { client_id: data ? data.clientId : "external-fixture-client" }, data?.outputs ?? []];
  });
}

const handleRequest = async (req) => {
  const url = new URL(req.url);
  const p = url.pathname;

  if (p === "/ws") {
    const { socket, response } = Deno.upgradeWebSocket(req);
    const sid = url.searchParams.get("clientId") || crypto.randomUUID();
    socket.onopen = () => { sockets.set(sid, socket); socket.send(JSON.stringify({ type: "status", data: { sid } })); };
    socket.onclose = () => sockets.delete(sid);
    return response;
  }

  if (p === "/__test/activity" && req.method === "POST") {
    const body = await req.json();
    if (body.reset || body.releaseEnqueues || body.enqueueGate) {
      enqueueGate?.release();
      enqueueGate = null;
    }
    if (body.reset) {
      historyBaselineGate.release();
      published.clear(); terminalHistory = history();
      removed.clear(); publishedInputs.clear(); publishedTemps.clear(); publishRevision = 0;
      captureEnqueue = false; enqueues = []; enqueueHosts = []; assetsPlusDelete = false;
      metadataBombs = new Set(); assetsHidden = new Set();
      listingRecords = { root: [], nested: [] };
      telemetryRequests.queue = 0; telemetryRequests.history = 0; telemetryRequests.logs = 0; activeLogs.clear();
      running = []; pending = []; logs = []; failures = {}; delays = {};
      promptData = {}; customObjectInfo = null; objectInfoByHost = {};
    }
    if (body.running) running = [...body.running];
    if (body.prompts) promptData = structuredClone(body.prompts);
    if (body.objectInfo) customObjectInfo = body.objectInfo;
    if (body.objectInfoByHost) objectInfoByHost = structuredClone(body.objectInfoByHost);
    if (body.closeSockets) for (const socket of sockets.values()) socket.close();
    for (const message of body.messages ?? []) {
      for (const [sid, socket] of sockets) {
        if (message.sid && sid !== message.sid) continue;
        socket.send(JSON.stringify({ type: message.type, data: message.data }));
      }
    }
    if (body.pending) pending = [...body.pending];
    if (body.logs) logs = body.logs.map((entry) => ({ ...entry }));
    if (body.appendLogs) logs.push(...body.appendLogs.map((entry) => ({ ...entry })));
    if (body.clearHistory) terminalHistory = {};
    if (body.failures) failures = { ...body.failures };
    if (body.historyBaseline) historyBaselineGate.arm(body.historyBaseline);
    if (body.waitHistoryBaseline) await historyBaselineGate.entered();
    if (body.releaseHistoryBaseline) historyBaselineGate.release();
    if (body.delays) delays = { ...body.delays };
    if (body.captureEnqueue !== undefined) captureEnqueue = body.captureEnqueue;
    if (body.enqueueGate) {
      const { promise, resolve } = Promise.withResolvers();
      enqueueGate = { ...body.enqueueGate, promise, release: resolve };
    }
    if (typeof body.assetsPlusDelete === "boolean") assetsPlusDelete = body.assetsPlusDelete;
    if (body.metadataBombs) metadataBombs = new Set(body.metadataBombs);
    if (body.assetsHidden) assetsHidden = new Set(body.assetsHidden);
    if (body.listingRecords) listingRecords = structuredClone(body.listingRecords);
    for (const name of body.remove ?? []) removed.add(name);
    // Same-named resources in other roots carry their own fixture bytes.
    for (const [root, store] of [["publishInputs", publishedInputs], ["publishTemps", publishedTemps]]) for (const item of body[root] ?? []) {
      const fixture = publication(item);
      if (!fixture || !isEntryPath(item.name)) return new Response("invalid fixture resource", { status: 400 });
      store.set(item.name, { bytes: fixture.bytes, promptGraph: null, mtime: item.mtime ?? 2_000_000_000 + ++publishRevision });
    }
    for (const output of body.publish ?? []) {
      const graphError = publicationGraphError(output, await (await handleRequest(new Request(new URL("/api/object_info?stock=1", url)))).json());
      if (graphError) return new Response(graphError, { status: 400 });
      const fixture = publication(output);
      if (!fixture || !isEntryPath(output.name)) return new Response("invalid fixture output", { status: 400 });
      removed.delete(output.name);
      published.set(output.name, { ...fixture, mtime: output.mtime ?? 2_000_000_000 + ++publishRevision });
    }
    for (const job of body.finish ?? []) {
      running = running.filter((id) => id !== job.id);
      pending = pending.filter((id) => id !== job.id);
      if (job.output) {
        const fixture = publication(job);
        if (!fixture || !isEntryPath(job.output)) return new Response("invalid fixture output", { status: 400 });
        removed.delete(job.output);
        published.set(job.output, { ...fixture, mtime: job.mtime ?? 2_000_000_000 + ++publishRevision });
      }
      const outcome = job.outcome ?? "success";
      terminalHistory[job.id] = {
        prompt: [0, job.id, {}, { client_id: "external-fixture-client" }],
        outputs: job.output ? { "9": { images: [{ ...splitEntryPath(job.output), type: "output" }] } } : {},
        status: { completed: outcome === "success", status_str: outcome === "success" ? "success" : "error",
          messages: job.messages ?? [[outcome === "interrupted" ? "execution_interrupted" : outcome === "error" ? "execution_error" : "execution_success", {}]] },
      };
    }
    return Response.json({ running, pending, published: [...published.keys()] });
  }

  if (p === "/__test/telemetry" && req.method === "GET") {
    return Response.json({ requests: { ...telemetryRequests }, activeLogs: activeLogs.size });
  }

  const channel = p === "/api/queue" ? "queue" : p.startsWith("/api/history") ? "history"
    : p === "/internal/logs/raw" ? "logs"
    : p === "/api/view" && url.searchParams.get("type") === "input" ? "inputBytes"
    : p === "/internal/files/output" || p === "/api/assets_plus/output/list" ? "listing" : null;
  if (channel && req.method === "GET") {
    if (channel in telemetryRequests) telemetryRequests[channel]++;
    const log = channel === "logs" ? ++logSequence : null;
    if (log !== null) activeLogs.add(log);
    try {
      if (delays[channel]) await new Promise((resolve) => setTimeout(resolve, delays[channel]));
    } finally { if (log !== null) activeLogs.delete(log); }
    if (failures[channel]) return new Response("controlled failure", { status: failures[channel] });
  }
  if (p === "/api/queue" && req.method === "GET") return Response.json({ queue_running: queueRows(running), queue_pending: queueRows(pending) });
  if (p === "/__test/enqueues" && req.method === "GET") return Response.json(enqueues);
  // Which listening address (simulated host) received each captured prompt.
  if (p === "/__test/enqueue-hosts" && req.method === "GET") return Response.json(enqueueHosts);
  if (p === "/api/prompt" && req.method === "POST" && captureEnqueue) {
    enqueues.push(await req.json()); enqueueHosts.push(url.hostname);
    const number = enqueues.length, gate = enqueueGate;
    if (number === gate?.reject) return Response.json({ error: { message: "Controlled sibling rejection" } }, { status: 400 });
    if (gate && number > gate.after) await gate.promise;
    return Response.json({ prompt_id: `captured-${number}`, number, node_errors: {} });
  }
  if (p === "/api/upload/image" && req.method === "POST") {
    const form = await req.formData(), file = form.get("image");
    if (!file || typeof file === "string" || !isEntryPath(file.name) || file.name.includes("/")) return new Response("bad input", { status: 400 });
    if (publishedInputs.has(file.name)) return new Response("existing input", { status: 409 });
    publishedInputs.set(file.name, { bytes: new Uint8Array(await file.arrayBuffer()), promptGraph: null });
    return Response.json({ name: file.name, subfolder: "", type: "input" });
  }
  if (p === "/api/assets_plus/output/delete" && req.method === "POST" && assetsPlusDelete) {
    const body = await req.json();
    if (body.mode !== "trash" || !Array.isArray(body.relpaths) || body.relpaths.some(name => typeof name !== "string")) {
      return Response.json({ error: "trash relpaths required" }, { status: 400 });
    }
    const present = new Set(fileNames()), deleted = body.relpaths.filter(name => present.has(name));
    for (const name of deleted) removed.add(name);
    return Response.json({ removed: deleted, failed: body.relpaths.filter(name => !present.has(name)) });
  }
  if (p === "/api/assets_plus/config" && req.method === "GET") {
    return Response.json({ allowed_extensions: [".png", ".jpg", ".jpeg", ".webp"],
      recursive: true, scan_depth: null, list_limit: 200 });
  }
  if (p === "/api/assets_plus/output/list" && req.method === "GET") {
    const recursive = !["0", "false", "False"].includes(url.searchParams.get("recursive") ?? "1");
    const depth = Number(url.searchParams.get("scan_depth") ?? -1);
    const extensions = new Set((url.searchParams.get("extensions") ?? "png,jpg,jpeg,webp").split(",").map((x) => x.replace(/^\./, "").toLowerCase()));
    let items = fileNames().map((name) => ({ relpath: name, filename: name.split("/").at(-1),
      size: fileMetadata(name).size,
      mtime: Math.floor(fileMetadata(name).timeMs / 1000), type: "image", has_workflow: false,
    })).filter((item) => (recursive || !item.relpath.includes("/")) &&
      (depth < 0 || item.relpath.split("/").length - 1 <= depth) && extensions.has(item.relpath.split(".").pop().toLowerCase()));
    items.sort((a, b) => b.mtime - a.mtime || (a.relpath < b.relpath ? -1 : a.relpath > b.relpath ? 1 : 0));
    // AssetsPlus hides/searches before Image.open(), but paginates afterward.
    const query = url.searchParams.get("query") ?? url.searchParams.get("q");
    items = items.filter((item) => !assetsHidden.has(item.relpath) &&
      (!query || item.relpath.toLowerCase().includes(query.toLowerCase())));
    if (items.some((item) => metadataBombs.has(item.relpath))) {
      return Response.json({ success: false, error: "DecompressionBombError" }, { status: 500 });
    }
    const latest_mtime = items[0]?.mtime ?? 0;
    const since = url.searchParams.get("since"), cursor = url.searchParams.get("cursor");
    if (since !== null) items = items.filter((item) => item.mtime > Number(since));
    else if (cursor) {
      const split = cursor.indexOf(":"), time = Number(split < 0 ? cursor : cursor.slice(0, split));
      const name = split < 0 ? null : cursor.slice(split + 1);
      items = items.filter((item) => item.mtime < time || (name !== null && item.mtime === time && item.relpath > name));
    }
    const limit = Number(url.searchParams.get("limit") ?? 200);
    const has_more = limit !== 0 && items.length > limit;
    if (limit) items = items.slice(0, limit);
    const last = items.at(-1);
    return Response.json({ items: [...items, ...listingRecords.nested], has_more, latest_mtime, cursor: last ? `${last.mtime}:${last.relpath}` : cursor ?? "" });
  }
  if (p === "/internal/logs/raw" && req.method === "GET") return Response.json({ entries: logs, size: { cols: 80, rows: 24 } });
  if (p.startsWith("/api/history/") && req.method === "GET") {
    const id = decodeURIComponent(p.slice("/api/history/".length));
    return Response.json(terminalHistory[id] ? { [id]: terminalHistory[id] } : {});
  }

  if (p === "/api/system_stats") {
    // Only the status code is inspected (drives the online/offline dot).
    return Response.json({ system: { os: "fake" }, devices: [] });
  }

  // Declared input types (INT/FLOAT) for the fixture graph node classes —
  // the variations plugin reads these so float params at integer-looking
  // values (denoise=1, strength=1) are not mistaken for integers. Combo
  // widgets carry their option list (the variations enum sweep axes).
  if (p === "/api/object_info") {
    if (!url.searchParams.has("stock") && Object.hasOwn(objectInfoByHost, url.hostname)) return Response.json(objectInfoByHost[url.hostname]);
    if (!url.searchParams.has("stock") && customObjectInfo) return Response.json(customObjectInfo);
    const INT = ["INT", {}], FLOAT = ["FLOAT", {}];
    // the fixture graphs' loras, plus one the graphs don't use (a pick target)
    const LORAS = [["detail.safetensors", "style.safetensors", "other.safetensors"], {}];
    const SAMPLERS = [["euler", "dpmpp_2m", "uni_pc"], {}];
    // the loader combos a real host publishes — without these the fixture
    // graphs' loader fields would surface as free-text sweep rows
    const UNETS = [["flux1-dev.safetensors"], {}];
    const DTYPES = [["default", "fp8_e4m3fn", "fp8_e5m2"], {}];
    const CLIPS = [["t5xxl_fp16.safetensors", "clip_l.safetensors"], {}];
    const CLIPTYPES = [["flux", "sdxl", "sd3"], {}];
    const VAES = [["ae.safetensors"], {}];
    const SCHEDULERS = [["simple", "sgm_uniform", "karras", "exponential"], {}];
    const def = (inputs) => ({ input: { required: inputs } });
    return Response.json({
      FluxGuidance: { ...def({ conditioning: ["CONDITIONING", {}], guidance: FLOAT }), output: ["CONDITIONING"] },
      RandomNoise: { ...def({ noise_seed: INT }), output: ["NOISE"] },
      BasicScheduler: { ...def({ model: ["MODEL", {}], steps: INT, denoise: FLOAT, scheduler: SCHEDULERS }), output: ["SIGMAS"] },
      EmptyLatentImage: { ...def({ width: INT, height: INT, batch_size: INT }), output: ["LATENT"] },
      UNETLoader: { ...def({ unet_name: UNETS, weight_dtype: DTYPES }), output: ["MODEL"] },
      CLIPLoader: { input: { required: { clip_name: CLIPS, type: CLIPTYPES },
        optional: { device: [["default", "cpu"], {}] } }, output: ["CLIP"] },
      VAELoader: { ...def({ vae_name: VAES }), output: ["VAE"] },
      LoraLoader: { ...def({ model: ["MODEL", {}], clip: ["CLIP", {}], lora_name: LORAS,
        strength_model: FLOAT, strength_clip: FLOAT }), output: ["MODEL", "CLIP"] },
      LoraLoaderModelOnly: { ...def({ model: ["MODEL", {}], lora_name: LORAS, strength_model: FLOAT }), output: ["MODEL"] },
      KSamplerSelect: { ...def({ sampler_name: SAMPLERS }), output: ["SAMPLER"] },
      KSampler: { ...def({ model: ["MODEL", {}], seed: INT, steps: INT, cfg: FLOAT,
        sampler_name: SAMPLERS, scheduler: SCHEDULERS, positive: ["CONDITIONING", {}],
        negative: ["CONDITIONING", {}], latent_image: ["LATENT", {}], denoise: FLOAT }), output: ["LATENT"] },
      // the feature identifies output nodes by this flag (F4)
      SaveImage: { output_node: true, input: { required: { images: ["IMAGE", {}], filename_prefix: ["STRING", {}] },
        hidden: { prompt: "PROMPT", extra_pnginfo: "EXTRA_PNGINFO" } }, output: ["IMAGE"] },
      SaveVideo: saveVideoDeclaration(),
      SaveAudio: { output_node: true, input: { required: { audio: ["AUDIO", {}], filename_prefix: ["STRING", {}] },
        hidden: { prompt: "PROMPT", extra_pnginfo: "EXTRA_PNGINFO" } }, output: ["AUDIO"] },
      // A real host's resource pickers: the input listing as of this request,
      // with upload semantics, plus the autogrow socket template.
      LoadImage: loadImage([...FIXTURE_INPUT_IMAGES, ...publishedInputs.keys()].filter(name => !name.includes("/"))),
      LoadImageOutput: loadImageOutput(),
      BatchImagesNode: batchImagesNode(),
      // Core socket names/types follow ComfyUI nodes.py and
      // comfy_extras/nodes_custom_sampler.py; model choices come from our fixtures.
      CLIPTextEncode: { input: { required: {
        text: ["STRING", { multiline: true, dynamicPrompts: true }], clip: ["CLIP", {}],
      } }, output: ["CONDITIONING"] },
      BasicGuider: { ...def({ model: ["MODEL", {}], conditioning: ["CONDITIONING", {}] }), output: ["GUIDER"] },
      SamplerCustomAdvanced: { ...def({
        noise: ["NOISE", {}], guider: ["GUIDER", {}], sampler: ["SAMPLER", {}],
        sigmas: ["SIGMAS", {}], latent_image: ["LATENT", {}],
      }), output: ["LATENT", "LATENT"] },
      VAEDecode: { ...def({ samples: ["LATENT", {}], vae: ["VAE", {}] }), output: ["IMAGE"] },
      ControlNetLoader: { ...def({ control_net_name: [["canny.safetensors"], {}] }), output: ["CONTROL_NET"] },
      ControlNetApplyAdvanced: { input: { required: {
        positive: ["CONDITIONING", {}], negative: ["CONDITIONING", {}],
        control_net: ["CONTROL_NET", {}], image: ["IMAGE", {}],
        strength: FLOAT, start_percent: FLOAT, end_percent: FLOAT,
      }, optional: { vae: ["VAE", {}] } }, output: ["CONDITIONING", "CONDITIONING"] },
      // Custom nodes declare only the inputs and links carried by stock graphs.
      IPAdapterModelLoader: { ...def({ ipadapter_file: [["ip-plus.safetensors"], {}] }), output: ["IPADAPTER"] },
      IPAdapterAdvanced: { ...def({
        model: ["MODEL", {}], ipadapter: ["IPADAPTER", {}], image: ["IMAGE", {}],
        weight: FLOAT, start_at: FLOAT, end_at: FLOAT,
      }), output: ["MODEL"] },
      PulidFluxModelLoader: { ...def({ pulid_file: [["pulid_flux_v0.9.1.safetensors"], {}] }), output: ["PULIDFLUX"] },
      PulidFluxEvaClipLoader: { ...def({}), output: ["EVA_CLIP"] },
      PulidFluxInsightFaceLoader: { ...def({ provider: [["CUDA"], {}] }), output: ["FACEANALYSIS"] },
      ApplyPulidFlux: { ...def({
        model: ["MODEL", {}], pulid_flux: ["PULIDFLUX", {}], eva_clip: ["EVA_CLIP", {}],
        face_analysis: ["FACEANALYSIS", {}], image: ["IMAGE", {}], weight: FLOAT, start_at: FLOAT, end_at: FLOAT,
      }), output: ["MODEL"] },
      // Graphs published by browser scenarios that use the default object_info.
      SummaryNumbers: def({ a: FLOAT, b: FLOAT, c: FLOAT }),
      FilterFixture: def({ amount: FLOAT, text: ["STRING", {}], flag: ["BOOLEAN", {}], empty: ["STRING", {}] }),
      LateFilterFixture: def({ token: ["STRING", {}] }),
      NegativeMetadataToken: def({ token: ["STRING", {}] }),
    });
  }

  if (p === "/internal/files/output") {
    return Response.json([...fileList(), ...listingRecords.root]);
  }

  // the input dir: the node-referenced images the fixture graphs carry
  // (flux-controlnet's canny.png, flux-ipadapter's ref.png) — the info
  // panel's discovered-images column loads these bytes
  const INPUT_IMAGES = FIXTURE_INPUT_IMAGES;

  if (p === "/internal/files/input") {
    return Response.json([...INPUT_IMAGES, ...publishedInputs.keys()].filter((name) => !name.includes("/")).map((n) => n + " [137]"));
  }

  if (p === "/read-order") {
    return Response.json(readOrder);
  }

  if (p === "/api/view") {
    const filename = url.searchParams.get("filename") ?? "";
    const subfolder = url.searchParams.get("subfolder") ?? "";
    if (basename(filename) !== filename) return new Response("bad filename", { status: 400 });
    const name = subfolder ? `${subfolder}/${filename}` : filename;
    if (!isEntryPath(name)) return new Response("not found", { status: 404 });
    const head = req.method === "HEAD";
    if (!head && !req.headers.get("range")) readOrder.push(name);
    // aiohttp-style ETag: "<mtime_ns_hex>-<size_hex>" (the engine's stamp).
    const etag = (mtimeNs, size) => `"${mtimeNs.toString(16)}-${size.toString(16)}"`;
    // ComfyUI's /view resolves exactly one root per type; unknown types are 400
    // and no root ever falls back to another root's same-named file.
    const type = url.searchParams.get("type") ?? "output";
    if (!["input", "output", "temp"].includes(type)) return new Response("bad type", { status: 400 });
    if (type === "output" && (removed.has(name) || name === MISSING)) return new Response("not found", { status: 404 });
    const rooted = type === "input" ? publishedInputs : type === "temp" ? publishedTemps : null;
    if (rooted?.has(name)) {
      const { bytes, mtime = 0 } = rooted.get(name);
      const headers = { "Content-Type": "image/png", "Content-Length": String(bytes.length), ETag: etag(BigInt(mtime), BigInt(bytes.length)) };
      return head ? new Response(null, { headers }) : ranged(req, bytes, headers);
    }
    if (type === "temp") return new Response("not found", { status: 404 });
    // input-dir node references: served as real images (the fixture bytes
    // stand in — the info panel needs a loadable image, not specific pixels)
    if (url.searchParams.get("type") === "input" && INPUT_IMAGES.includes(name)) {
      const bytes = fixtures.get("flux-basic.png")?.bytes;
      if (bytes) {
        if (head) {
          return new Response(null, {
            headers: {
              "Content-Type": "image/png",
              "Content-Length": String(bytes.length),
              ETag: etag(0n, BigInt(bytes.length)),
            },
          });
        }
        return ranged(req, bytes, {
          "Content-Type": "image/png",
          ETag: etag(0n, BigInt(bytes.length)),
        });
      }
    }
    if (type === "input") return new Response("not found", { status: 404 });
    if (mutableDir) {
      let st = null;
      try {
        st = statSync(join(mutableDir, name), { bigint: true });
      } catch { /* not the mutable file */ }
      if (st?.isFile()) {
        const bytes = head ? null : await readFile(join(mutableDir, name));
        return new Response(bytes, {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(st.size),
            ETag: etag(st.mtimeNs, st.size),
            "Last-Modified": new Date(Number(st.mtimeNs / 1000000n)).toUTCString(),
          },
        });
      }
    }
    if (fixtures.has(name) || published.has(name)) {
      const bytes = (published.get(name) ?? fixtures.get(name)).bytes;
      // Real ComfyUI serves SVG (and sometimes everything) as octet-stream.
      const type = name.endsWith(".svg") ? "application/octet-stream" : EXT_MIME[mediaExtension(name)] ?? "application/octet-stream";
      if (head) {
        return new Response(null, {
          headers: {
            "Content-Type": type,
            "Content-Length": String(bytes.length),
            ...sourceHeaders(name, type),
          },
        });
      }
      return ranged(req, bytes, {
        "Content-Type": type,
        ...sourceHeaders(name, type),
      });
    }
    if (bulkFixtureIndex(name) !== null) {
      if (head) {
        return new Response(null, {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(bulkSize),
            ...sourceHeaders(name),
          },
        });
      }
      return ranged(req, bulkBytes(name), {
        "Content-Type": "image/png",
          ...sourceHeaders(name),
      });
    }
    return new Response("not found", { status: 404 });
  }

  if (p === "/api/history" && req.method === "GET") {
    await historyBaselineGate.hold(url);
    const limit = url.searchParams.has("max_items") ? Number(url.searchParams.get("max_items")) : undefined;
    const entries = Object.entries(terminalHistory);
    return Response.json(Object.fromEntries(limit === undefined ? entries : entries.slice(-limit)));
  }

  return new Response("not found", { status: 404 });
};

// Separate loopback identities exercise address-scoped catalogues and startup
// behavior. Bind each explicitly rather than exposing a wildcard listener.
export const server = Deno.serve({ port, hostname: "127.0.0.1" }, handleRequest);
export const servers = [server, ...["127.0.0.2", "127.0.0.3", "127.0.0.4"].map(hostname =>
  Deno.serve({ port: server.addr.port, hostname }, handleRequest))];

console.log(
  `fake-comfy on :${port} — ${fixtures.size} fixtures, ${bulkCount} bulk, ` +
    "history entries derived from embedded graphs",
);
