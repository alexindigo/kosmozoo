import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
import { makeHistoryClient } from "../client-solid/features/variations/history-client.js";
import { cataloguePresentation, conflictReason } from "../client-solid/features/variations/field-filter.js";
import { runStatus } from "../client-solid/features/variations/run-status.js";
import { permutationPlan, generatePermutations, automaticNaming, reproducesOriginal } from "../src/features/variations/shared.mjs";
import { editorRig } from "./helpers/variation-editor.mjs";
import { preparedRun, targetEffectCounts } from "./helpers/variation-history-stream.mjs";
const conflictMessage = names => `image.png: ${names.length} destination conflicts block Run on other: ${names.join(", ")}. Choose available values below or another destination.`;
const catalogueFailure = cause => `Could not read image.png's workflow for other: ${cause}. Your edits are kept. Retry the check or choose a reachable destination.`;

function rig(changed) {
  const base = editorRig(); base.editor.dispose();
  const origin = base.context.origin, other = { ...origin, source: "other", address: "other:8188", incarnation: "other-incarnation" };
  const current = { [origin.source]: origin, other };
  const editor = makeVariationEditor({ targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin }], destination: other,
    services: base.services, currentOrigin: host => current[host], changed });
  const install = conflicts => editor.installCatalogue({ ...base.catalogue, destination: { origin: other, missing: [], conflicts } });
  return { ...base, editor, origin, other, current, install };
}

Deno.test("run on: the destination catalogue gates preview and Run until it is inspected", async () => {
  const r = rig();
  r.editor.installCatalogue(r.catalogue);
  assertEquals(r.editor.preview().status, "reading", "the target catalogue alone is not the destination's view");
  assertEquals((await r.editor.run()).status, "invalid");
  r.install({});
  assertEquals(r.editor.preview().status, "ready");
  assert(r.editor.setDestination(r.origin)); assertEquals(r.editor.preview().status, "reading");
  r.install({ "choice.value": { kind: "node", type: "Choice" } });
  assertEquals(r.editor.preview().status, "failed", "a mismatched reply reaching the current install boundary cannot install or leave an endless wait");
  assert(r.editor.preview().message.includes("not selected fake"));
  r.editor.installCatalogue({ ...r.catalogue, destination: { origin: r.origin, missing: [], conflicts: {} } });
  assertEquals(r.editor.preview().status, "ready");
  assertEquals(r.editor.destination(), r.origin);
  r.editor.dispose();
});

Deno.test("run on: value conflicts are red until resolved; node conflicts block", async () => {
  const r = rig();
  r.install({ "choice.value": { kind: "value", current: "first", choices: ["second", "third"], suggestions: ["second"] },
    "text.text": { kind: "node", type: "Text" } });
  const rows = Object.fromEntries(r.editor.catalogue().map(row => [row.id, row]));
  assertEquals(rows["choice.value"].conflict.host, "other");
  assertEquals(cataloguePresentation(r.editor.catalogue())[0].name, "Conflicts");
  assertEquals(r.editor.preview().status, "conflict");
  assertEquals(r.editor.preview().message, conflictMessage(["Choice #choice \u00b7 value", "Text #text \u00b7 text"]));
  assertEquals((await r.editor.run()).status, "invalid"); assertEquals(r.requests.length, 0);
  assertEquals(r.editor.resolveConflict("choice.value", "missing"), false, "only declared destination choices");
  assert(r.editor.resolveConflict("choice.value", "second"));
  assertEquals(r.editor.rows("enums")["choice.value"].picks, ["second"]);
  assertEquals(r.editor.rows("enums")["choice.value"].conflict, null);
  assertEquals(r.editor.preview().message, conflictMessage(["Text #text \u00b7 text"]));
  assertEquals(r.editor.resolveConflict("text.text", "x"), false);
  r.editor.dispose();
});

Deno.test("run on: Auto resolve applies the first suggestion for each eligible conflict in one edit", () => {
  let publications = 0;
  const pending = rig(() => publications++), manual = rig();
  const install = r => r.editor.installCatalogue({ ...r.catalogue,
    parameters: [...r.catalogue.parameters, { id: "typed.value", key: "value", type: "Typed", nodeIds: ["typed"],
      valueKind: "boolean", currentValue: true, schema: { status: "known", type: "COMBO", options: [true, false] } }],
    destination: { origin: r.other, missing: [], conflicts: {
      "choice.value": { kind: "value", current: "first", choices: ["second", "third"], suggestions: ["third", "second"] },
      "typed.value": { kind: "value", current: true, choices: [false], suggestions: [false] },
      "submit.text": { kind: "value", current: "other", choices: ["unmatched"], suggestions: [] },
      "text.text": { kind: "node", type: "Text" },
    } } });
  const e = pending.editor;
  assertEquals(e.destinationConflictStatus().canAutoResolve, false);
  install(pending); install(manual);
  assert(e.destinationConflictStatus().canAutoResolve);
  const before = e.destinationConflictStatus().message;
  assertEquals(runStatus({ preview: e.preview(), destinationConflict: e.destinationConflictStatus() }).items
    .filter(item => item.text === before).length, 1);
  const revision = e.revision(), published = publications;
  assert(e.autoResolveConflicts());
  assertEquals(e.revision(), revision + 1);
  assertEquals(publications, published + 1);
  assertEquals(e.rows("enums")["choice.value"].picks, ["third"]);
  assertEquals(e.rows("candidates")["typed.value"].candidates, ["false"]);
  assert(manual.editor.resolveConflict("choice.value", "third"));
  assert(manual.editor.resolveConflict("typed.value", false));
  assertEquals(e.rows("enums"), manual.editor.rows("enums"));
  assertEquals(e.rows("candidates"), manual.editor.rows("candidates"));
  const remaining = conflictMessage(["Text #text \u00b7 text", "Text #submit \u00b7 text"]);
  assertEquals(e.destinationConflictStatus(), { canAutoResolve: false, message: remaining });
  assertEquals(e.preview().message, remaining);
  assertEquals(runStatus({ preview: { status: "invalid", message: "Other recipe error" }, destinationConflict: e.destinationConflictStatus() })
    .items.map(item => item.text), [remaining, "Other recipe error"]);
  assertEquals(e.autoResolveConflicts(), false);
  assertEquals(e.revision(), revision + 1);
  assertEquals(publications, published + 1);
  e.dispose(); manual.editor.dispose();
});

Deno.test("run on: Auto resolve skips models without counterparts and keeps their manual choices and Run gate", async () => {
  const r = rig(), e = r.editor;
  const former = "synthetic-model-fp8.ckpt", equivalent = "synthetic-model-bf16.ckpt", turbo = "synthetic-model-turbo.ckpt";
  const model = (id, currentValue, options) => ({ id, key: "model", type: "Loader", nodeIds: [id.split(".")[0]],
    valueKind: "string", currentValue, schema: { status: "known", type: "COMBO", options } });
  const parameters = r.catalogue.parameters.map(parameter => parameter.id === "choice.value"
    ? { ...parameter, schema: { status: "known", type: "COMBO", options: ["second", "third"] } } : parameter);
  e.installCatalogue({ ...r.catalogue, parameters: [...parameters,
    model("first.model", former, [equivalent, turbo]), model("second.model", former, [turbo])],
    destination: { origin: r.other, missing: [], conflicts: {
      "first.model": { kind: "value", model: true, current: former, choices: [turbo, equivalent],
        suggestions: [{ value: equivalent, counterpart: true }, { value: turbo, counterpart: false }] },
      "second.model": { kind: "value", model: true, current: former, choices: [turbo], suggestions: [{ value: turbo, counterpart: false }] },
      "choice.value": { kind: "value", current: "first", choices: ["second", "third"], suggestions: ["third", "second"] },
    } } });
  assert(e.destinationConflictStatus().canAutoResolve);
  const before = e.revision();
  assert(e.autoResolveConflicts());
  assertEquals(e.revision(), before + 1);
  const rows = e.rows("enums");
  assertEquals(rows["first.model"].picks, [equivalent]);
  assertEquals(rows["first.model"].conflict, null);
  assertEquals(rows["choice.value"].picks, ["third"]);
  assertEquals(rows["second.model"].enabled, false);
  assertEquals(rows["second.model"].picks, [former]);
  const conflict = e.catalogue().find(row => row.id === "second.model").conflict;
  const reason = conflictReason(conflict);
  assertEquals(reason.text, "No equivalent model on other, choose one");
  assertEquals(reason.hint, `image.png, Loader #second · model: value "${former}" is not available on other; 1 available values are declared there. Choose an available value, install the required resource, or select another destination.`);
  assertEquals(conflict.suggestions, [{ value: turbo, counterpart: false }]);
  const remaining = e.destinationConflictStatus();
  assertEquals(remaining.canAutoResolve, false);
  assert(remaining.message.includes("1 destination conflict"));
  assertEquals(runStatus({ preview: e.preview(), destinationConflict: remaining }).items.map(item => item.text), [remaining.message]);
  assertEquals(e.autoResolveConflicts(), false);
  assertEquals((await e.run()).status, "invalid");
  assertEquals(r.requests.length, 0);
  assert(e.resolveConflict("second.model", turbo));
  assertEquals(e.destinationConflictStatus().message, "");
  assertEquals(e.preview().status, "ready", e.preview().message);
  e.dispose();
});

Deno.test("run on: the issued ticket captures the destination and history binds preparation and dispatch to it", async () => {
  const r = rig(); r.install({});
  let begun, prepareArgs; const bindings = [];
  const history = makeHistoryClient({ api: { historyBegin: body => { begun = body; },
    historyPrepare(...args) { prepareArgs = args; return preparedRun(args[0], 1, 1); },
    historyRun(id, index, binding) {
      bindings.push(binding);
      return { id, targetIndex: index, manifestDigest: binding.manifestDigest, requestId: crypto.randomUUID(),
        state: "rejected", planHash: null, effectCounts: targetEffectCounts(0, 1) };
    } } });
  const ticket = { runId: crypto.randomUUID(), targets: [{ id: "fake:image.png", host: "fake", filename: "image.png", origin: r.origin }], snapshot: { numeric: {}, images: {}, enums: {}, texts: {}, candidates: {}, naming: {} }, destination: r.other };
  const prepared = await history.capture(ticket, new Map(), () => {});
  assertEquals(begun.destination, r.other);
  assertEquals(prepareArgs, [ticket.runId, r.origin.source, r.other.source]);
  const result = await history.stream(ticket, prepared, new Map(), () => false, () => { throw new Error("unexpected early finish"); });
  assertEquals(bindings, [{ destination: r.other, manifestDigest: prepared.manifestDigest }]);
  assertEquals(result[0].data.state, "rejected");
  await history.dispose(); r.editor.dispose();
});

Deno.test("run on: the host is a compared parameter; the unchanged tuple is new on another host", () => {
  const ranges = { "n.steps": { enabled: true, min: 19, max: 21, increment: 1 } }, current = { "n.steps": 20 };
  assertEquals([reproducesOriginal("a", "a"), reproducesOriginal("a", null), reproducesOriginal("a", "b")], [true, true, false]);
  assertEquals([permutationPlan(ranges, current).total, permutationPlan(ranges, current).excluded], [2, 1]);
  const elsewhere = permutationPlan(ranges, current, {}, { sameHost: false });
  assertEquals([elsewhere.total, elsewhere.excluded], [3, 0]);
  assertEquals(generatePermutations(ranges, current, {}, { sameHost: false }).map(p => p["n.steps"]), [19, 20, 21]);
  const only = { "n.pick": { enabled: true, values: ["x"] } };
  assertEquals(generatePermutations({}, { "n.pick": "x" }, only), []);
  assertEquals(generatePermutations({}, { "n.pick": "x" }, only, { sameHost: false }), [{ "n.pick": "x" }]);
  assertEquals(automaticNaming({}, { "n.pick": "x" }, { "n.pick": { enabled: true, values: ["x", "y"] } }, { sameHost: false }).ids, ["n.pick"]);
  assertEquals(permutationPlan({}, current, {}, { sameHost: false }).total, 1, "destination alone is a parameter");
  assertEquals(generatePermutations({}, current, {}, { sameHost: false }), [{}], "the identity tuple invents no parameter assignments");
  assertEquals(generatePermutations({}, current), []);
  assertEquals(automaticNaming({}, current, {}, { sameHost: false }), { ids: [], suffix: "" });
  assertEquals(permutationPlan({ "n.steps": { enabled: false } }, current, {}, { sameHost: false }).total, 1);
  assertEquals(generatePermutations({ "n.steps": { enabled: true, min: 2, max: 1, increment: 1 } }, current, {}, { sameHost: false }), [], "an empty range is not the identity tuple");
  assertThrows(() => permutationPlan({}, current, { "n.pick": { enabled: true, values: [] } }, { sameHost: false }));
  assertThrows(() => permutationPlan({}, current, { "n.pick": { enabled: true } }, { sameHost: false }));
});

Deno.test("run on: every graph parameter off previews one unchanged graph elsewhere and zero on its own host", () => {
  const r = rig(); r.install({});
  assertEquals([r.editor.preview().n, r.editor.preview().excluded], [1, 0]);
  assertEquals(r.editor.preview().axes, [], "no fabricated graph axis");
  assert(r.editor.setDestination(r.origin));
  r.editor.installCatalogue({ ...r.catalogue, destination: { origin: r.origin, missing: [], conflicts: {} } });
  assertEquals(r.editor.preview().n, 0);
  r.editor.dispose();
});

Deno.test("run on: unchecked inputs inform without becoming conflicts and retire with their destination", () => {
  const r = rig();
  r.editor.installCatalogue({ ...r.catalogue, destination: { origin: r.other, missing: [], conflicts: {}, unchecked: ["text.text"] } });
  assertEquals(r.editor.preview().status, "ready");
  assertEquals(r.editor.preview().unchecked, ["text.text"]);
  assertEquals(r.editor.preview().uncheckedMessage, "image.png: 1 recorded inputs (Text #text \u00b7 text) are unchecked on other; they have no usable declarations. ComfyUI will validate them at submission. Inspect or change these inputs, or use another destination; Run can attempt them but ComfyUI may reject them.");
  assertEquals(r.editor.preview().message, "");
  r.editor.installCatalogue({ ...r.catalogue, destination: { origin: r.other, missing: [], conflicts: { "choice.value": { kind: "value", current: "first", choices: ["second"], suggestions: [] } }, unchecked: ["text.text"] } });
  assertEquals(r.editor.preview().status, "conflict");
  assertEquals(r.editor.preview().message, conflictMessage(["Choice #choice \u00b7 value"]));
  assert(r.editor.preview().uncheckedMessage.startsWith("image.png: 1 recorded inputs"));
  assert(r.editor.setDestination(r.origin));
  assertEquals(r.editor.preview().uncheckedMessage, undefined, "pending destinations cannot inherit old review facts");
  r.editor.installCatalogue({ ...r.catalogue, destination: { origin: r.origin, missing: [], conflicts: {}, unchecked: [] } });
  assertEquals(r.editor.preview().uncheckedMessage, "");
  r.editor.dispose();
});

Deno.test("run on: picking only the current value is one variation on another host, none on its own", () => {
  const r = rig(); r.install({});
  r.editor.setEnabled("choice.value", true); r.editor.edit("enums", "choice.value", "picks", ["first"]);
  assertEquals([r.editor.preview().n, r.editor.preview().excluded], [1, 0]);
  assert(r.editor.setDestination(r.origin));
  r.editor.installCatalogue({ ...r.catalogue, destination: { origin: r.origin, missing: [], conflicts: {} } });
  assertEquals([r.editor.preview().n, r.editor.preview().excluded], [0, 1]);
  r.editor.dispose();
});

Deno.test("run on: a failed catalogue request says so, sends nothing and can be retried", async () => {
  const r = rig();
  r.editor.catalogueFailure(new Error("HTTP 502"));
  assertEquals([r.editor.preview().status, r.editor.preview().message], ["failed", catalogueFailure("HTTP 502")]);
  assertEquals((await r.editor.run()).status, "invalid"); assertEquals(r.requests.length, 0);
  assert(r.editor.result().text.endsWith("Nothing was sent."));
  assert(r.editor.retryCatalogue());
  assertEquals(r.editor.result(), null, "a retry clears the blocked Run's message");
  assertEquals(r.editor.preview().status, "reading", "back to checking the same host");
  assertEquals(r.editor.retryCatalogue(), false, "only after a failure");
  r.install({});
  assertEquals(r.editor.preview().status, "ready");
  r.editor.catalogueFailure(Object.assign(new Error("GET /api/features/variations/probe/x: 502 \u2014 object_info timed out"), { status: 502, detail: "object_info timed out" }));
  assertEquals(r.editor.preview().message, catalogueFailure("object_info timed out"), "the server's reason, not the request path");
  r.editor.catalogueFailure(Object.assign(new Error("GET /x: 504"), { status: 504, detail: "" }));
  assertEquals(r.editor.preview().message, catalogueFailure("HTTP 504"));
  r.editor.dispose();
});
