import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { createSignal } from "solid-js";
import { makeSourceBrowse, SOURCE_BROWSE_KEY } from "../client-solid/store/source-browse.js";
import { makeAppStore } from "../client-solid/store/app-store.js";
import { makeProgrammaticMotion } from "../client-solid/store/programmatic-motion.js";
import * as motionPolicy from "../client-solid/store/programmatic-motion.js";
import { api } from "../client/js/api.mjs";
import { parseUrl, feedUrl, diffUrl } from "../client/js/route-parse.mjs";
import { clientInventory } from "./helpers/client-inventory.mjs";
import { sourceCollections } from "./helpers/source-stream.mjs";
import { isEntryName } from "../src/entry-path.mjs";
import { Virtualizer } from "../client/vendor/tanstack/virtual-core.mjs";
import { makeFeedCompensation } from "../client-solid/store/feed-compensation.js";

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}
const pair = (folder, current, address = "h:1") => ({ address, folder, current });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

Deno.test("source memory: null/absent, address guards, invalid records and merging other tabs without touching four existing keys", () => {
  const existing = { "kosmozoo.infoGroups.v1": "groups", "kosmozoo.workspace.v1": "anchors", "kosmozoo.infoLayout.v1": "split", "kosmozoo.anchors.v1": "anchors" };
  const saved = storage({ ...existing, [SOURCE_BROWSE_KEY]: JSON.stringify({ version: 1, hosts: {
    h: pair("a", "a/image.png"), alias: pair("b", null), invalid: pair("../bad", "bad.png"),
  } }) });
  const first = makeSourceBrowse({ storage: saved }), second = makeSourceBrowse({ storage: saved });
  assertEquals(first.get("h", "h:1"), pair("a", "a/image.png"));
  assertEquals(first.get("h", "other:1"), undefined);
  assertEquals(first.get("alias", "h:1"), pair("b", null));
  assertEquals(first.get("missing", "h:1"), undefined);
  assertEquals(first.get("invalid", "h:1"), undefined);
  first.set("h", pair("a/deep", "a/deep/image.png"));
  second.set("other", pair("", "root.png", "other:1"));
  first.set("h", pair("", null));
  const document = JSON.parse(saved.getItem(SOURCE_BROWSE_KEY));
  assertEquals(document.hosts.other, pair("", "root.png", "other:1"));
  assertEquals(document.hosts.alias, pair("b", null));
  assertEquals(document.hosts.invalid, pair("../bad", "bad.png"), "ignore rather than clear other host records");
  for (const [key, value] of Object.entries(existing)) assertEquals(saved.getItem(key), value);
});

Deno.test("source memory: corrupt/future bytes preserved, quota/denied storage reported once and session pairs retained", () => {
  for (const bytes of ["{", JSON.stringify({ version: 2, hosts: {} })]) {
    const saved = storage({ [SOURCE_BROWSE_KEY]: bytes }), errors = [];
    const memory = makeSourceBrowse({ storage: saved, onError: (message) => errors.push(message) });
    memory.set("h", pair("a", "a/image.png")); memory.set("h", pair("b", null));
    assertEquals(saved.getItem(SOURCE_BROWSE_KEY), bytes);
    assertEquals(memory.get("h", "h:1"), pair("b", null));
    assertEquals(errors.length, 1);
  }
  const saved = storage({ [SOURCE_BROWSE_KEY]: JSON.stringify({ version: 1, hosts: { h: pair("a", "a/image.png") } }) }), errors = [];
  const memory = makeSourceBrowse({ storage: saved, onError: (message) => errors.push(message) });
  assertEquals(memory.get("h", "h:1").current, "a/image.png");
  saved.getItem = () => { throw new Error("denied"); };
  assertEquals(memory.get("h", "h:1").current, "a/image.png");
  memory.set("h", pair("b", "b/image.png")); memory.set("h", pair("b", null));
  assertEquals(memory.get("h", "h:1"), pair("b", null)); assertEquals(errors.length, 1);
  const full = storage(), quotaErrors = [];
  full.setItem = () => { throw new Error("quota"); };
  const quota = makeSourceBrowse({ storage: full, onError: (message) => quotaErrors.push(message) });
  quota.set("h", pair("a", "a/image.png")); quota.set("h", pair("a", null));
  assertEquals(quota.get("h", "h:1"), pair("a", null)); assertEquals(quotaErrors.length, 1);
});

Deno.test("source memory: flat-source leaf names retain the existing filesystem grammar", () => {
  const saved = storage(), memory = makeSourceBrowse({ storage: saved, validCurrent: (_address, name) => isEntryName("folder", name) });
  for (const name of ["C:file.png", "\\leaf.png", "line\n.png"]) {
    assertEquals(memory.set("flat", { address: "folder:/test", folder: "", current: name }), true);
    assertEquals(memory.get("flat", "folder:/test").current, name);
  }
});

function browser(url) {
  const entries = [new URL(url, "http://test")];
  let position = 0;
  const location = {};
  const sync = () => Object.assign(location, { href: entries[position].href, pathname: entries[position].pathname, search: entries[position].search, hash: entries[position].hash });
  sync();
  const history = { state: null,
    replaceState(state, _, value) { this.state = state; entries[position] = new URL(value, entries[position]); sync(); },
    pushState(state, _, value) { this.state = state; entries.splice(position + 1); entries.push(new URL(value, entries[position])); position++; sync(); },
    back() { if (position > 0) position--; sync(); }, forward() { if (position < entries.length - 1) position++; sync(); },
  };
  return { location, history, entries };
}

async function withBrowse(run, { url = "/", saved = storage(), pending } = {}) {
  const oldApi = { ...api }, oldLocation = globalThis.location, oldHistory = globalThis.history;
  const navigation = browser(url);
  globalThis.location = navigation.location; globalThis.history = navigation.history;
  const hosts = { h: { address: "h:1", kind: "comfy", online: true }, other: { address: "other:1", kind: "comfy", online: true }, flat: { address: "folder:/test", kind: "folder", online: true } };
  const row = (name) => ({ name, width: 100, height: 50, meta: null, judgment: null, hash: null, size: 100 });
  const lists = { h: ["root.png", "a/visible.png", "a/deep/image.png", "ab/sibling.png", "b/target.png", "h#real.png"].map(row),
    other: ["other/last.png", "other/first.png"].map(row), flat: [row("flat.png")] };
  if (pending) Object.assign(lists.h.find(row => row.name === pending), { width: null, height: null });
  api.collections = async () => sourceCollections(hosts);
  api.inventory = async (id) => clientInventory(lists[id], { coverage: id === "flat" ? "root-only" : "recursive" });
  api.meta = async () => ({ changed: false, pending: 0 }); api.want = async () => ({ pending: 0 });
  api.nodes = async () => ({}); api.settings = async () => ({}); api.setSettings = async () => ({}); api.prefetch = async () => ({});
  const store = makeAppStore({ subscribeSources: null, storage: saved });
  try { await store.actions.boot(); await run({ store, saved, lists, row, navigation }); }
  finally {
    store.dispose(); store.actions.status.clear("transient"); Object.assign(api, oldApi);
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
    if (oldHistory === undefined) delete globalThis.history; else globalThis.history = oldHistory;
  }
}

Deno.test("bird's-eye: defaults, normalized tile size and reload persistence", async () => {
  const saved = storage();
  await withBrowse(({ store }) => {
    assertEquals(store.state.candidatesView?.(), "feed");
    assertEquals(store.state.gridTileSize(), 96);
    for (const [input, expected] of [[20, 64], [900, 256], [172.6, 173], [155, 155]]) {
      store.handles.invoke("feed.resizeTiles", { size: input });
      assertEquals(store.state.gridTileSize(), expected);
    }
    assertThrows(() => store.handles.invoke("feed.resizeTiles", { size: NaN }), TypeError);
    assertEquals(store.state.gridTileSize(), 155);
    store.handles.invoke("feed.swapView", { mode: "grid" });
  }, { saved });
  await withBrowse(({ store }) => {
    assertEquals(store.state.candidatesView(), "grid");
    assertEquals(store.state.gridTileSize(), 155);
  }, { saved });
  const corrupt = storage({ "kosmozoo.candidatesView.v1": '{"mode":"unexpected","tileSize":"bad"}' });
  await withBrowse(({ store }) => {
    assertEquals(store.state.candidatesView(), "feed");
    assertEquals(store.state.gridTileSize(), 96);
  }, { saved: corrupt });
});

Deno.test("bird's-eye: swaps land on the current visible entry; selection and scrubbing keep grid open", async () => {
  await withBrowse(({ store }) => {
    const { state, actions, handles } = store;
    actions.folders.select("a");
    actions.current.set("h", "a/deep/image.png");
    const current = state.current();
    const list = state.entriesWithKnownSize().map((_, i) => state.feedEntryAt(i).id);
    const feedReveals = [], gridReveals = [];
    const col = { scrollTop: 0, clientHeight: 500, clientWidth: 300 };
    const removeFeed = actions.feed.register({ scrollEl: col,
      virtualizer: { getVirtualItems: () => [], scrollToIndex: pos => feedReveals.push(pos) } });
    handles.invoke("feed.swapView", { mode: "grid" });
    assertEquals(state.candidatesView?.(), "grid");
    assertEquals(state.current(), current);
    removeFeed();
    const removeGrid = actions.feed.registerGrid({ visibleRange: () => [0, 1], ready: () => true,
      reveal: pos => gridReveals.push(pos) });
    assertEquals(gridReveals, [list.indexOf("h:a/deep/image.png")]);
    assertEquals(state.candidatesRange(), [0, 1]);
    handles.invoke("feed.selectTile", { id: "h:ab/sibling.png" });
    assertEquals(state.current(), current, "a stale/off-scope tile cannot change selection");
    handles.invoke("feed.revealEntry", { id: "h:a/visible.png" });
    assertEquals(gridReveals.at(-1), list.indexOf("h:a/visible.png"));
    assertEquals(state.current(), current, "scrubbing is only scroll in grid");
    handles.invoke("feed.selectTile", { id: "h:a/visible.png" });
    assertEquals(state.currentEntry()?.entry.filename, "a/visible.png");
    assertEquals(state.candidatesView(), "grid");
    assertEquals(state.selectedFolder(), "a");
    assertEquals(state.entriesWithKnownSize().map((_, i) => state.feedEntryAt(i).id), list);
    handles.invoke("feed.swapView", { mode: "feed" });
    removeGrid();
    const removeNewFeed = actions.feed.register({ scrollEl: col,
      virtualizer: { getVirtualItems: () => [], scrollToIndex: pos => feedReveals.push(pos) } });
    assertEquals(feedReveals, [list.indexOf("h:a/visible.png")]);
    assertEquals(state.currentEntry()?.entry.filename, "a/visible.png");
    removeNewFeed();
  });
});

Deno.test("browse URLs: canonical full paths, filter/folder/unrelated query and encoded input diff sources round-trip once", () => {
  const old = globalThis.location;
  try {
    const file = "a/%2F#name: café.png";
    const url = feedUrl("h", file, { folder: "a", filter: "#name: café", search: "?other=kept&filter=old" });
    globalThis.location = browser(url).location;
    const { feedFilter, ...legacyRoute } = parseUrl();
    assertEquals(legacyRoute, { view: "feed", host: "h", file, folder: "a", filter: "#name: café" });
    assertEquals(feedFilter.filename, "#name: café");
    assertEquals(feedFilter.mode, "and");
    assert(new URL(url, "http://test").searchParams.get("other") === "kept");
    const comparison = diffUrl({ source: "h", file }, { source: "input:other", file: "inputs/ref.png" }, { folder: "a", filter: "café" });
    globalThis.location = browser(comparison).location;
    assertEquals(parseUrl().right, { source: "input:other", file: "inputs/ref.png" });
    assertEquals(parseUrl().filter, "café");
    assertEquals(feedUrl("h", null, { search: "?filter=old&folder=old&other=kept" }), "/?other=kept#h");
  } finally { if (old === undefined) delete globalThis.location; else globalThis.location = old; }
});

Deno.test("browse: subtree/selection preservation, per-host pair restoration and explicit URL/fileless precedence", async () => {
  const saved = storage();
  await withBrowse(async ({ store }) => {
    store.actions.current.set("h", "a/deep/image.png");
    store.actions.selected.set("h:b/target.png", true);
    store.actions.folders.select("a");
    assertEquals(store.state.view().map((i) => store.state.images[i].filename), ["a/visible.png", "a/deep/image.png"]);
    assertEquals(store.state.current().image, "a/deep/image.png"); assertEquals(store.actions.bulk.images().length, 1);
    await store.actions.hosts.select("other"); store.actions.current.set("other", "other/last.png");
    await store.actions.hosts.select("h");
    assertEquals(store.state.selectedFolder(), "a"); assertEquals(store.state.current().image, "a/deep/image.png");
    await store.actions.hosts.select("other"); assertEquals(store.state.current().image, "other/last.png");
  }, { saved });
  await withBrowse(async ({ store }) => {
    assertEquals(store.state.selectedFolder(), "a"); assertEquals(store.state.current().image, "a/deep/image.png");
  }, { saved });
  await withBrowse(async ({ store }) => {
    assertEquals(store.state.selectedFolder(), ""); assertEquals(store.state.current(), null);
  }, { url: "/#h", saved });
});

Deno.test("browse: image link removes URL filter, Back/Forward restore filter/folder/current without new history entries", async () => {
  await withBrowse(async ({ store, navigation }) => {
    store.actions.current.set("h", "a/visible.png");
    store.actions.folders.select("a"); store.actions.ui.setFilter("a/");
    const before = new URL(navigation.entries.at(-1));
    await store.actions.current.navigate("h", "b/target.png");
    assertEquals(store.state.filter(), ""); assertEquals(store.state.selectedFolder(), "");
    assertEquals(store.state.current().image, "b/target.png"); assertEquals(parseUrl().filter, "");
    const count = navigation.entries.length;
    navigation.history.back(); await store.actions.route.changed();
    assertEquals(store.state.filter(), "a/"); assertEquals(store.state.selectedFolder(), "a");
    assertEquals(store.state.current().image, "a/visible.png"); assertEquals(navigation.location.search, before.search);
    navigation.history.forward(); await store.actions.route.changed();
    assertEquals(store.state.filter(), ""); assertEquals(store.state.current().image, "b/target.png");
    assertEquals(navigation.entries.length, count);
  });
});

Deno.test("browse: missing folder/current, deliberate null and failed listing retain the right pair", async () => {
  const saved = storage({ [SOURCE_BROWSE_KEY]: JSON.stringify({ version: 1, hosts: { h: pair("unavailable/deep", "unavailable/deep/old.png") } }) });
  await withBrowse(async ({ store }) => {
    assertEquals(store.state.selectedFolder(), "unavailable/deep"); assertEquals(store.state.current(), null);
    assert(store.state.folderOptions().includes("unavailable/deep")); assertEquals(store.state.view().length, 0);
    assertEquals(parseUrl().file, null); assertEquals(parseUrl().folder, "unavailable/deep");
  }, { saved });
  const nullSaved = storage({ [SOURCE_BROWSE_KEY]: JSON.stringify({ version: 1, hosts: { h: pair("a", null) } }) });
  await withBrowse(async ({ store, saved }) => {
    assertEquals(store.state.current(), null);
    const bytes = saved.getItem(SOURCE_BROWSE_KEY);
    api.inventory = async () => { throw new Error("offline"); };
    await store.actions.images.reload();
    assertEquals(saved.getItem(SOURCE_BROWSE_KEY), bytes); assertEquals(store.state.selectedFolder(), "a");
  }, { saved: nullSaved });
});

Deno.test("browse: a same-host folder/URL intent wins delayed load and refresh, while pending nested judgment stays addressed", async () => {
  await withBrowse(async ({ store, lists, navigation }) => {
    const read = deferred(); api.inventory = () => read.promise;
    const reload = store.actions.images.reload();
    store.actions.folders.select("b");
    store.actions.ui.setFilter("target");
    read.resolve(clientInventory(lists.h, { coverage: "recursive" })); await reload;
    assertEquals([store.state.selectedFolder(), store.state.filter(), store.state.current().image], ["b", "target", "b/target.png"]);
    const refresh = deferred(); api.inventory = () => refresh.promise;
    const pending = store.actions.ui.refresh(); await tick();
    navigation.history.pushState(null, "", "/?folder=a&filter=visible#h#a%2Fvisible.png");
    await store.actions.route.changed();
    refresh.resolve(clientInventory(lists.h, { coverage: "recursive" })); await pending;
    assertEquals([store.state.selectedFolder(), store.state.filter(), store.state.current().image], ["a", "visible", "a/visible.png"]);
    const writes = [], write = deferred();
    api.setJudgment = (host, name, patch) => { writes.push({ host, name, patch }); return write.promise; };
    const note = store.actions.judgments.dispatch("h:a/visible.png", { type: "note", sign: "pos", text: "retained" });
    await tick(); store.actions.folders.select("b");
    write.resolve({ notes: { pos: "retained" } }); await note;
    assertEquals(writes[0].name, "a/visible.png");
    assertEquals(store.state.images.find((x) => x.id === "h:a/visible.png").judgment.notes.pos, "retained");
  });
});

Deno.test("browse: real host# filename remains exact; flat current memory and diff context/pair stepping are preserved", async () => {
  await withBrowse(async ({ store, navigation }) => {
    store.actions.current.set("h", "h#real.png");
    assertEquals(store.state.current().image, "h#real.png"); assertEquals(parseUrl().file, "h#real.png");
    await store.actions.hosts.select("flat"); assertEquals(store.state.selectedFolder(), "");
    store.actions.current.set("flat", "flat.png"); await store.actions.hosts.select("h"); await store.actions.hosts.select("flat");
    assertEquals(store.state.current().image, "flat.png");
    navigation.history.pushState(null, "", "/diff?folder=a&filter=a%2F#h#a%2Fvisible.png:input%3Aother#inputs%2Fref.png");
    await store.actions.route.changed();
    assertEquals(store.state.host(), "h"); assertEquals(store.state.selectedFolder(), "a");
    assertEquals(store.state.diffPair().b, { source: "input:other", file: "inputs/ref.png" });
    store.actions.diff.step(1);
    assertEquals(parseUrl().left.file, "a/deep/image.png"); assertEquals(parseUrl().right.source, "input:other");
    assertEquals(parseUrl().filter, "a/"); assertEquals(parseUrl().folder, "a");
  });
});

Deno.test("chronology consumers: diagnostic dates never sort server order; load/refresh propagate null, folder/filter/step/delete preserve subsequences", async () => {
  await withBrowse(async ({ store, lists, row }) => {
    const names = ["root-today.png", "a/yesterday.png", "root-old.png", "a/deep/older.png"];
    lists.h = names.map((name, i) => ({ ...row(name), hash: "same-content", modified: {
      atMs: i * 1000, precisionMs: 1000, source: "http-last-modified" } }));
    await store.actions.images.reload();
    assertEquals(store.state.images.map(e => e.filename), names, "the client trusts contradictory server order");
    assertEquals(store.state.images[0].modified.atMs, 0);
    let scans = 0;
    api.inventory = async id => { scans++; return clientInventory(lists[id], { coverage: "recursive" }); };
    store.actions.folders.select("a"); store.actions.ui.setFilter(".png");
    assertEquals(scans, 0, "scope changes never scan");
    assertEquals(store.state.view().map(i => store.state.images[i].filename), [names[1], names[3]]);
    store.actions.current.set("h", names[1]); store.actions.diff.step(1);
    assertEquals(store.state.current().image, names[3]);
    lists.h = [lists.h[3], lists.h[0], { ...lists.h[1], modified: null }, lists.h[2]];
    await store.actions.ui.refresh();
    assertEquals(store.state.images.map(e => e.filename), lists.h.map(e => e.name));
    assertEquals(store.state.images.find(e => e.filename === names[1]).modified, null);
    store.actions.diff.step(1); assertEquals(store.state.current().image, names[1]);
    const { planDeleteCurrent } = await import("../client/js/route-parse.mjs");
    assertEquals(planDeleteCurrent(store.state.folderView().map(i => store.state.images[i]), new Set([names[3]]), "h",
      { remote: "h", image: names[3] }, null), { kind: "set", image: names[1] });
  });
});

for (const [preference, step, expected] of [
  ["auto", 0, "b/target.png"], ["auto", 1, "b/target.png"], ["auto", -1, "a/deep/image.png"],
  ["older", 1, "b/target.png"], ["older", -1, "b/target.png"],
  ["newer", 1, "a/deep/image.png"], ["newer", -1, "a/deep/image.png"],
]) {
  Deno.test(`next image: ${preference}, viewer step ${step}`, async () => {
    await withBrowse(async ({ store }) => {
      const names = store.state.images.map(e => e.filename);
      store.actions.current.set("h", names[3 - step]);
      if (step) store.actions.diff.step(step);
      if (preference !== "auto") await store.handles.invoke("preference.nextImage", { value: preference });
      assertEquals(store.state.current().image, names[3]);
      store.actions.ui.setFilter(".png");
      await store.handles.invoke("judgment.apply", { id: `h:${names[3]}`, intent: { type: "set", patch: { vote: "down" } } });
      assertEquals(store.state.current()?.image, expected);
    });
  });
}

Deno.test("next image: filter skips hidden neighbors, falls back at both edges, and clears when empty", async () => {
  await withBrowse(async ({ store }) => {
    store.actions.current.set("h", "h#real.png");
    store.actions.ui.setFilter("a/");
    assertEquals(store.state.current()?.image, "a/deep/image.png");
    store.actions.ui.setFilter("");
    store.actions.current.set("h", "root.png");
    await store.handles.invoke("preference.nextImage", { value: "newer" });
    store.actions.ui.setFilter("a/");
    assertEquals(store.state.current()?.image, "a/visible.png");
    store.actions.ui.setFilter("not-present");
    assertEquals(store.state.current(), null);
  });
});

Deno.test("current transition neighbour: visibility, not size readiness, selects the replacement", async () => {
  const { nextVisibleNeighbour } = await import("../client-solid/store/next-visible-neighbour.js");
  // Inventory positions, newest first. Position 4 is visible but awaiting size.
  const visible = [0, 2, 4, 7], sizeReady = [0, 2, 7];
  assertEquals(nextVisibleNeighbour(visible, 3, 1), 4);
  assert(!sizeReady.includes(4));
  assertEquals(nextVisibleNeighbour(visible, 3, -1), 2);
  assertEquals(nextVisibleNeighbour(visible, 8, 1), 7);
  assertEquals(nextVisibleNeighbour(visible, -1, -1), 0);
  assertEquals(nextVisibleNeighbour([], 3, 1), null);
  assertEquals(nextVisibleNeighbour(visible, 2, 1), 2, "no eviction");
});

function transitionFeed(store, land) {
  const [ready, setReady] = createSignal(false);
  const col = { scrollTop: 150, scrollHeight: 1000, clientHeight: 100 };
  const items = () => store.state.entriesWithKnownSize().map((_, index) =>
    ({ index, key: store.state.feedEntryAt(index).id, start: index * 100, end: (index + 1) * 100 }));
  const unregister = store.actions.feed.register({ scrollEl: col,
    viewport: () => ({ width: 300, height: 100, ready: ready(), items: items() }),
    virtualizer: { getVirtualItems: items, scrollToIndex: (pos, options) => land(pos, options, col) } });
  return { setReady, col, unregister };
}

Deno.test("programmatic motion: match and consume individual offsets in either event order", () => {
  for (const reverse of [false, true]) {
    const motion = makeProgrammaticMotion();
    assertEquals(motion.hasLanding(), false);
    const writes = [[25, "landing"], [75, "compensation"]];
    for (const [top, kind] of writes) motion.expect(top, kind);
    for (const [top, kind] of reverse ? writes.toReversed() : writes) {
      assertEquals(motion.classify(top + 1), kind, "native rounding does not change ownership");
      assertEquals(motion.classify(top), "user", "a matched offset cannot consume a later event");
    }
    assertEquals(motion.hasLanding(), true, "consuming offsets does not retire landing protection");
    motion.expect(100, "restore");
    assertEquals(motion.classify(101.5), "user");
    assertEquals(motion.retire(), true, "a landing owns protection through its settle");
    assertEquals(motion.hasLanding(), false);
    assertEquals(motion.classify(100), "user", "retirement discards all unobserved writes");
    assertEquals(motion.retire(), false);
  }
});

Deno.test("current transition: native clamp while awaiting size does not retire the end landing", async () => {
  const pending = "a/visible.png", OriginalImage = globalThis.Image;
  const probes = [];
  globalThis.Image = class {
    constructor() { probes.push(this); }
    naturalWidth = 200;
    naturalHeight = 400;
    removeAttribute(name) { delete this[name]; }
  };
  try {
    await withBrowse(async ({ store }) => {
      const { state, actions } = store, lands = [], settles = [];
      actions.current.set("h", "root.png");
      const { col, setReady } = transitionFeed(store, (pos, _options, el) => {
        lands.push(state.feedEntryAt(pos).id);
        el.scrollTop = el.scrollHeight - el.clientHeight;
      });
      setReady(true);
      const realTimeout = globalThis.setTimeout;
      try {
        globalThis.setTimeout = (fn, delay, ...args) => {
          if (delay === 150) { settles.push(fn); return 0; }
          return realTimeout(fn, delay, ...args);
        };
        actions.ui.setFilter("a/");
        assertEquals(state.current().image, pending);
        assertEquals(state.feedPositionOf(`h:${pending}`), undefined);
        col.scrollHeight = 120;
        col.scrollTop = 20; // browser clamps the old offset to the shrunken list end
        actions.feed.scrolled(col.scrollTop);
        settles.shift()();
        assertEquals(lands, []);
        assertEquals(state.current().image, pending);
        await tick();
        const probe = probes.find(img => img.src?.includes(encodeURIComponent(pending)));
        assert(probe?.onload, "the pending neighbour has an admitted native size probe");
        col.scrollHeight = 200;
        probe.onload();
        assertEquals(lands, [`h:${pending}`]);
        assertEquals(col.scrollTop, 100, "one landing at the new list end");
        col.clientHeight = 200; // without protection, midpoint picks the other row
        actions.feed.scrolled(col.scrollTop);
        settles.shift()();
        assertEquals(state.current().image, pending);
        assertEquals(parseUrl().file, pending);
      } finally { globalThis.setTimeout = realTimeout; }
    }, { pending });
  } finally { if (OriginalImage === undefined) delete globalThis.Image; else globalThis.Image = OriginalImage; }
});

Deno.test("current transition: visibility and URL commit before ready landing; compensation and settle cannot override it", async () => {
  await withBrowse(async ({ store }) => {
    const { state, actions } = store, writes = [], settles = [];
    actions.current.set("h", "b/target.png");
    actions.current.set("h", "root.png");
    const trail = [...state.currentStack()];
    const { col, setReady } = transitionFeed(store, (pos, options, col) => {
      writes.push({ id: state.feedEntryAt(pos).id, options, current: state.current().image, url: parseUrl().file });
      col.scrollTop = 0; // clamped edge: the midpoint would pick the first row instead
      actions.feed.compensate(20); // even compensation delivered after the landing write loses
    });
    actions.ui.setFilter("a/");
    assertEquals(state.view().map(i => state.images[i].filename), ["a/visible.png", "a/deep/image.png"]);
    assertEquals(state.current().image, "a/visible.png");
    assertEquals(state.cardState("h:a/visible.png").current, true);
    assertEquals(parseUrl().file, "a/visible.png");
    assertEquals(writes, [], "not ready");
    actions.feed.compensate(40);
    assertEquals(col.scrollTop, 150, "pending transition owns the offset");
    setReady(true);
    assertEquals(writes, [{ id: "h:a/visible.png", options: { align: "center" }, current: "a/visible.png", url: "a/visible.png" }]);
    assertEquals(col.scrollTop, 0);
    const realTimeout = globalThis.setTimeout;
    try {
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay === 150) { settles.push(fn); return 0; }
        return realTimeout(fn, delay, ...args);
      };
      col.clientHeight = 400; // midpoint would select the second row at this clamped top
      actions.feed.scrolled(col.scrollTop);
      assertEquals(settles.length, 1);
      settles[0]();
    } finally { globalThis.setTimeout = realTimeout; }
    assertEquals(state.current().image, "a/visible.png");
    assertEquals(state.currentStack(), trail);
    assertEquals(parseUrl().file, "a/visible.png");
    setReady(false); setReady(true);
    assertEquals(writes.length, 1, "ready changes do not replay");
    await Promise.resolve(); // a later render turn, independent of the transition
    actions.feed.compensate(15);
    assertEquals(col.scrollTop, 15, "later independent compensations still apply");
  });
});

Deno.test("current transition: a later compensation and the landing's native events both preserve current", async () => {
  await withBrowse(async ({ store }) => {
    const { state, actions } = store;
    actions.current.set("h", "root.png");
    const { col, setReady } = transitionFeed(store, (_pos, _options, col) => { col.scrollTop = 25; });
    actions.ui.setFilter("a/");
    setReady(true);
    const landing = col.scrollTop;
    await Promise.resolve();
    actions.feed.compensate(50);
    const compensation = col.scrollTop;
    assertEquals([landing, compensation], [25, 75]);
    const revision = state.feedMotionRevision(), trail = [...state.currentStack()];
    const realTimeout = globalThis.setTimeout;
    let settle;
    try {
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay === 150) { settle = fn; return 0; }
        return realTimeout(fn, delay, ...args);
      };
      col.clientHeight = 400; // either offset's midpoint would pick the other row
      actions.feed.scrolled(compensation);
      assertEquals(state.feedMotionRevision(), revision, "the later compensation is a programmatic offset");
      actions.feed.scrolled(landing);
      assertEquals(state.feedMotionRevision(), revision, "the earlier landing is still a programmatic offset");
      settle();
    } finally { globalThis.setTimeout = realTimeout; }
    assertEquals(state.current().image, "a/visible.png");
    assertEquals(state.currentStack(), trail);
    assertEquals(parseUrl().file, "a/visible.png");
  });
});

for (const retirement of ["wheel", "native scroll", "navigation", "source", "view", "unavailable"]) {
  Deno.test(`current transition: ${retirement} retires the pending landing`, async () => {
    await withBrowse(async ({ store }) => {
      const { state, actions } = store, writes = [];
      actions.current.set("h", "root.png");
      const { col, setReady } = transitionFeed(store, (pos) => writes.push(state.feedEntryAt(pos).id));
      actions.ui.setFilter("a/");
      assertEquals(state.current().image, "a/visible.png");
      const retire = () => {
        switch (retirement) {
          case "wheel": return actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: 60 });
          case "native scroll": col.scrollTop += 60; return actions.feed.scrolled(col.scrollTop);
          case "navigation": return actions.current.set("h", "a/deep/image.png");
          case "source": return actions.hosts.select("other");
          case "view": return actions.feed.swapView("grid");
          case "unavailable": return actions.ui.setFilter("not-present");
        }
      };
      await retire();
      writes.length = 0; // an independent navigation may already have its own restore
      setReady(true);
      assertEquals(writes, [], "the retired feed landing must not run");
      if (retirement === "view") {
        actions.feed.registerGrid({ visibleRange: () => [0, 1], ready: () => true,
          reveal: pos => writes.push(state.feedEntryAt(pos).id) });
        assertEquals(writes, ["h:a/visible.png"], "only the new view's own landing runs");
      }
    });
  });
}

Deno.test("current transition: deletion lands once on live post-delete layout and scrubs the trail", async () => {
  await withBrowse(async ({ store }) => {
    const { state, actions } = store, writes = [];
    actions.current.set("h", "a/visible.png");
    actions.current.set("h", "root.png");
    actions.current.set("h", "a/visible.png");
    const { setReady } = transitionFeed(store, (pos) => writes.push(state.feedEntryAt(pos).id));
    api.deleteEntry = async () => ({});
    store.handles.invoke("image.delete.request", { id: state.currentEntry().entry.id });
    assert(await store.handles.invoke("image.delete.confirm", {}));
    assertEquals(state.current().image, "a/deep/image.png");
    assertEquals(state.currentStack().map(p => p.image), ["root.png", "root.png"]);
    assertEquals(writes, [], "deletion waits for the registered layout, too");
    setReady(true);
    assertEquals(writes, ["h:a/deep/image.png"]);
  });
});

Deno.test("rail target: midpoint equality/tall cards/end clamping and incoherent keys share the committed selector", async () => {
  await withBrowse(async ({ store }) => {
    const names = store.state.images.map(e => e.filename);
    const items = [{ index: 0, start: 0 }, { index: 1, start: 100 }, { index: 2, start: 1000 }];
    for (const [top, height, expected] of [[0, 100, 0], [50, 100, 1], [500, 100, 1], [2000, 100, 2]]) {
      store.actions.current.settleFromRange(items, top, height);
      assertEquals(store.state.current().image, names[expected]);
    }
    const before = store.state.current();
    for (const geometry of [[], [{ index: 0, start: NaN }], [{ index: 0, start: 0, key: "obsolete:id" }],
      [{ index: 0, start: 100 }, { index: 1, start: 0 }]]) {
      store.actions.current.settleFromRange(geometry, 0, 100);
      assertEquals(store.state.current(), before);
    }
  });
});

Deno.test("stopped feed scroll selects short cards at the physical top and bottom", async () => {
  await withBrowse(async ({ store }) => {
    const entries = store.state.entriesWithKnownSize().map((_, index) => store.state.feedEntryAt(index));
    const items = [0, 60, 375, 650, 900, 950].map((start, index) => ({ index, start, key: entries[index].id }));
    for (const [top, index] of [[150, 1], [0, 0], [710, entries.length - 1]]) {
      store.actions.current.settleFromRange(items, top, 300, 1010);
      assertEquals(store.state.current().image, entries[index].filename);
    }
  });
});

Deno.test("rail motion: unchanged range + scrollTop moves only marker; fresh stopped geometry commits and explicit false wins", async () => {
  await withBrowse(async ({ store, saved, navigation }) => {
    const images = store.state.images, col = { scrollTop: 0, clientHeight: 100 };
    const items = images.map((im, index) => ({ key: im.id, index, start: index * 100, end: (index + 1) * 100 }));
    const virtualizer = { getVirtualItems: () => items, scrollToIndex() {} };
    store.actions.feed.register({ scrollEl: col, virtualizer });
    store.actions.current.set("h", images[0].filename);
    const before = { current: JSON.stringify(store.state.current()), trail: JSON.stringify(store.state.currentStack()),
      url: JSON.stringify(navigation.location), memory: saved.getItem(SOURCE_BROWSE_KEY) };
    let wants = 0; api.want = async () => { wants++; return { pending: 0 }; };
    for (const top of [50, 150]) {
      col.scrollTop = top; store.actions.feed.scrolled(top);
      assertEquals(store.state.feedMarkerEntryId(), images[top === 50 ? 1 : 2].id);
      assertEquals(store.state.feedMarkerEntryId(), images[top === 50 ? 1 : 2].id);
      assertEquals({ current: JSON.stringify(store.state.current()), trail: JSON.stringify(store.state.currentStack()),
        url: JSON.stringify(navigation.location), memory: saved.getItem(SOURCE_BROWSE_KEY) }, before);
      assertEquals(wants, 0);
    }
    assertEquals(store.state.cardState(images[0].id).current, true);
    assertEquals(store.state.cardState(images[0].id, { current: false, surface: "rail" }).style["--card-color"], "var(--foreground-dim)");
    assertEquals(store.state.cardState("unknown:id", { current: true, surface: "rail" }).current, false);
    col.scrollTop = 80; // stopped geometry is fresher than the last signal
    await new Promise(r => setTimeout(r, 180));
    assertEquals(store.state.feedActivity(), "settled");
    assertEquals(store.state.current().image, images[1].filename);
    assertEquals(store.state.feedMarkerEntryId(), images[1].id);
    assertEquals(parseUrl().file, images[1].filename);
    assertEquals(JSON.parse(saved.getItem(SOURCE_BROWSE_KEY)).hosts.h.current, images[1].filename);
  });
});

Deno.test("rail ownership: obsolete callback cannot commit or cancel a newer scroll across source/browse/seam/explicit/disposal intent", async () => {
  await withBrowse(async ({ store }) => {
    const realTimeout = globalThis.setTimeout, callbacks = [];
    globalThis.setTimeout = (fn, delay, ...args) => {
      if (delay !== 150) return realTimeout(fn, delay, ...args);
      callbacks.push(() => fn(...args));
      return realTimeout(() => {}, delay);
    };
    const register = () => {
      const col = { scrollTop: 0, clientHeight: 100 };
      store.actions.feed.register({ scrollEl: col, virtualizer: { scrollToIndex() {},
        getVirtualItems: () => store.state.entriesWithKnownSize().map((idx, index) => ({ index, key: store.state.images[idx].id, start: index * 100, end: (index + 1) * 100 })) } });
      return col;
    };
    const queue = col => { col.scrollTop = 150; store.actions.feed.scrolled(150); return callbacks.at(-1); };
    try {
      let col = register(), old = queue(col);
      await store.actions.hosts.select("other"); await store.actions.hosts.select("h");
      assertEquals(store.state.feedActivity(), "settled");
      const newer = queue(col); const before = store.state.current();
      old(); assertEquals(store.state.current(), before); assertEquals(store.state.feedActivity(), "scrolling");
      newer(); assertEquals(store.state.current().image, "a/deep/image.png");
      for (const change of [() => store.actions.ui.setFilter("deep"), () => store.actions.folders.select("a"),
        () => store.actions.current.set("h", "a/visible.png"), () => { col = register(); }]) {
        old = queue(col); change(); const current = store.state.current();
        assertEquals(store.state.feedActivity(), "settled");old();assertEquals(store.state.current(), current);
      }
      store.actions.ui.setFilter(""); store.actions.folders.select("");
      old = queue(col);store.actions.diff.open();store.actions.diff.step(1);
      const stepped = store.state.current();old();assertEquals(store.state.current(), stepped);
      assertEquals(store.state.feedMarkerEntryId(), store.state.currentEntry().entry.id);
      store.actions.diff.hide();old=queue(col);store.dispose();
      const disposed = store.state.current();old();assertEquals(store.state.current(), disposed);
      assertEquals(store.state.feedActivity(), "settled");
    } finally { globalThis.setTimeout = realTimeout; }
  });
});

async function withScrollClock(run) {
  await withBrowse(async ({ store, ...rest }) => {
    const originalTimeout = globalThis.setTimeout, originalNow = Date.now, settles = [];
    let now = originalNow();
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay === 150) { settles.push(callback); return 0; }
      return originalTimeout(callback, delay, ...args);
    };
    Date.now = () => now;
    const col = { scrollTop: 4000, clientHeight: 200, scrollHeight: 6000,
      scrollTo({ top, behavior }) { if (behavior !== "smooth") this.scrollTop = Math.max(0, Math.min(5800, top)); } };
    const virtualizer = new Virtualizer({
      count: store.state.entriesWithKnownSize().length, estimateSize: () => 1000,
      getItemKey: index => store.state.feedEntryAt(index).id,
      getScrollElement: () => col,
      scrollToFn: (top, options) => col.scrollTo({ top, behavior: options.behavior }),
    });
    virtualizer.scrollElement = col;
    virtualizer.targetWindow = { requestAnimationFrame: () => 1 };
    virtualizer.getScrollOffset = () => col.scrollTop;
    virtualizer.getSize = () => col.clientHeight;
    virtualizer.getMaxScrollOffset = () => col.scrollHeight - col.clientHeight;
    try {
      store.actions.feed.register({ scrollEl: col, virtualizer });
      store.actions.feed.scrolled(col.scrollTop);
      settles.at(-1)();
      await run({ store, ...rest, col, virtualizer, settle: () => settles.at(-1)(), expire: () => { now += 1000; } });
    } finally { globalThis.setTimeout = originalTimeout; Date.now = originalNow; }
  });
}

function seedScrollDirection(store, direction) {
  const names = store.state.images.map(e => e.filename);
  store.actions.current.set("h", names[3 - direction]);
  store.actions.diff.step(direction);
  store.actions.current.set("h", names[2]);
}

Deno.test("layout clamp: only an out-of-range origin arriving at the new end is a clamp", () => {
  const clamp = motionPolicy.isLayoutClamp;
  assertEquals(clamp(4000, 389, 389), true);
  assertEquals(clamp(4000, 390, 389), true, "native rounding tolerance");
  assertEquals(clamp(4000, 390.5, 389), false);
  assertEquals(clamp(389, 389, 389), false, "already at the end");
  assertEquals(clamp(300, 389, 389), false, "ordinary user travel to the end");
  assertEquals(clamp(4000, 200, 389), false, "travel away from the clamped end");
  assertEquals(clamp(10, 0, 0), true, "empty viewport");
  assertEquals(clamp(NaN, 0, 0), false);
});

Deno.test("layout clamp: scroll notification before feed registration has no geometry", async () => {
  await withBrowse(async ({ store }) => {
    const before = store.state.current();
    store.actions.feed.scrolled(0);
    assertEquals(store.state.current(), before);
  });
});

for (const travel of [false, true]) Deno.test(`layout clamp: preserves current until real travel (travel=${travel})`, async () => {
  await withScrollClock(async ({ store, col, settle }) => {
    store.actions.current.set("h", "root.png");
    const before = store.state.current(), revision = store.state.feedMotionRevision();
    col.scrollHeight = 1200;
    col.scrollTop = 1000;
    store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedDiagnostics().motionOrigin, 1000);
    assertEquals(store.state.feedMotionRevision(), revision, "clamp is not user motion");
    if (travel) {
      col.scrollTop = 900;
      store.actions.feed.scrolled(col.scrollTop);
    }
    settle();
    if (travel) assert(store.state.current()?.image !== before.image, "real travel restores selection in the same gesture");
    else assertEquals(store.state.current(), before, "clamp settlement cannot choose a new current");
  });
});

for (const landing of [false, true]) Deno.test(`layout clamp: retires compensation suppression but retains a pending landing (landing=${landing})`, async () => {
  await withScrollClock(({ store, col, settle }) => {
    store.actions.current.set("h", "b/target.png");
    store.actions.feed.compensate(100);
    store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedDiagnostics().suppressSettleCurrent, true);
    if (landing) store.actions.feed.restoreToIndex(4);

    // The clamp replaces the compensation's undelivered settle callback.
    col.scrollHeight = 1200;
    col.scrollTop = 1000;
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    assertEquals(store.state.current()?.image, "b/target.png", "the clamp cannot select");
    const suppressed = store.state.feedDiagnostics().suppressSettleCurrent;

    col.scrollTop = 900;
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    assertEquals(store.state.current()?.image, "a/visible.png", "the next real user stop must select");
    assertEquals(suppressed, landing, "only a pending landing retains suppression through the clamp");
  });
});

Deno.test("layout clamp: route-adopted null and address survive settlement", async () => {
  await withScrollClock(async ({ store, col, settle, navigation }) => {
    navigation.history.pushState(null, "", "/#h");
    await store.actions.route.changed();
    assertEquals(store.state.current(), null);
    const address = navigation.location.href;
    assertEquals(address, "http://test/#h", "the mock exposes the route's actual address");
    col.scrollHeight = 1200;
    col.scrollTop = 1000;
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    assertEquals(navigation.location.href, address, "clamp settlement preserves the route address");
    assertEquals(store.state.current(), null);
  });
});

Deno.test("layout clamp: backward clamp cannot replace the chosen older direction", async () => {
  await withScrollClock(async ({ store, col, settle }) => {
    seedScrollDirection(store, 1);
    col.scrollHeight = 1200;
    col.scrollTop = 1000;
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    await assertOlderAfterVote(store);
  });
});

async function assertOlderAfterVote(store) {
  const names = store.state.images.map(e => e.filename);
  store.actions.current.set("h", names[2]);
  await store.handles.invoke("judgment.apply", { id: `h:${names[2]}`, intent: { type: "set", patch: { vote: "down" } } });
  assertEquals(store.state.current()?.image, names[3], "Auto follows the accepted older travel");
}

for (const preserve of [undefined, false]) for (const expired of [false, true]) for (const initial of [-1, 1]) {
  Deno.test(`motion origin: restore and wheel coalesce (${preserve}, expired=${expired}, initial=${initial})`, async () => {
    await withScrollClock(async ({ store, col, settle, expire }) => {
      seedScrollDirection(store, initial);
      store.actions.feed.restoreToIndex(2, preserve === undefined ? undefined : { preserveCurrent: preserve });
      const restored = col.scrollTop;
      if (expired) expire();
      store.actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: 42 });
      col.scrollTop += 42;
      store.actions.feed.scrolled(col.scrollTop);
      assertEquals(col.scrollTop, restored + 42);
      settle();
      await assertOlderAfterVote(store);
    });
  });
}

Deno.test("motion origin: a delivered restore and its settle cannot consume an undelivered wheel", async () => {
  await withScrollClock(async ({ store, col, settle }) => {
    seedScrollDirection(store, -1);
    store.actions.feed.restoreToIndex(2, { preserveCurrent: false });
    store.actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: 42 });
    store.actions.feed.scrolled(col.scrollTop); // restore event arrives first
    settle(); // its deadline runs before the browser delivers wheel travel
    col.scrollTop += 42;
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    await assertOlderAfterVote(store);
  });
});

Deno.test("motion origin: released media wheel records its applied travel before rebasing", async () => {
  await withScrollClock(async ({ store, col, settle }) => {
    seedScrollDirection(store, -1);
    store.actions.feed.restoreToIndex(2);
    const originalNow = performance.now;
    const rested = performance.now() + 300;
    try {
      performance.now = () => rested;
      assertEquals(store.actions.feed.wheel({ media: true, ctrl: false, dx: 0, dy: 60, cancelable: true }).prevent, true);
    } finally { performance.now = originalNow; }
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    await assertOlderAfterVote(store);
  });
});

for (const input of ["key", "touch"]) Deno.test(`motion origin: ${input} travel after a restore is measured from its applied offset`, async () => {
  await withScrollClock(async ({ store, col, settle, expire }) => {
    seedScrollDirection(store, -1);
    store.actions.feed.restoreToIndex(2);
    expire();
    col.scrollTop += 42; // keys/touch report through the native scroll port, not the wheel port
    store.actions.feed.scrolled(col.scrollTop);
    settle();
    await assertOlderAfterVote(store);
  });
});

for (const absolute of ["restore", "landing", "top"]) Deno.test(`compensation order: ${absolute} supersedes an older queued delta and virtual offset`, async () => {
  await withScrollClock(({ store, col, virtualizer }) => {
    virtualizer.getScrollOffset = () => virtualizer.scrollOffset ?? col.scrollTop;
    const count = store.state.feedAbsoluteWrites?.() ?? 0;
    virtualizer.scrollOffset = col.scrollTop + 2000; // Grid rebase before render
    if (absolute === "top") store.actions.feed.scrollTop();
    else {
      if (absolute === "landing") store.actions.current.set("h", "root.png");
      store.actions.feed.restoreToIndex(0, { preserveCurrent: absolute === "landing" });
    }
    const applied = col.scrollTop; // smooth top has not applied its destination
    assertEquals(virtualizer.scrollOffset, applied, "new window starts at the DOM, not the superseded pre-render rebase");
    store.actions.feed.compensate(2000, count);
    assertEquals(col.scrollTop, applied, "old compensation cannot move the newer absolute target");
    assertEquals(virtualizer.scrollOffset, applied);
    assertEquals(virtualizer.getVirtualItems()[0]?.index, Math.max(0, Math.floor(applied / 1000) - 1));
  });
});

Deno.test("compensation order: ordinary scrolling retains a queued compensation", async () => {
  await withScrollClock(({ store, col, virtualizer }) => {
    const count = store.state.feedAbsoluteWrites?.() ?? 0;
    col.scrollTop += 42;
    store.actions.feed.scrolled(col.scrollTop);
    virtualizer.scrollOffset = col.scrollTop + 100;
    const before = col.scrollTop;
    store.actions.feed.compensate(100, count);
    assertEquals(col.scrollTop, before + 100);
    assertEquals(store.state.feedAbsoluteWrites?.() ?? 0, count, "relative motion does not supersede compensation");
  });
});

Deno.test("compensation order: a later merge drops the old pending part before deriving its window", async () => {
  await withScrollClock(({ store, col, virtualizer }) => {
    virtualizer.getScrollOffset = () => virtualizer.scrollOffset ?? col.scrollTop;
    const pending = makeFeedCompensation({
      writes: store.state.feedAbsoluteWrites, scrollTop: () => col.scrollTop,
      rebase: top => { virtualizer.scrollOffset = top; },
    });
    pending.add(2000);
    assertEquals(virtualizer.scrollOffset, 6000);
    store.actions.feed.restoreToIndex(0);
    const restored = col.scrollTop;
    assertEquals(pending.top(), restored, "the next layout anchors at the new absolute position");
    pending.add(100);
    assertEquals(virtualizer.scrollOffset, restored + 100, "only the new merge rebases the next window");
    const next = pending.take();
    assertEquals(next.delta, 100);
    store.actions.feed.compensate(next.delta, next.count);
    assertEquals(col.scrollTop, restored + 100);
    assertEquals(pending.take().delta, 0, "the render effect consumes a delta only once");
    assertEquals(virtualizer.getVirtualItems()[0].key, "h:root.png");

    pending.add(100);
    col.scrollTop += 42; store.actions.feed.scrolled(col.scrollTop);
    pending.add(50);
    assertEquals(pending.snapshot().delta, 150, "native scrolling does not invalidate the queued frame");
    const scrolling = pending.take(), before = col.scrollTop;
    store.actions.feed.compensate(scrolling.delta, scrolling.count);
    assertEquals(col.scrollTop, before + 150);
  });
});

Deno.test("feed diagnostics: expose copied pending coordinates, not mutable navigation ownership", async () => {
  await withScrollClock(({ store }) => {
    const state = store.state.feedDiagnostics();
    assertEquals(state.absoluteWrites, store.state.feedAbsoluteWrites());
    assertEquals(state.browseRestore, null);
    assertEquals(state.pendingCompensation, null);
    state.activity = "changed";
    assertEquals(store.state.feedDiagnostics().activity, "settled");
  });
});

Deno.test("feed back to top replaces a pending index landing before reconciliation", async () => {
  await withBrowse(async ({ store }) => {
    let smoothTarget = null, landing = 800;
    const col = { scrollTop: 0, clientHeight: 100, scrollHeight: 1000,
      scrollTo({ top, behavior }) {
        smoothTarget = behavior === "smooth" ? top : null;
        if (behavior !== "smooth") this.scrollTop = top;
      } };
    const virtualizer = new Virtualizer({ count: 4, estimateSize: () => 100,
      getScrollElement: () => col,
      scrollToFn: (top, options) => col.scrollTo({ top, behavior: options.behavior }),
    });
    virtualizer.scrollElement = col;
    virtualizer.targetWindow = { requestAnimationFrame: () => 1 };
    virtualizer.getScrollOffset = () => col.scrollTop;
    virtualizer.getSize = () => col.clientHeight;
    virtualizer.getMaxScrollOffset = () => col.scrollHeight - col.clientHeight;
    virtualizer.getOffsetForIndex = () => [landing, "center"];
    virtualizer.getVirtualItems = () => [];
    store.actions.feed.register({ scrollEl: col, virtualizer });
    store.actions.feed.restoreToIndex(0);
    assertEquals(col.scrollTop, 800);
    store.actions.feed.scrollTop();
    assertEquals(smoothTarget, 0, "back to top remains native smooth motion");
    landing = 832; // the mounted geometry settles before the next frame
    virtualizer.reconcileScroll();
    if (smoothTarget !== null) col.scrollTop = smoothTarget;
    assertEquals(col.scrollTop, 0, "late reconciliation cannot reinstate the index landing");
  });
});

Deno.test("feed wheel retires an index landing without cancelling an existing smooth glide", async () => {
  await withBrowse(async ({ store }) => {
    let smoothTarget = null, landing = 800;
    const col = { scrollTop: 0, clientHeight: 100, scrollHeight: 1000,
      scrollTo({ top, behavior }) {
        smoothTarget = behavior === "smooth" ? top : null;
        if (behavior !== "smooth") this.scrollTop = top;
      } };
    const virtualizer = new Virtualizer({ count: 4, estimateSize: () => 100,
      getScrollElement: () => col,
      scrollToFn: (top, options) => col.scrollTo({ top, behavior: options.behavior }),
    });
    virtualizer.scrollElement = col;
    virtualizer.targetWindow = { requestAnimationFrame: () => 1 };
    virtualizer.getScrollOffset = () => col.scrollTop;
    virtualizer.getSize = () => col.clientHeight;
    virtualizer.getMaxScrollOffset = () => col.scrollHeight - col.clientHeight;
    virtualizer.getOffsetForIndex = () => [landing, "center"];
    virtualizer.getVirtualItems = () => [];
    store.actions.feed.register({ scrollEl: col, virtualizer });
    store.actions.feed.restoreToIndex(0);
    store.actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: -200 });
    col.scrollTop -= 200; // the browser applies the accepted wheel after its handler
    landing = 832;
    virtualizer.reconcileScroll();
    assertEquals(col.scrollTop, 600, "a retained index cannot pull accepted wheel travel back");
    virtualizer.scrollToOffset(0, { behavior: "smooth" });
    store.actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: -200 });
    assertEquals(smoothTarget, 0, "the separate wheel-during-glide behavior remains unchanged");
  });
});

Deno.test("current restore: resize before settlement keeps the selected entry without user travel", async () => {
  await withBrowse(async ({ store }) => {
    let stride = 1152;
    const col = { scrollTop: 2500, clientHeight: 724, scrollHeight: 7000 };
    const virtualizer = {
      scrollToIndex(index) { col.scrollTop = Math.max(0, index * stride + (stride - col.clientHeight) / 2); },
      getVirtualItems: () => store.state.entriesWithKnownSize().map((idx, index) =>
        ({ key: store.state.images[idx].id, index, start: index * stride, end: (index + 1) * stride })),
    };
    store.actions.feed.register({ scrollEl: col, virtualizer });
    store.actions.current.set("h", "root.png");
    store.actions.feed.restoreToIndex(0);
    store.actions.feed.scrolled(col.scrollTop);
    stride = 571; col.clientHeight = 813;
    await new Promise(resolve => setTimeout(resolve, 180));
    assertEquals(store.state.current().image, "root.png");
    assertEquals(store.state.feedActivity(), "settled");
    store.actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: 400 });
    col.scrollTop += 400; store.actions.feed.scrolled(col.scrollTop);
    await new Promise(resolve => setTimeout(resolve, 180));
    assertEquals(store.state.current().image, "a/visible.png", "real travel retires current landing");
  });
});

Deno.test("current restore: physical clamps, consecutive landings and a different-entry reveal", async () => {
  await withBrowse(async ({ store }) => {
    const col = { scrollTop: 100, clientHeight: 300, scrollHeight: 600 };
    const virtualizer = {
      scrollToIndex(index) { col.scrollTop = Math.max(0, Math.min(300, index * 100 - 100)); },
      getVirtualItems: () => store.state.entriesWithKnownSize().map((idx, index) =>
        ({ key: store.state.images[idx].id, index, start: index * 100, end: (index + 1) * 100 })),
    };
    store.actions.feed.register({ scrollEl: col, virtualizer });
    for (const index of [0, 5]) {
      store.actions.current.set("h", store.state.images[index].filename);
      store.actions.feed.restoreToIndex(index); store.actions.feed.scrolled(col.scrollTop);
      col.clientHeight = 250;
      await new Promise(resolve => setTimeout(resolve, 180));
      assertEquals(store.state.current().image, store.state.images[index].filename);
      col.clientHeight = 300;
    }
    for (const index of [1, 3]) {
      store.actions.current.set("h", store.state.images[index].filename);
      store.actions.feed.restoreToIndex(index); store.actions.feed.scrolled(col.scrollTop);
    }
    await new Promise(resolve => setTimeout(resolve, 180));
    assertEquals(store.state.current().image, store.state.images[3].filename);
    store.actions.feed.reveal(4); store.actions.feed.scrolled(col.scrollTop);
    await new Promise(resolve => setTimeout(resolve, 180));
    assertEquals(store.state.current().image, store.state.images[5].filename, "different-entry reveal keeps edge selection");
  });
});

Deno.test("current restore: deferred size landing keeps current through a later resize", async () => {
  const pending = "a/visible.png", OriginalImage = globalThis.Image, probes = [];
  globalThis.Image = class {
    constructor() { probes.push(this); }
    naturalWidth = 200;
    naturalHeight = 400;
    removeAttribute(name) { delete this[name]; }
  };
  try {
    await withBrowse(async ({ store }) => {
      const lands = [], { col, setReady } = transitionFeed(store, (pos, _options, el) => {
        lands.push(pos); el.scrollTop = pos * 100;
      });
      setReady(true);
      await store.actions.current.navigate("h", pending);
      await tick();
      assertEquals(lands, [], "unknown size defers the navigation restore");
      const probe = probes.find(image => image.src?.includes(encodeURIComponent(pending)));
      assert(probe?.onload);
      probe.onload();
      assertEquals(lands.length, 1);
      store.actions.feed.scrolled(col.scrollTop);
      col.clientHeight = 400;
      await new Promise(resolve => setTimeout(resolve, 180));
      assertEquals(store.state.current().image, pending);
      assertEquals(parseUrl().file, pending);
    }, { pending });
  } finally { if (OriginalImage === undefined) delete globalThis.Image; else globalThis.Image = OriginalImage; }
});

for (const input of ["wheel", "unregistered-native"]) Deno.test(`current restore: ${input} before resize retires protection before the queued settle`, async () => {
  await withBrowse(({ store }) => {
    let stride = 1152;
    const col = { scrollTop: 2500, clientHeight: 724, scrollHeight: 7000 };
    const virtualizer = {
      scrollToIndex(index) { col.scrollTop = index * stride + (stride - col.clientHeight) / 2; },
      getVirtualItems: () => store.state.entriesWithKnownSize().map((idx, index) =>
        ({ key: store.state.images[idx].id, index, start: index * stride, end: (index + 1) * stride })),
    };
    store.actions.feed.register({ scrollEl: col, virtualizer });
    const originalTimeout = globalThis.setTimeout, callbacks = [];
    try {
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay === 150) { callbacks.push(callback); return 0; }
        return originalTimeout(callback, delay, ...args);
      };
      store.actions.current.set("h", "root.png");
      store.actions.feed.restoreToIndex(0); store.actions.feed.scrolled(col.scrollTop);
      if (input === "wheel") store.actions.feed.wheel({ media: false, ctrl: false, dx: 0, dy: 400 });
      col.scrollTop += 400; store.actions.feed.scrolled(col.scrollTop);
      stride = 571; col.clientHeight = 813;
      assertEquals(store.state.current().image, "root.png", "selection waits for the owned settle");
      callbacks[0]();
      assertEquals(store.state.current().image, "root.png", "retired callback cannot commit");
      callbacks.at(-1)();
      assertEquals(store.state.current().image, "a/visible.png");
      assertEquals(store.state.feedActivity(), "settled");
    } finally { globalThis.setTimeout = originalTimeout; }
  });
});

Deno.test("rail special motion: sparse known positions, compensation, quiet restore and workbench retain their current policy", async () => {
  await withBrowse(async ({ store, lists }) => {
    lists.h[1] = { ...lists.h[1], width: null, height: null };
    await store.actions.images.reload();
    const col = { scrollTop: 0, clientHeight: 100 };
    const virtualizer = { scrollToIndex() {}, getVirtualItems: () => store.state.entriesWithKnownSize().map((idx, index) =>
      ({ key: store.state.images[idx].id, index, start: index * 100, end: (index + 1) * 100 })) };
    store.actions.feed.register({ scrollEl: col, virtualizer });
    store.actions.current.set("h", "root.png");
    store.actions.feed.restoreToIndex(0);col.scrollTop=50;store.actions.feed.scrolled(50);
    assertEquals(store.state.feedMarkerEntryId(), "h:a/deep/image.png", "snap quiet does not block live target");
    store.actions.feed.compensate(100);assertEquals(store.state.feedMarkerEntryId(), "h:root.png");
    await new Promise(r=>setTimeout(r,180));assertEquals(store.state.current().image,"root.png");
    store.actions.diff.open();col.scrollTop=150;store.actions.feed.scrolled(150);
    assertEquals(store.state.feedMarkerEntryId(),"h:root.png");
    await new Promise(r=>setTimeout(r,180));assertEquals(store.state.current().image,"root.png");
  });
});

Deno.test("rail motion notifications: compensation is not travel, quiet restores are, unchanged positions stay quiet", async () => {
  await withBrowse(async ({ store }) => {
    const col = { scrollTop: 0, clientHeight: 100 };
    store.actions.feed.register({ scrollEl: col, virtualizer: { scrollToIndex() {}, getVirtualItems: () => [] } });
    const start = store.state.feedMotionRevision();
    col.scrollTop = 50; store.actions.feed.scrolled(50);
    assertEquals(store.state.feedMotionRevision(), start + 1);
    store.actions.feed.scrolled(50);
    assertEquals(store.state.feedMotionRevision(), start + 1);
    store.actions.feed.compensate(100); store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedScrollTop(), 150, "wave geometry still receives compensation");
    assertEquals(store.state.feedMotionRevision(), start + 1, "compensation cannot retire rail browsing");
    await new Promise(r => setTimeout(r, 180));
    assertEquals(store.state.feedMotionRevision(), start + 1, "settle cannot replay compensation as motion");
    store.actions.feed.quiet(); col.scrollTop = 200; store.actions.feed.scrolled(200);
    assertEquals(store.state.feedMotionRevision(), start + 2, "quiet restores move the feed and resume following");
  });
});

Deno.test("rail motion notifications: only the compensation's own write is non-motion before settle", async () => {
  await withBrowse(async ({ store }) => {
    let position = 0;
    const col = { clientHeight: 100, get scrollTop() { return position; },
      set scrollTop(top) { position = Math.min(300, Math.max(0, top)); } };
    store.actions.feed.register({ scrollEl: col, virtualizer: { scrollToIndex() {}, getVirtualItems: () => [] } });
    const start = store.state.feedMotionRevision();
    store.actions.feed.compensate(100);
    store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedMotionRevision(), start, "the compensation event is not motion");
    assertEquals(store.state.feedActivity(), "scrolling", "the settle window is still active");
    col.scrollTop = 125; store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedMotionRevision(), start + 1, "user motion inside the window must retire rail browsing");
    col.scrollTop = 100; store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedMotionRevision(), start + 2, "returning to the compensated position is a new motion");
    store.actions.feed.compensate(500); store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedScrollTop(), 300, "classification uses the browser-applied, clamped position");
    assertEquals(store.state.feedMotionRevision(), start + 2);
    store.actions.feed.compensate(-50);
    col.scrollTop = 225; store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedMotionRevision(), start + 3, "a user move coalesced with the compensation event is motion");
    col.scrollTop = 250; store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedMotionRevision(), start + 4, "an unobserved compensation cannot suppress a later return");
    store.actions.feed.scrolled(col.scrollTop);
    assertEquals(store.state.feedMotionRevision(), start + 4, "duplicate positions stay quiet");
  });
});

Deno.test("rail reorder/loading: stale virtual keys fall back to committed ID and loading retires the previous scroll", async () => {
  await withBrowse(async ({ store, lists }) => {
    const items=store.state.images.map((im,index)=>({key:im.id,index,start:index*100,end:(index+1)*100}));
    const col={scrollTop:150,clientHeight:100};
    store.actions.feed.register({scrollEl:col,virtualizer:{scrollToIndex(){},getVirtualItems:()=>items}});
    store.actions.feed.scrolled(150);
    const committed=store.state.currentEntry().entry.id;
    lists.h.reverse();await store.actions.ui.refresh();
    assertEquals(store.state.feedMarkerEntryId(),committed,"old geometry never selects another entry by its new index");
    await new Promise(r=>setTimeout(r,180));assertEquals(store.state.currentEntry().entry.id,committed);
    const gate=deferred();api.inventory=()=>gate.promise;
    store.actions.feed.scrolled(150);const loading=store.actions.images.reload();
    assertEquals(store.state.feedActivity(),"settled");
    store.actions.feed.scrolled(150);assertEquals(store.state.feedActivity(),"settled","loading is not an eligible scroll context");
    gate.resolve(clientInventory(lists.h,{coverage:"recursive"}));await loading;
    assertEquals(store.state.currentEntry().entry.id,committed);
  });
});
