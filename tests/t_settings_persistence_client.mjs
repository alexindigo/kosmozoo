import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { createRoot } from "solid-js";
import { api } from "../client/js/api.mjs";
import { makeAppStore } from "../client-solid/store/app-store.js";
import { makeSettingsPersistence, makeDebouncedSettings, makeEditGeneration, mutationFailure, requestConfirmedSetting } from "../client-solid/store/settings-persistence.js";
import { makeInputPolicy } from "../client-solid/store/input-policy.js";
import { clientInventory } from "./helpers/client-inventory.mjs";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 60; i++) await Promise.resolve(); }
function rig() {
  const calls = [], reports = [], cleared = [];
  const owner = makeSettingsPersistence({
    save(ns, fields) { const held = deferred(); calls.push({ ns, fields, ...held }); return held.promise; },
    report(message) { reports.push(message); return reports.length; }, clear(slot) { cleared.push(slot); },
  });
  return { owner, calls, reports, cleared };
}
const presentation = { label: "Example" };

Deno.test("confirmed input: restore the displayed confirmed value before dispatching desired intent", async () => {
  const held = deferred(), events = []; let checked = false;
  const result = requestConfirmedSetting(checked, () => { checked = true; events.push("restore"); }, value => {
    assertEquals(checked, true); assertEquals(value, false); events.push("request"); return held.promise;
  });
  assertStrictEquals(result, held.promise); assertEquals(events, ["restore", "request"]);
  held.resolve({ ok: false }); assertEquals((await result).ok, false); assertEquals(checked, true);
});

Deno.test("settings owner: serial namespace admission, snapshots and revision-owned acknowledgement", async () => {
  const r = rig(); r.owner.seed("ui", { a: 0, b: 0 });
  assertEquals(r.owner.keys("ui"), ["a", "b"]);
  const fields = { a: { scale: 1 }, b: 1 };
  const first = r.owner.patch("ui", fields, presentation);
  fields.a.scale = 9;
  await flush();
  const second = r.owner.patch("ui", { a: { scale: 2 } }, presentation);
  const independent = r.owner.patch("keys", { binding: "x" }, presentation);
  await flush(); assertEquals(r.calls.map(c => c.ns), ["ui", "keys"]);
  assertEquals(r.calls[0].fields.a.scale, 1);
  r.calls[0].resolve({ a: { scale: 1 }, b: 1, unrelated: "must not project" });
  const result = await first; await flush();
  assertEquals(result.current, ["b"]); assert(result.stale);
  assertEquals(r.owner.field("ui", "a").desired, { scale: 2 });
  assert(r.owner.field("ui", "a").pending);
  assertEquals(r.owner.field("ui", "a").confirmed, { scale: 1 });
  r.calls[2].resolve({}); r.calls[1].resolve({}); await Promise.all([second, independent]);
  assertEquals(r.owner.field("ui", "a").confirmed, { scale: 2 });
  assertEquals(r.owner.field("ui", "a").pending, false);
  const snapshot = r.owner.field("ui", "a"); snapshot.desired.scale = 999;
  assertEquals(r.owner.field("ui", "a").desired.scale, 2);
});

Deno.test("settings owner: original failure, single report, multi-field recovery clears only owned status", async () => {
  const r = rig(), error = Object.assign(Error("disk unavailable"), { status: 503, detail: "read only" });
  const first = r.owner.patch("ui", { a: 1, b: 1 }, presentation);
  await flush(); r.calls[0].reject(error);
  const failed = await first;
  assertStrictEquals(failed.error, error); assertEquals(failed.error.status, 503);
  assertStrictEquals(r.owner.field("ui", "a").failed.error, error);
  assert(r.reports[0].includes("not saved: disk unavailable")); assertEquals(r.reports.length, 1);
  const retryA = r.owner.patch("ui", { a: 2 }, presentation); await flush();
  r.calls[1].resolve({}); await retryA; assertEquals(r.cleared, []);
  const retryB = r.owner.patch("ui", { b: 2 }, presentation); await flush();
  r.calls[2].resolve({}); await retryB; assertEquals(r.cleared, [failed.slot]);
  assertEquals(r.owner.field("ui", "a").failed, null);
});

Deno.test("settings owner: failed old write cannot retire newer pending choice and queue recovers", async () => {
  const r = rig(); const first = r.owner.patch("ui", { a: 1 }, presentation); await flush();
  const second = r.owner.patch("ui", { a: 2 }, presentation);
  r.calls[0].reject(Error("offline")); await first; await flush();
  assert(r.owner.field("ui", "a").pending); assertEquals(r.owner.field("ui", "a").desired, 2);
  r.calls[1].resolve({}); await second;
  assertEquals(r.cleared, [1]); assertEquals(r.owner.field("ui", "a").confirmed, 2);
});

Deno.test("settings owner: disposal fences late callbacks and queued effects without false confirmation", async () => {
  const r = rig(); const first = r.owner.patch("ui", { a: 1 }, presentation); await flush();
  const queued = r.owner.patch("ui", { a: 2 }, presentation);
  r.owner.dispose(); r.calls[0].reject(Error("late"));
  assert((await first).stale); assert((await queued).stale);
  assertEquals(r.calls.length, 1); assertEquals(r.reports, []);
  assertEquals(r.owner.field("ui", "a").confirmed, undefined);
  assert((await r.owner.patch("ui", { a: 3 }, presentation)).stale);
});

Deno.test("view persistence: failed dirty fields retry and old acknowledgement cannot consume unflushed edit", async () => {
  const r = rig(), timers = new Map(); let timerId = 0;
  const views = makeDebouncedSettings({ save: fields => r.owner.patch("views", fields, presentation),
    schedule(fn) { timers.set(++timerId, fn); return timerId; }, cancel(id) { timers.delete(id); } });
  views.set("crop", { s: 2 }); const first = views.flush(); await flush();
  r.calls[0].reject(Error("offline")); await first; assertEquals(views.pending(), ["crop"]);
  views.set("other", { s: 3 }); const retry = views.flush(); await flush();
  assertEquals(r.calls[1].fields, { crop: { s: 2 }, other: { s: 3 } });
  views.set("crop", { s: 4 });
  r.calls[1].resolve({}); await retry; assertEquals(views.pending(), ["crop"]);
  const latest = views.flush(); await flush(); r.calls[2].resolve({}); await latest;
  assertEquals(views.pending(), []);
  views.set("crop", { s: 5 }); views.dispose(); assertEquals(timers.size, 0);
  assert((await views.flush()).stale);
});

Deno.test("mutation failures: error identity and input observer share one presentation", async () => {
  const r = rig(), error = Object.assign(Error("source conflict"), { status: 409 });
  const direct = mutationFailure(error, { label: "Source demo add", retained: false }, message => message);
  assertStrictEquals(direct.error, error); assert(direct.slot.includes("Previous confirmed value retained"));
  const handle = { invoke: () => r.owner.patch("files", { prefix: false }, presentation) };
  const policy = makeInputPolicy({ handles: handle, onError: () => { throw Error("duplicate report"); } });
  policy.invoke("mouse", {}); await flush(); r.calls[0].reject(error); await flush();
  policy.invoke("keyboard", {}); await flush(); r.calls[1].reject(error); await flush();
  assertEquals(r.reports.length, 2, "one chip per physical mutation across input origins");
});

Deno.test("key edit generation: newer intents and lifetime retire captured read authority", () => {
  let live = true; const edits = makeEditGeneration(() => live), first = edits.next();
  assert(edits.current(first)); const second = edits.next(); assert(!edits.current(first));
  assert(edits.current(second)); live = false; assert(!edits.current(second));
});

async function withStore(run) {
  const original = { ...api }, location = globalThis.location, history = globalThis.history;
  let cleanup, reads = 0;
  globalThis.location = { pathname: "/", search: "", hash: "#h" };
  globalThis.history = { state: null, replaceState() {}, pushState() {} };
  api.collections = async () => { reads++; return { h: { address: "h:80", kind: "comfy", online: true,
    capabilities: { list: true, read: true, add: true, delete: "trash", rename: false, subfolders: { supported: false, reason: "fixture" } } } }; };
  api.inventory = async () => clientInventory([]);
  api.runtime = async () => ({ app: { version: "0.4.0" } });
  api.settings = async () => ({}); api.setSettings = async () => ({});
  api.nodes = async () => ({}); api.prefetch = async () => ({});
  api.meta = async () => ({ changed: false, pending: 0 }); api.want = async () => ({ pending: 0 });
  const store = createRoot(dispose => { cleanup = dispose; return makeAppStore({ subscribeSources: null, storage: null }); });
  try { await store.actions.boot(); await flush(); await run(store, () => reads); }
  finally {
    store.dispose(); cleanup(); Object.assign(api, original);
    if (location === undefined) delete globalThis.location; else globalThis.location = location;
    if (history === undefined) delete globalThis.history; else globalThis.history = history;
  }
}
function bind(store, id = "test.binding", key = "x") {
  store.actions.keys.register({ id, key, command: "menu.toggle" });
}
function capture(store, id, key) { store.actions.keys.startCapture(id); return store.actions.keys.captureEvent({ key }); }

Deno.test("store settings: preference families retain local choices and delete policy waits for acknowledgement", () => withStore(async (s, reads) => {
  const error = Object.assign(Error("fixture rejection"), { status: 503, detail: "not committed" });
  api.setSettings = async () => { throw error; };
  const cases = [
    [() => s.actions.menu.nextImage("older"), () => s.state.ui.nextImage, "older"],
    [() => s.actions.menu.sourcePrefix(false), () => s.state.filePrefs.sourcePrefix, false],
    [() => s.actions.judgments.setDownvoteHides(false), () => s.state.judgmentPrefs.downvoteHides, false],
    [() => s.actions.ui.info.split.set(0.4), () => s.ui.info.split, 0.4],
    [() => s.actions.anchors.setPaneWidth(420), () => s.state.anchorPaneWidth(), 420],
  ];
  for (const [change, read, expected] of cases) {
    const count = s.state.chips.length, result = await change();
    assertStrictEquals(result.error, error); assertEquals(read(), expected);
    assertEquals(s.state.chips.length, count + 1);
  }
  const before = reads(), result = await s.actions.menu.deleteAssetsPlus(false);
  assertStrictEquals(result.error, error); assertEquals(s.state.deletePrefs.useAssetsPlus, true); assertEquals(reads(), before);
  const held = deferred(); api.setSettings = () => held.promise;
  const pending = s.actions.menu.deleteAssetsPlus(false); await flush();
  assertEquals(s.state.deletePrefs.useAssetsPlus, true);
  held.resolve({ useAssetsPlus: false }); assert((await pending).ok);
  assertEquals(s.state.deletePrefs.useAssetsPlus, false);
}));

Deno.test("store sources: rejected add/remove/attributes keep membership and original errors", () => withStore(async s => {
  const error = Object.assign(Error("source rejected"), { status: 409 });
  api.addCollection = api.removeCollection = api.patchCollection = async () => { throw error; };
  for (const change of [() => s.actions.hosts.add("new", "new:80"), () => s.actions.hosts.remove("h"), () => s.actions.hosts.patch("h", { pinned: true })]) {
    const count = s.state.chips.length, result = await change();
    assertEquals(result.ok, false); assertStrictEquals(result.error, error);
    assertEquals(Object.keys(s.state.hosts), ["h"]); assertEquals(s.state.chips.length, count + 1);
    assert(s.state.chips.at(-1).msg.includes("source rejected"));
  }
}));

Deno.test("store keys: failed reset read retains bindings; held read cannot overwrite a newer rebind", () => withStore(async s => {
  bind(s); await capture(s, "test.binding", "y");
  const error = Object.assign(Error("read failed"), { status: 502 });
  api.settings = async () => { throw error; };
  const failure = await s.actions.keys.resetAll();
  assertStrictEquals(failure.error, error); assertEquals(s.state.bindings()[0].key, "y");
  const read = deferred(), writes = [];
  api.settings = () => read.promise; api.setSettings = async (ns, fields) => { writes.push(fields); return {}; };
  const reset = s.actions.keys.resetAll();
  await capture(s, "test.binding", "z");
  read.resolve({ "test.binding": "y" });
  assert((await reset).stale); assertEquals(writes, [{ "test.binding": "z" }]);
  assertEquals(s.state.bindings()[0].key, "z");
  assert(!s.state.chips.some(c => c.msg === "keys reset to defaults"));
  api.settings = async () => ({ "test.binding": "z", "other.binding": "q" });
  assert((await s.actions.keys.resetAll()).ok);
  assertEquals(writes.at(-1), { "test.binding": null, "other.binding": null });
  assertEquals(s.state.bindings()[0].key, "x");
  assert(!s.state.chips.some(c => c.msg.includes("read failed")));
}));

Deno.test("store keys: held save success cannot announce a newer edit saved; failure keeps selected binding", () => withStore(async s => {
  bind(s); const first = deferred(), second = deferred(); let calls = 0;
  api.setSettings = () => (++calls === 1 ? first.promise : second.promise);
  const old = capture(s, "test.binding", "y"); await flush();
  const latest = capture(s, "test.binding", "z");
  first.resolve({}); await old; await flush();
  assert(!s.state.chips.some(c => c.kind === "info" && c.msg.includes(" -> ")));
  const error = Error("write rejected"); second.reject(error);
  assertStrictEquals((await latest).error, error); assertEquals(s.state.bindings()[0].key, "z");
  assert(!s.state.chips.some(c => c.kind === "info" && c.msg.includes(" -> ")));
}));

Deno.test("store keys: disposal retires a pending reset read without a write", () => withStore(async s => {
  bind(s); const read = deferred(); let writes = 0;
  api.settings = () => read.promise; api.setSettings = async () => { writes++; return {}; };
  const reset = s.actions.keys.resetAll(); s.dispose(); read.resolve({ "test.binding": "y" });
  assert((await reset).stale); assertEquals(writes, 0); assertEquals(s.state.bindings()[0].key, "x");
}));

Deno.test("store keys: resetAll clears a queued override even when it equals the default", () => withStore(async s => {
  bind(s); const held = deferred(), writes = [];
  api.setSettings = (ns, fields) => { writes.push(fields); return writes.length === 1 ? held.promise : Promise.resolve({}); };
  const captureDefault = capture(s, "test.binding", "x"); await flush();
  api.settings = async () => ({});
  const reset = s.actions.keys.resetAll(); await flush();
  held.resolve({}); await captureDefault; assert((await reset).ok);
  assertEquals(writes, [{ "test.binding": "x" }, { "test.binding": null }]);
}));

Deno.test("store keys: a newer single reset fences an older reset read", () => withStore(async s => {
  bind(s); const read = deferred(), writes = [];
  api.settings = () => read.promise;
  api.setSettings = async (ns, fields) => { writes.push(fields); return {}; };
  const old = s.actions.keys.resetAll(); await s.actions.keys.resetOne("test.binding");
  read.resolve({ "other.binding": "q" }); assert((await old).stale);
  assertEquals(writes, [{ "test.binding": null }]);
}));

Deno.test("store navigation: failed source memory does not cancel navigation; same-source selection retries", () => withStore(async s => {
  let writes = 0; const error = Error("memory failed");
  api.setSettings = async () => { writes++; if (writes === 1) throw error; return {}; };
  await s.actions.hosts.select("h", { force: true }); await flush();
  assertEquals(s.state.host(), "h"); assertEquals(s.state.inventory.loading, false);
  assert(s.state.chips.some(chip => chip.msg.includes("Selected source memory not saved")));
  await s.actions.hosts.select("h"); await flush();
  assertEquals(writes, 2); assert(!s.state.chips.some(chip => chip.msg.includes("Selected source memory not saved")));
}));

Deno.test("store views: retained local crop reaches the debounced persistence failure channel", () => withStore(async s => {
  const admitted = deferred(), error = Error("crop save rejected");
  api.setSettings = async (ns, fields) => { admitted.resolve({ ns, fields }); throw error; };
  const crop = { version: 2, s: 2, cx: 0.2, cy: 0.7, fh: false, fv: false, rot: 0 };
  s.actions.views.set("h:image.png", crop);
  assertEquals(s.state.views["h:image.png"], crop);
  assertEquals(await admitted.promise, { ns: "core.views", fields: { "h:image.png": crop } });
  await flush(); assert(s.state.chips.some(chip => chip.msg.includes("Image views not saved")));
  assertEquals(s.state.views["h:image.png"], crop);
}));
