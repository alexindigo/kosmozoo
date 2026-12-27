// client-solid/store/app-store.js — the single global store.
//
// One makeAppStore created at boot, provided via context at the app root.
// Views read store.state.*, invoke shared handles, and use explicit mechanical/
// editor/lifecycle ports. Private actions below own the model; covered public
// compatibility signatures are facades into handles. Views never fetch.
//
// Reactivity shape: createStore for tree structures (hosts, images with
// meta/judgments, settings mirrors) — path-level updates touch only
// dependents of that path; createSignal for scalar atoms (host, current,
// currentStack, filter, menu flags, confirmDelete).
// Note: the store ROOT is not assignable (st.x = v is silently ignored) —
// root-level replacement goes through setSt("x", v); nested paths assign.

import { createSignal, createMemo, createEffect, on, onCleanup, getOwner, createContext, useContext, untrack, batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { api, outputDisplayUrl, resourceSource, parseResourceSource, compareSourceVersions, validSourceVersion, validSourceCursor, validateSourceSnapshot, validRegistryObservation } from "/js/api.mjs";
import { metaFromPngBytes } from "/shared/extractor.mjs";
import { makeKeymap, comboFromEvent } from "/js/keys.mjs";
import {
  parseUrl,
  diffUrl,
  feedUrl,
} from "/js/route-parse.mjs";
import { isEntryName, isFolderPath } from "/shared/entry-path.mjs";
import { compileVisibility, inFolder } from "/js/image-visibility-model.mjs";
import { formatVersion } from "/shared/version.mjs";
import { makeSourceBrowse } from "./source-browse.js";
import { nextVisibleNeighbour } from "./next-visible-neighbour.js";
import { selectFeedTarget } from "./feed-target.js";
import { makeProgrammaticMotion, isLayoutClamp } from "./programmatic-motion.js";
import { candidatesViewPreference, normalizeTileSize } from "./candidates-view.js";
import { makeSourceSelection } from "./source-selection.js";
import { makeSourceFreshness } from "./source-freshness.js";
import { makeRuntimeIdentity } from "./runtime-identity.js";
import { makeNoteDraftStorage, noteDraftKey } from "./note-draft-storage.js";
import { makeSettingsPersistence, makeDebouncedSettings, makeEditGeneration, mutationFailure } from "./settings-persistence.js";
import { makeDownVotedDeletion } from "./down-voted-delete.js";
import { makeSourceRegistry, sameSourceIdentity } from "./source-registry.js";
import { makeRailArrivals } from "./rail-arrivals.js";
import { fieldList, nodeImages } from "./fields.js";
import { pairSides } from "../features/diff/pair.mjs";
import { workbenchViews, defaultWorkbenchView, workbenchPresentation, columnForSide, sideForColumn } from "../features/diff/views.mjs";
import { makeImageWindow } from "./image-window.js";
import { makeSizes } from "./sizes.js";
import { entryKind } from "./media-geometry.js";
import { makeMediaPlayers } from "./media-players.js";
import { mediaKind } from "/shared/backings/mime.mjs";
import { makeAcquisition } from "./acquisition.js";
import { makeMetadata, sameMetadata, shouldAdoptMetadata } from "./metadata.js";
import { snapTidy, SNAP_QUIET_MS } from "./scroll-snap.js";
import { makeJudgments } from "./judgments.js";
import { cardState } from "./card-state.js";
import { makeCommandHandles } from "./command-handles.js";
import { registerCoreCommands, commandFacades } from "./core-commands.js";
import { makeWorkspaceSpaces } from "./workspace-spaces.js";
import { makeInputPolicy } from "./input-policy.js";
import { launchNotice } from "/js/launch-notice.mjs";
import { readZoomView, readyViewGeometry } from "/js/zoom-view.mjs";
import { entryNames } from "./entry-names.js";
import { makeWheelArbiter } from "../lib/wheel-arbiter.js";
import { makeSourceDiscovery, knownCapabilities, enrichCapabilities } from "./source-discovery.js";
import { observeNativeMagnification } from "../lib/native-magnification.js";
import { emptyFilter, normalizeFilter, filterConditions, hasParameterCondition, parameterNames, registryParameterNames } from "/js/feed-filter-model.mjs";
import { isContentHash } from "/shared/content-hash.mjs";
import { sameOrigin, sourceOrigin } from "/shared/source-origin.mjs";
import { validItemArrivals } from '/js/api.mjs';
import { makeFeedExposure } from '../lib/feed-exposure.js';
import { makeFaviconAttention } from '../lib/favicon-attention.js';

// stored host if still present, else first online, else first
function initialHost(hosts, stored) {
  if (stored && Object.hasOwn(hosts, stored)) return stored;
  const names = Object.keys(hosts);
  return names.find((n) => hosts[n].online) ?? names[0] ?? null;
}

// the info-panel split is bounded — a readable text column needs the floor,
// and the images column the ceiling; every write site (drag, boot hydration)
// routes through this
export const clampSplit = (v) => Math.min(0.8, Math.max(0.2, v));

export function makeAppStore({ subscribeSources = typeof window !== "undefined" ? api.subscribeSources : null, storage = () => globalThis.localStorage } = {}) {
  // app data tree — engine-side state
  const [st, setSt] = createStore({
    nodesRegistry: {},    // discovered node types (/api/nodes)
    scraper: null,        // { enabled, paused, pending: {host: n} }
    deletePrefs: { useAssetsPlus: true },
    ui: { nextImage: "auto" }, // core.ui settings (stored host, ...)
    judgmentPrefs: { downvoteHides: true, revealThumbedDown: false, hideUp: false },
    filePrefs: { sourcePrefix: true },
    images: [],           // [{ id, host, filename, size, meta, judgment }]
    inventory: { revision: null, coverage: null, folders: [""], skipped: undefined, loading: false,
      subfolders: { supported: null, reason: "Output inventory has not loaded" } },
    anchors: [],          // [{ name, src(dataURL), meta? }] — local drops, persisted
    views: {},            // per-resource version2 image-space crops (legacy read below)
    // workbench: the two-sided comparator. The pair is feed current ×
    // right-pane current (session-only); modes and mask prefs are session-only.
    diff: {
      open: false,
      mode: "full",         // full | two-up | one-up | split | difference
      views: {},             // viewer-session crops; never persisted/shared with cards
      subject: "a",         // viewer-owned side: Full displays it; comparisons make it active
      get col() { return columnForSide(this.subject); },
      alignment: "shared", // exclusive alignment owner; lock is a compatibility projection
      session: 0,
      get locked() { return this.alignment === "shared"; },
      splitT: 0.5,          // wipe position, 0..1 of stage width
      activeOpacity: 1,     // raw comparison opacity, retained on control-less surfaces
      diffAbs: true,        // absolute vs proportional highlight
      diffOpacity: 1,
      diffThreshold: 8,     // the match floor: deltas at or below it show the base
      anchorName: null,     // right current (anchors space); null → first
      infoFile: null,       // right current (details space): node-image file…
      infoSource: null,     //   …or a /diff-URL right side's source (else derived)
      pairedWith: null,     // the left image a /diff open established the pair on
    },
    variations: { open: false, images: [], key: null }, // modal session
    infoOverlay: { open: false, name: "", meta: null }, // anchor ⓘ params
    chips: [],            // status stack: { slot, kind, msg }
    metaPending: 0,
    drafts: {},           // active unsaved note text, backed by identity-scoped local storage
  });

  const sourceRecords = makeSourceRegistry({
    judgmentPrefs: () => st.judgmentPrefs,
    createRecord: (id, source) => ({ id, address: source.address, incarnation: source.incarnation,
      epoch: source.sourceVersion?.epoch, writes: 0, revision: 0,
      confirmed: { pinned: !!source.pinned, autoRefresh: !!source.autoRefresh, sourceVersion: source.sourceVersion },
      writeTask: Promise.resolve(), freshness: makeSourceFreshness() }),
    onRetire: record => {
      record.freshness.retire();
      retireSourceDrafts(record);
      if (record.offlineSlot) actions.status.clear(record.offlineSlot);
    },
  });
  const hostsView = sourceRecords.hosts;
  const [sourcesReady, setSourcesReady] = createSignal(false);
  let resolveMembership;
  const membershipReady = new Promise(resolve => { resolveMembership = resolve; });
  const markSourcesReady = () => { setSourcesReady(true); resolveMembership(); };
  const noSources = createMemo(() => sourcesReady() && Object.keys(hostsView()).length === 0);

  // UI state tree — separate reactive graph, moves here as directed
  const [uiSt, setUiSt] = createStore({
    info: { split: 0.66 }, // info panel: images/nodes split, divider-adjusted
    // collapsed metadata groups: { [group]: true } — persisted
    infoGroups: (() => {
      try { return JSON.parse(localStorage.getItem("kosmozoo.infoGroups.v1")) ?? {}; }
      catch { return {}; }
    })(),
  });

  // scalar atoms
  const [host, setHost] = createSignal(null);
  const [appVersion, setAppVersion] = createSignal("");
  const runtimeIdentity = makeRuntimeIdentity({
    read: async options => formatVersion((await api.runtime(options))?.app ?? {}),
    publish: setAppVersion,
  });
  const [sourceDelivery, setSourceDelivery] = createSignal(subscribeSources ? "connecting" : "explicit");
  const [nativeViewport, setNativeViewport] = createSignal({ magnified: false, rect: null });
  const nativeMagnification = () => nativeViewport().magnified;
  const [acquisitionRevision, setAcquisitionRevision] = createSignal(0);
  const [listedMetadata, setListedMetadata] = createSignal(null);
  let sourceSession = null, selectionGeneration = 0, disposed = false;
  const settingsPersistence = makeSettingsPersistence({
    save: (ns, patch) => api.setSettings(ns, patch),
    report: message => actions.status.error(message),
    clear: slot => actions.status.clear(slot), isLive: () => !disposed,
  });
  const keyEdits = makeEditGeneration(() => !disposed);
  let keyResetReadSlot = null;
  function saveSetting(ns, patch, label, retained = true) {
    return settingsPersistence.patch(ns, patch, { label, retained });
  }
  function sourceFailure(error, name, operation, live = !disposed) {
    return mutationFailure(error, { label: `Source ${name} ${operation}`, retained: false },
      message => actions.status.error(message), live);
  }
  async function saveKeys(patch, ticket, message) {
    const result = await saveSetting("core.keys", patch, "Key bindings");
    if (result.ok && !result.stale && keyEdits.current(ticket)) actions.status.info(message);
    return result;
  }
  const railArrivals = makeRailArrivals();
  const exposure = makeFeedExposure();
  let faviconOwner = null, faviconGeneration = 0;
  const ownsSession = (s) => !!s && !disposed && sourceSession === s &&
    host() === s.id && hostsView()[s.id]?.address === s.address && sourceRecords.get(s.id) === s.source;

  function beginSourceSession(id) {
    railArrivals.retire();
    retireFeedScroll();
    clearTimeout(sourceSession?.retryTimer);
    setSt("metaPending", 0);
    sourceSession = { id, address: hostsView()[id]?.address, source: sourceRecords.get(id), generation: ++selectionGeneration,
      loading: true, requested: 1, completed: 0, refreshTask: null, retryTimer: null, errors: 0 };
    setListedMetadata(null);
    acquisition.setContext(sourceSession);
    metadata.setContext(sourceSession);
    inlineTargets.clear();
    sizes_.setContext(sourceSession);
    setAcquisitionRevision((v) => v + 1);
    return sourceSession;
  }
  const [current, setCurrentSig] = createSignal(null); // { remote, image } | null
  const [currentStack, setCurrentStack] = createSignal([]); // trail, oldest first
  const [filter, setFilter] = createSignal(emptyFilter());
  const filterSummary = createMemo(() => filterConditions(filter()).map(c => c.label));
  const parameterCondition = createMemo(() => {
    const { parameter, parameterMode, parameterValue } = filter();
    const condition = { parameter, parameterMode, parameterValue };
    return hasParameterCondition(condition) ? condition : null;
  }, null, { equals: (a, b) => a?.parameter === b?.parameter && a?.parameterMode === b?.parameterMode && a?.parameterValue === b?.parameterValue });
  const parameterQuery = createMemo(() => {
    const listed = listedMetadata(), condition = parameterCondition();
    return condition && listed && api.parameterMatches && ownsSession(listed.owner) ? { ...listed, condition } : null;
  }, null, { equals: (a, b) => a?.owner === b?.owner && a?.condition === b?.condition && a?.version === b?.version });
  const [parameterReply, setParameterReply] = createSignal(null);
  const acceptedParameterMatch = createMemo(() => {
    const query = parameterQuery(), reply = parameterReply();
    return query && reply?.query.owner === query.owner && reply.query.condition === query.condition ? reply : null;
  });
  const emptyMatches = new Set();
  const visibility = createMemo(previous => {
    const owner = listedMetadata()?.owner, query = parameterQuery(), reply = acceptedParameterMatch();
    // A first match reply replaces one same-source projection with another.
    // Emptying the feed in between would clamp its scroll offset and let
    // scroll settle select a different entry even when current still matches.
    if (query && !reply && previous?.owner === owner) return previous;
    return { owner, predicate: compileVisibility({
      prefs: st.judgmentPrefs, filter: filter(),
      parameterMatches: query ? reply?.names ?? emptyMatches : undefined,
    }) };
  });
  // Catalogue reads belong to the open menu's reactive lifetime. A closed
  // filter must not walk the inventory on every background metadata landing.
  const filterParameters = () => [...new Set([...parameterNames(st.images), ...registryParameterNames(st.nodesRegistry)])].sort();
  function filterLoading() {
    if (!parameterCondition()) return 0;
    const query = parameterQuery(), reply = acceptedParameterMatch();
    if (query) return reply?.query === query ? reply.pending : Math.max(1, reply?.pending ?? 0);
    return folderView().filter(i => !st.images[i].meta && !st.images[i].extracted).length;
  }
  const [selectedFolder, setSelectedFolder] = createSignal("");
  let sourceBrowse, browseRevision = 0, browseTarget = { folder: "", current: undefined, filter: "" };
  let parameterBrowse = null;
  let sourceSelection;
  const [selectionRevision, setSelectionRevision] = createSignal(0);
  const selectionChanged = () => setSelectionRevision(value => value + 1);
  const selected = createMemo(() => {
    selectionRevision();
    const id = host(), names = new Set(sourceSelection?.names(id, hostsView()[id]?.address) ?? []);
    return Object.fromEntries(st.images.filter(image => image.host === id && names.has(image.filename)).map(image => [image.id, true]));
  });
  const [browseRestore, setBrowseRestore] = createSignal(null);
  const [hostMenuOpen, setHostMenuOpen] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [confirmDelete, setConfirmDelete] = createSignal(null); // { image } | { images }
  const [keysPanelOpen, setKeysPanelOpen] = createSignal(false);
  const [capturing, setCapturing] = createSignal(null); // action id awaiting a keypress
  // Layers are command references and opaque registrations. Input-policy
  // eligibility/decline is separate from action results; an accepted modal
  // request consumes Escape even if its owner later cancels it.
  const [keyLayers, setKeyLayers] = createSignal([]);
  const [keysFilter, setKeysFilter] = createSignal("");
  const [menuFilter, setMenuFilter] = createSignal("");
  const [anchorPaneWidth, setAnchorPaneWidth] = createSignal(300); // px, divider-adjusted, persisted
  // the feed's scroll container — Grid hands it over via feed.register; a
  // signal so late registration still lands
  const [feedScrollEl, setFeedScrollEl] = createSignal(null);
  // the feed's virtualizer — the scroll-state data source (visible range,
  // total size); components derive from it instead of walking the DOM
  const [feedVirtualizer, setFeedVirtualizer] = createSignal(null);
  const preference = candidatesViewPreference(storage);
  const [candidatesPrefs, setCandidatesPrefs] = createSignal(preference.read());
  const candidatesView = () => candidatesPrefs().mode;
  const gridTileSize = () => candidatesPrefs().tileSize;
  const [gridRegistration, setGridRegistration] = createSignal(null);
  const [candidateLanding, setCandidateLanding] = createSignal(null);
  // a divider drag is in flight — App renders the body-level cursor class
  // from this ONE signal : no component touches document.body directly)
  const [resizing, setResizing] = createSignal(false);

  // right-column space + details layout — persisted (workspaceState contract).
  // Read once at construction: the persisted space must be set before the
  // first paint of the pane.
  const spaces = makeWorkspaceSpaces((() => { try { return localStorage.getItem("kosmozoo.workspace.v1") ?? "details"; } catch { return "details"; } })());
  const [workspace, setWorkspaceSig] = createSignal("details");
  const [spacesRevision, setSpacesRevision] = createSignal(0);
  const [infoLayout, setInfoLayoutSig] = createSignal((() => {
    try {
      const l = localStorage.getItem("kosmozoo.infoLayout.v1");
      return l === "rev" || l === "stacked" || l === "stacked-rev" ? l : "split";
    } catch { return "split"; }
  })());

  // --- fields derivation (registry) --------------------------------------------
  const fieldsList = createMemo(() => fieldList(st.nodesRegistry));

  // --- feed view: filter + judgment visibility, derived -----------------------
  // view = display order of image indices (filtered + visible)
  const folderView = createMemo(() => {
    const folder = selectedFolder(), out = [];
    for (let i = 0; i < st.images.length; i++) if (inFolder(st.images[i].filename, folder)) out.push(i);
    return out;
  });
  const view = createMemo(() => {
    const matches = visibility().predicate;
    const out = [];
    for (const i of folderView()) {
      const img = st.images[i];
      if (!matches(img)) continue;
      out.push(i);
    }
    return out;
  });

  // --- current pointer + trail -------------------------------------------------
  // A { remote, image } pointer → its feed entry (anchors are not feed
  // entries) — the ONE derivation; components used to each carry their own
  // copy of this find . Indexed by the (host, filename) map next to
  // imageIdxById — never a scan.
  function entryFor(c) {
    if (!c || c.remote === "anchor") return null;
    const idx = fileIndex(c.remote, c.image);
    return idx < 0 ? null : { index: idx, entry: st.images[idx], collection: c.remote };
  }
  // the current feed entry: { index, entry, collection } | null
  const currentEntry = createMemo(() => entryFor(current()));
  // the current entry's discovered node images (Header's layout switcher and
  // the details pane read the SAME derivation)
  const currentNodeImages = createMemo(() => {
    const ce = currentEntry();
    return ce ? nodeImages(ce.entry.meta ?? null, ce.entry.host) : [];
  });

  // the comparator's pair: feed current × right-pane current (the right side
  // follows the workspace space — anchors, or the info panel's node images)
  const diffPair = createMemo(() => pairSides({
    current: current(),
    workspace: workspace(),
    anchors: st.anchors,
    anchorName: st.diff.anchorName,
    nodeImages: workspace() === "details" ? currentNodeImages() : [],
    infoFile: st.diff.infoFile,
    infoSource: st.diff.infoSource,
    host: host(),
  }));
  const differenceReason = createMemo(() => [diffPair().a, diffPair().b].some(side =>
    side && (mediaKind(side.file ?? side.image) ?? "image") !== "image") ? "difference mode compares still images" : null);
  const diffSubject = createMemo(() => diffPair()[st.diff.subject]);
  const diffKind = createMemo(() => mediaKind(diffPair().a?.file) ?? "image");
  const diffViews = createMemo(() => workbenchViews(diffKind()));
  const [displayReader, setDisplayReader] = createSignal(null);
  // Only A is feed-owned: B can name the same output through Details, but
  // that doesn't turn a right-pane image into the feed subject.
  const intendedFeedEntry = () => columnForSide(st.diff.subject) === "feed" &&
    current()?.remote === host() ? currentEntry()?.entry : null;
  const viewerFeedbackEntry = createMemo(() => {
    // The display guard can retain the previous frame while the feed pointer
    // advances. Resolve the painted identity, not the pending navigation.
    if (!st.diff.open || columnForSide(st.diff.subject) !== "feed") return null;
    const resource = displayReader()?.()?.[st.diff.subject]?.resource;
    if (!resource || resource.session !== st.diff.session || resource.kind !== "output" || resource.source !== host()) return null;
    const entry = entryFor({ remote: resource.source, image: resource.name })?.entry;
    const live = entry && resolveSide({ source: entry.host, file: entry.filename });
    return live && live.src === resource.src && live.stamp === resource.stamp ? entry : null;
  });
  const diffPresentation = createMemo(() => workbenchPresentation({
    kind: diffKind(), mode: st.diff.mode, paired: !!diffPair().b,
    activeOpacity: st.diff.activeOpacity, diffOpacity: st.diff.diffOpacity,
    differenceReason: differenceReason(), open: st.diff.open,
    shownFeedEntry: !!viewerFeedbackEntry(), intendedFeedEntry: !!intendedFeedEntry(),
  }));
  createEffect(() => {
    if (!diffViews().some(view => view.mode === st.diff.mode) || (differenceReason() && st.diff.mode === "difference")) {
      setSt("diff", "mode", defaultWorkbenchView(diffKind()));
    }
  });
  const prepareDiffOpen = () => {
    setSt("diff", "session", n => n + 1);
    setSt("diff", "mode", defaultWorkbenchView(diffKind()));
    setSt("diff", "views", reconcile({}));
  };

  // a B side pinned to the current graph's node images dies with that graph:
  // when the feed current moves to a DIFFERENT image, a stale infoFile
  // resets to the new graph's first (or nothing) — /diff-URL sides included.
  // The reset is gated on the pointer's IDENTITY changing, and skips the
  // pointer move a /diff open established the pair on (pairedWith).
  createEffect(on(
    () => (current() ? `${current().remote}:${current().image}` : null),
    (key, prevKey) => {
      const f = st.diff.infoFile;
      if (!f || key === prevKey) return;
      if (st.diff.infoSource && st.diff.open && typeof location !== "undefined" && location.pathname === "/diff") return;
      if (st.diff.pairedWith === key) return; // the establishing move
      setSt("diff", "pairedWith", null);
      const imgs = currentNodeImages();
      const s = st.diff.infoSource;
      if (!imgs.some((im) => im.file === f && (s == null || im.source === s))) {
        setSt("diff", "infoFile", imgs[0]?.file ?? null);
        setSt("diff", "infoSource", imgs[0]?.source ?? null);
      }
    },
  ));

  // The current pointer never names an entry the feed has hidden. This is
  // the ONE guard — enforced against the view, never per action: a vote, a
  // pref toggle, a filter, or any future visibility rule all land here by
  // construction. Deletion calls the same guard with pre-delete indices
  // so the removed entry still has a position in the newest-first feed.
  let lastFeedDirection = 1; // Older until the first actual movement.
  function guardCurrentVisibility(v = view()) {
    if (st.inventory.loading || sourceSession?.pendingBrowse) return;
    if (parameterQuery() && !acceptedParameterMatch()) return;
    if (parameterBrowse) {
      const { owner, revision, target } = parameterBrowse;
      parameterBrowse = null;
      if (ownsSession(owner) && revision === browseRevision) {
        untrack(() => {
          restoreBrowse(batch(() => applyBrowseTarget(target)));
          mirrorCurrentHash();
        });
        return;
      }
    }
    const c = current();
    if (!c?.image || c.remote !== host()) return;
    if (!st.images.length) return;
    const idx = findByFile(c.image);
    // Track view/current, not preference or the scrolling direction.
    const direction = untrack(() => st.ui.nextImage === "older" ? 1 : st.ui.nextImage === "newer" ? -1 : lastFeedDirection);
    const next = nextVisibleNeighbour(v, idx, direction);
    if (next === idx) return;
    untrack(() => batch(() => {
      if (next == null && diffPresentation().feedContinuation) setSt("diff", "open", false);
      transitionCurrent(next == null ? null : st.images[next].id, { land: true, push: false });
    }));
  }
  createEffect(() => { guardCurrentVisibility(); });

  // Trail bound: a scroll-through-the-feed session turns over the pointer
  // constantly — the stack is a bounded window, not a full history.
  const STACK_CAP = 200;

  // The single writer for current. On an actual change the replaced pointer
  // goes onto the stack (oldest first) unless push is false (deletion
  // navigation: the outgoing pointer is dead, it must not linger).
  function persistBrowse() {
    const s = sourceSession, c = current();
    if (!ownsSession(s) || !s.inventoryReady || (c && c.remote !== host())) return;
    sourceBrowse?.set(s.id, { address: s.address, folder: selectedFolder(), current: c?.image ?? null });
  }

  function assignCurrent(next, { push = true, persist = true, intent = true, widen = intent } = {}) {
    if (next?.image && next.remote === host()) {
      const idx = fileIndex(next.remote, next.image);
      if (idx >= 0) next = { remote: next.remote, image: st.images[idx].filename };
    }
    const prev = current();
    if (push && prev && (prev.remote !== next?.remote || prev.image !== next?.image)) {
      const stack = [...currentStack(), prev];
      if (stack.length > STACK_CAP) stack.shift();
      setCurrentStack(stack);
    }
    batch(() => {
      if (widen && next?.remote === host() && next.image && !inFolder(next.image, selectedFolder())) setSelectedFolder("");
      setCurrentSig(next ?? null);
      if (intent) {
        browseRevision++;
        setAcquisitionRevision((v) => v + 1);
        setBrowseRestore(null);
        if (!next || next.remote === host()) {
          browseTarget = { folder: selectedFolder(), filter: filter(), current: next?.image ?? null };
        }
      }
    });
    if (persist) persistBrowse();
  }

  function transitionCurrent(id, { land, push = true }) {
    const entry = st.images[imageIdxById().get(id)];
    batch(() => {
      retireFeedScroll();
      assignCurrent(entry ? { remote: entry.host, image: entry.filename } : null, { push });
      mirrorCurrentHash();
      if (land && entry && !st.diff.open) restoreBrowse(currentEntry()?.index ?? -1, { transition: true });
    });
  }

  // Walk the trail back: the popped entry leaves the stack (a back-navigation,
  // not a change — the outgoing pointer is NOT pushed). Returns the popped
  // pointer, or null when the trail is empty (current untouched then).
  function popCurrent() {
    const stack = currentStack();
    if (!stack.length) return null;
    const prev = stack[stack.length - 1];
    persistBrowse();
    setCurrentStack(stack.slice(0, -1));
    if (prev.remote !== host() && Object.hasOwn(hostsView(), prev.remote)) {
      actions.hosts.select(prev.remote, { target: { ...rememberedTarget(prev.remote), current: prev.image, explicit: true }, historyMode: "replace" });
    } else {
      assignCurrent(prev, { push: false });
      mirrorCurrentHash();
    }
    return prev;
  }

  // The URL hash MIRRORS current (replaceState → no hashchange loop).
  // Anchors are not feed URLs, so they are not mirrored.
  function mirrorCurrentHash(mode = "replace") {
    const c = current();
    if (typeof location === "undefined" || typeof history === "undefined" || !host() || c?.remote === "anchor") return;
    const context = { folder: selectedFolder(), filter: filter(), search: location.search ?? "" };
    let want;
    if (location.pathname === "/diff") {
      if (!st.diff.open) return; // route adoption establishes both sides first
      const pair = diffPair();
      if (pair.a && pair.b) want = diffUrl(pair.a, pair.b, { ...context, subject: st.diff.subject });
      else return;
    } else want = feedUrl(host(), c?.remote === host() ? c.image : null, context);
    if ((location.pathname ?? "/") + (location.search ?? "") + (location.hash ?? "") !== want) {
      if (mode === "push") history.pushState({ kzBrowse: 1 }, "", want);
      else history.replaceState(history.state, "", want);
    }
  }

  // Exact canonical addresses win. A legacy host# reference is only a fallback
  // when that exact name is absent; real host# filenames never get rekeyed.
  function fileIndex(remote, file) {
    if (!file) return -1;
    const map = imageIdxByFile(), exact = map.get(`${remote}:${file}`);
    if (exact !== undefined) return exact;
    const prefix = remote + "#";
    return map.get(`${remote}:${file.startsWith(prefix) ? file.slice(prefix.length) : prefix + file}`) ?? -1;
  }

  function findByFile(file) {
    if (!file) return -1;
    return fileIndex(host(), file);
  }

  // one resolver for every source kind; new feeds plug in here. Accepts
  // either a {source,file} side or a current {remote,image} pointer.
  function resolveSide(side) {
    if (!side) return null;
    const source = side.source ?? side.remote;
    const file = side.file ?? side.image;
    const parsed = parseResourceSource(source);
    if (!parsed) return null;
    const collection = parsed.anchor ? source : parsed.collection;
    const kind = parsed.anchor ? "output" : parsed.root;
    const record = sourceRecords.get(collection);
    const index = kind === "output" && source !== "anchor" ? fileIndex(source, file) : -1;
    const hash = index >= 0 ? st.images[index].hash : null;
    const identity = { source, collection, kind, name: file, session: st.diff.session,
      ...(isContentHash(hash) ? { hash } : {}),
      stamp: record ? JSON.stringify([record.address, record.epoch, record.incarnation]) : null };
    if (source === "anchor") {
      const a = st.anchors.find((x) => x.name === file);
      return a ? { ...identity, name: a.name, src: a.src, meta: a.meta ?? null } : null;
    }
    // referenced input/temp images (node references from the info panel):
    // the side source names that root ("input:<host>", "temp:<host>")
    if (kind !== "output") {
      const h = collection;
      if (!Object.hasOwn(hostsView(), h)) return null;
      return {
        ...identity,
        name: file,
        host: h,
        src: api.entryBytesUrl(h, file, { kind }),
        meta: null,
      };
    }
    if (Object.hasOwn(hostsView(), source)) {
      return {
        ...identity,
        name: file,
        host: source,
        src: index >= 0 ? outputDisplayUrl(st.images[index]) : api.entryBytesUrl(source, file),
        meta: null,
      };
    }
    return null;
  }

  function canCompareSide(side) {
    return mediaKind(side?.file ?? side?.image) !== "archive";
  }

  function nextWorkbenchFeedIndex(dir) {
    const index = findByFile(current()?.image);
    if (index < 0) return null;
    const order = view();
    let position = order.indexOf(index) + dir;
    while (order[position] != null && entryKind(st.images[order[position]]) === "archive") position += dir;
    return order[position];
  }

  // --- feed seams (the Grid registers its handles here) -------------------------
  const seams = { virtualizer: null };
  const [feedRegistration, setFeedRegistration] = createSignal(null);
  let lastAcquisition = null;
  // the scroll-activity seam: while a gesture is active the feed renders and
  // the rail tracks — the model (current selection, snap tidy) moves only at
  // settle. One debounce, owned here; Grid just calls feed.scrolled(top) per
  // scroll event.
  const [feedActivity, setFeedActivity] = createSignal("settled");
  // the feed's scroll position — Grid's scroll handler is the ONLY writer;
  // the rail's wave bounds are the other consumer (one signal, both consumers)
  const [feedScrollTop, setFeedScrollTop] = createSignal(0);
  // Applied coordinates can lead native event publication (or be coalesced).
  // Direction is measured from the last applied write/event, not presentation.
  let feedMotionOrigin = 0;
  let absoluteFeedWrites = 0;
  // Presentation consumers follow actual motion, not coordinate rebasing.
  // Classification stays with this scroll owner, shared with current/settle.
  const [feedMotionRevision, setFeedMotionRevision] = createSignal(0);
  // a programmatic scroll in flight (the snap's quiet window) — a store
  // signal, set by restoreToIndex/scrollTop/the settle tidy, read by settle;
  // no module global 
  const [programmaticScrollUntil, setProgrammaticScrollUntil] = createSignal(0);
  const scrollQuiet = () => Date.now() < programmaticScrollUntil();
  const quietScrolls = (ms = SNAP_QUIET_MS) =>
    setProgrammaticScrollUntil(Math.max(programmaticScrollUntil(), Date.now() + ms));
  // a COMPENSATION scroll (landing/merge) is not motion at all: the settle
  // it triggers must not reassign current — the scroll exists to preserve
  // position, and with sub-card estimate error the viewport-middle pick
  // would hop. Restoring the already-current entry also keeps current;
  // different-entry reveals and offset restores still track the stopped range.
  const [suppressSettleCurrent, setSuppressSettleCurrent] = createSignal(false);
  const programmaticMotion = makeProgrammaticMotion();
  let landingPriority = null; // the transition's DOM write, through the current render turn
  let feedSettleTimer = 0;
  let pendingFeedSettle = null; // ownership of this debounce, never a preview ID
  let gestureStart = null; // scrollTop at the gesture's origin
  const FEED_SETTLE_MS = 150;
  const wheelArbiter = makeWheelArbiter(performance.now());
  let wheelHoldTimer = 0;
  let pendingWheelDirection = 0;

  function expectWheelTravel(dy) {
    const col = feedScrollEl();
    if (col && (dy < 0 ? col.scrollTop > 0 : dy > 0 && col.scrollTop < col.scrollHeight - col.clientHeight)) {
      pendingWheelDirection = Math.sign(dy);
      cancelTransitionLanding();
      // A wheel supersedes an index landing before native travel is applied.
      // Leave offset-based smooth glides alone: their wheel policy is separate.
      const vz = feedVirtualizer();
      if (vz?.scrollState?.index != null) {
        vz.scrollToOffset(col.scrollTop, { behavior: "instant" });
        feedMotionOrigin = col.scrollTop;
      }
    }
  }

  function releaseFeedWheel(delta) {
    const col = feedScrollEl();
    if (!col || !delta) return;
    // Accepted wheel motion is user travel, not a restore or compensation.
    setBrowseRestore(null);
    setProgrammaticScrollUntil(0);
    expectWheelTravel(delta.dy);
    const applied = writeFeedOffset("user", el =>
      el.scrollTo({ top: el.scrollTop + delta.dy, left: el.scrollLeft + delta.dx, behavior: "instant" }));
    // Unlike native wheels, released travel is already applied by this owner.
    // Record it now; its later event has zero displacement from the new origin.
    if (applied) recordFeedDirection(Math.sign(applied), feedScrollContext());
  }

  function feedWheel({ media, ctrl, dx, dy, cancelable = true }) {
    const now = performance.now();
    const result = wheelArbiter.wheel({ now, media: media && (ctrl || cancelable), ctrl, dx, dy });
    if (result.prevent || result.pinch) {
      clearTimeout(wheelHoldTimer);
      wheelHoldTimer = 0;
    }
    if (result.pinch) {
      // Retire the actual baseline owners: pending restore, settle, native
      // smooth motion and the virtualizer's retained landing target. No rewind.
      const col = feedScrollEl();
      setBrowseRestore(null);
      batch(retireFeedScroll);
      quietScrolls();
      writeFeedOffset("restore", col => feedVirtualizer()?.scrollToOffset(col.scrollTop, { behavior: "instant" }));
    } else if (result.release) releaseFeedWheel(result.release);
    else if (result.deadline != null) {
      wheelHoldTimer = setTimeout(() => {
        wheelHoldTimer = 0;
        releaseFeedWheel(wheelArbiter.tick(performance.now()));
      }, Math.max(1, Math.ceil(result.deadline - performance.now())));
    } else if (!result.prevent && !ctrl) expectWheelTravel(dy);
    return result;
  }

  function retireFeedScroll() {
    pendingWheelDirection = 0;
    clearTimeout(wheelHoldTimer);
    wheelHoldTimer = 0;
    wheelArbiter.reset(performance.now());
    clearTimeout(feedSettleTimer);
    feedSettleTimer = 0;
    pendingFeedSettle = null;
    gestureStart = null;
    programmaticMotion.retire();
    setSuppressSettleCurrent(false);
    setFeedActivity("settled");
  }

  const validAcquisitionContext = (scheduled) => !!scheduled && ownsSession(scheduled.session) &&
    scheduled.session.inventoryReady && !scheduled.session.pendingBrowse &&
    !st.inventory.loading && scheduled.revision === browseRevision &&
    scheduled.virtualizer === feedVirtualizer() && scheduled.col === feedScrollEl();
  const validScrollContext = (scheduled) => validAcquisitionContext(scheduled) &&
    scheduled.commitEligible !== false && scheduled.kind !== "clamp" && !scheduled.session.loading;

  function feedMarkerEntryId() {
    const committed = currentEntry()?.entry.id ?? null;
    if (feedActivity() !== "scrolling" || st.diff.open || suppressSettleCurrent() ||
        !validScrollContext(pendingFeedSettle)) return committed;
    const col = feedScrollEl(), vz = feedVirtualizer();
    return col && vz ? selectFeedTarget(vz.getVirtualItems(), feedScrollTop(), col.clientHeight, {
      entryAt: feedEntryAt, scrollHeight: col.scrollHeight, totalCount: entriesWithKnownSize().length,
    }) ?? committed : committed;
  }

  function publishFeedScroll(top, kind) {
    feedMotionOrigin = top;
    if (top !== feedScrollTop() && kind !== "compensation" && kind !== "landing" && kind !== "clamp") setFeedMotionRevision(v => v + 1);
    setFeedScrollTop(top);
  }

  function feedScrollContext() {
    return { session: sourceSession, revision: browseRevision,
      virtualizer: feedVirtualizer(), col: feedScrollEl(), commitEligible: !sourceSession?.loading };
  }

  function recordFeedDirection(direction, scheduled) {
    if (validScrollContext(scheduled) && !st.diff.open && !suppressSettleCurrent() &&
        (!scrollQuiet() || direction === pendingWheelDirection)) lastFeedDirection = direction;
    pendingWheelDirection = 0;
  }

  function feedScrolled(top) {
    if (disposed) return;
    wheelArbiter.scrolled(performance.now());
    top = top ?? feedScrollEl()?.scrollTop ?? 0;
    const scheduled = feedScrollContext();
    if (!validAcquisitionContext(scheduled)) {
      batch(() => { const kind = programmaticMotion.classify(top); retireFeedScroll(); publishFeedScroll(top, kind); });
      return;
    }
    const direction = Math.sign(top - feedMotionOrigin);
    const request = browseRestore();
    const col = scheduled.col;
    const max = col ? Math.max(0, col.scrollHeight - col.clientHeight) : NaN;
    if (request?.transitionMode === "feed" && col) {
      // The shrinking layout can clamp the viewport before the target has a
      // size. Classify the clamp as part of the pending landing, not travel.
      if (isLayoutClamp(request.top, top, max)) {
        request.top = max;
        programmaticMotion.expect(max, "landing");
        setSuppressSettleCurrent(true);
      }
    }
    const kind = isLayoutClamp(feedMotionOrigin, top, max) ? "clamp" : programmaticMotion.classify(top);
    scheduled.kind = kind;
    if (kind === "user" && direction) {
      cancelTransitionLanding();
      if (!scrollQuiet() && !suppressSettleCurrent()) setBrowseRestore(null);
      // Native and deferred wheels both count after observed travel, even
      // while the snap quiet period still protects an earlier restore.
      recordFeedDirection(direction, scheduled);
    }
    clearTimeout(feedSettleTimer);
    pendingFeedSettle = scheduled;
    batch(() => {
      if (feedActivity() !== "scrolling") {
        setFeedActivity("scrolling");
        gestureStart = feedScrollEl()?.scrollTop ?? 0;
        lastAcquisition = null;
        // the src window freezes mid-gesture: a 200-card sweep fires nothing
        window_.freeze();
      }
      publishFeedScroll(top, kind);
    });
    feedSettleTimer = setTimeout(() => feedSettle(scheduled), FEED_SETTLE_MS);
  }

  // the settle pipeline — does exactly: (1) current from the stopped
  // range, (2) the snap tidy (pure; the quiet window is the store signal),
  // (3) resolveAhead for the new range, (4) want for it. No mid-gesture meta
  // buffer — meta patches never change geometry (size is listing data), so
  // they apply on arrival ( dead). No bottom guard — with exact estimates
  // getTotalSize is exact ( dead).
  function feedSettle(scheduled) {
    if (pendingFeedSettle !== scheduled) return; // cannot cancel a newer callback
    if (!validAcquisitionContext(scheduled)) { batch(retireFeedScroll); return; }
    const col = feedScrollEl();
    const vz = feedVirtualizer();
    if (!col || !vz) { batch(retireFeedScroll); return; }
    // 1. current selection — a consequence of a STOPPED scroll. A settle
    // triggered by a COMPENSATION scroll (landing/merge) must not reassign:
    // the scroll exists to preserve position, and with sub-card estimate
    // error the viewport-middle pick hops to the wrong card
    batch(() => {
      if (validScrollContext(scheduled) && !suppressSettleCurrent()) {
        actions.current.settleFromRange(vz.getVirtualItems(), col.scrollTop, col.clientHeight, col.scrollHeight);
      }
      feedSettleTimer = 0;
      pendingFeedSettle = null;
      if (scheduled.kind !== "clamp") programmaticMotion.retire();
      // A prior write's settle may run after wheel admission but before its
      // travel. Only observed travel or context retirement consumes that wheel.
      // A clamp can replace a compensation's settle, but only a pending
      // landing still owns protection after that clamp has settled.
      if (!programmaticMotion.hasLanding()) setSuppressSettleCurrent(false);
      setFeedActivity("settled");
    });
    // 2. snap tidy — small, directional, capped; never while a programmatic
    // scroll is in flight or the workbench is open
    const net = gestureStart == null ? 0 : col.scrollTop - gestureStart;
    gestureStart = null;
    if (scheduled.commitEligible && scheduled.kind !== "clamp" && !scrollQuiet() && !st.diff.open) {
      if (snapTidy(col, vz.getVirtualItems(), { direction: Math.sign(net), net }, smoothFeedOffset)) quietScrolls();
    }
    // The owned readiness reconciliation observes the final stopped geometry.
    setAcquisitionRevision((v) => v + 1);
  }

  // A COMPENSATION (landing/merge) re-bases the feed's coordinates so the
  // content under the viewport does not move. It is never gesture travel:
  // the store applies it and moves the gesture origin by exactly the applied
  // displacement, so the settle's net travel stays the user's own however late
  // its timer runs — a landing can never invite the snap tidy. No wall-clock
  // window takes part; the settle it triggers keeps current.
  function rebaseFeedVirtualizer() {
    const col = feedScrollEl(), vz = feedVirtualizer();
    if (col && vz) vz.scrollOffset = col.scrollTop;
  }

  function writeFeedOffset(kind, write, target) {
    const col = feedScrollEl();
    if (!col) return 0;
    const before = col.scrollTop;
    write(col);
    const applied = col.scrollTop - before;
    if (kind === "restore" || kind === "landing") {
      absoluteFeedWrites++;
      // Grid may already have rebased a not-yet-applied compensation. The
      // next virtual window belongs to this newer absolute write, even at a
      // clamp or while a smooth destination has not yet been applied.
      rebaseFeedVirtualizer();
    }
    if (target === undefined) feedMotionOrigin = col.scrollTop;
    // Instant writes read the applied offset, including any native clamp.
    // Smooth writes register their endpoint; progress uses the existing quiet policy.
    if (target !== undefined ? target !== before : applied) programmaticMotion.expect(target ?? col.scrollTop, kind);
    return applied;
  }

  function smoothFeedOffset(top) {
    const col = feedScrollEl();
    if (!col) return;
    const max = Math.max(0, col.scrollHeight - col.clientHeight);
    // Replace the virtualizer's retained landing as well as native motion;
    // a pending index reconciliation must not cancel this newer smooth target.
    writeFeedOffset("restore", () => feedVirtualizer()?.scrollToOffset(top, { behavior: "smooth" }), Math.min(top, max));
  }

  function compensateFeed(delta, count = absoluteFeedWrites) {
    if (count !== absoluteFeedWrites) { rebaseFeedVirtualizer(); return; }
    const col = feedScrollEl();
    if (!col || !delta || browseRestore()?.transitionMode || landingPriority) return;
    const applied = writeFeedOffset("compensation", el => { el.scrollTop += delta; });
    // No movement means no scroll event/settle to consume suppression.
    if (!applied) return;
    setSuppressSettleCurrent(true);
    if (gestureStart != null) gestureStart += applied;
  }

  function feedDiagnostics() {
    const request = browseRestore();
    return {
      motionOrigin: feedMotionOrigin, absoluteWrites: absoluteFeedWrites,
      pendingWheelDirection, activity: feedActivity(), suppressSettleCurrent: suppressSettleCurrent(),
      browseRestore: request ? { id: request.id, revision: request.revision,
        transitionMode: request.transitionMode, top: request.top } : null,
      pendingCompensation: feedRegistration()?.pendingCompensation?.() ?? null,
    };
  }

  function restoreToIndex(idx, { preserveCurrent = idx >= 0 && st.images[idx]?.id === currentEntry()?.entry.id } = {}) {
    if (idx < 0) return;
    // the virtualizer's index space is the size-known list (a subset of
    // view) — map into IT, not the view (they only coincide when every
    // entry's size is known)
    const knownPos = entriesWithKnownSize().indexOf(idx);
    if (knownPos < 0) return;
    if (candidatesView() === "grid") {
      const grid = gridRegistration();
      if (grid?.ready()) grid.reveal(knownPos);
      else queueCandidateLanding(st.images[idx].id);
      return;
    }
    // The core resolves a jump from its measurement memo, refreshed only when
    // read; a known-list change in this same turn would otherwise leave the
    // one scrollToIndex looking up a stale (or absent) item and silently not move.
    seams.virtualizer?.getMeasurements?.();
    // a programmatic center, not user scrolling — keep the snap from
    // immediately pulling the centered card back to the top edge
    quietScrolls();
    // A view swap is not browsing, including when centering clamps at an edge.
    const applied = writeFeedOffset(preserveCurrent ? "landing" : "restore",
      () => seams.virtualizer?.scrollToIndex(knownPos, { align: "center" }));
    if (preserveCurrent && applied) setSuppressSettleCurrent(true);
    wantRangeNow();
  }

  // --- shared acquisition and metadata lane -----------------------------------
  const acquisition = makeAcquisition();
  createEffect(() => {
    const query = parameterQuery();
    if (!query) {
      setParameterReply(null);
      return;
    }
    const key = Symbol("parameter-matches"), controller = new AbortController();
    let retry, delay = 1000;
    const valid = () => !controller.signal.aborted && parameterQuery() === query && ownsSession(query.owner);
    async function readParameterMatches() {
      try {
        const reply = await acquisition.submit({ key, resourceClass: "control", priority: "foreground", valid,
          run: ({ priority }) => api.parameterMatches(query.owner.id, query.condition, { priority, signal: controller.signal }) });
        if (!valid() || reply?.retired) return;
        if (!Array.isArray(reply?.names) || !Number.isSafeInteger(reply.pending) || reply.pending < 0) {
          throw new Error("Invalid parameter matches");
        }
        setParameterReply({ query, names: new Set(reply.names), pending: reply.pending });
      } catch {
        if (!valid()) return;
        retry = setTimeout(readParameterMatches, delay);
        delay = Math.min(delay * 2, 8000);
      }
    }
    onCleanup(() => {
      clearTimeout(retry);
      controller.abort();
      acquisition.cancel(key);
    });
    untrack(readParameterMatches);
  });
  createEffect(() => {
    const active = feedActivity() !== "settled" || resizing();
    untrack(() => acquisition.setGesture(active));
  });
  const metadata = makeMetadata({ acquisition, owns: ownsSession, batch,
    want: (...args) => api.want(...args), meta: (...args) => api.meta(...args),
    entry: (...args) => api.entryMeta(...args),
    nodes: options => api.nodes(options), status: options => api.prefetch(options),
    priorityFor: item => item.priority === "background" ? "background" : acquisition.priority(item.id),
    setPending: value => setSt("metaPending", value),
    setVersion: version => {
      const listed = listedMetadata();
      if (listed && listed.version !== version) setListedMetadata({ owner: listed.owner, version });
    },
    setNodes: registry => setSt("nodesRegistry", registry),
    setStatus: value => setSt("scraper", reconcile(value)),
    // The identities a reply may publish into: every entry, or the named ones.
    capture: (names) => {
      const identity = image => `${image.outputRevision}:${image.hash ?? ""}`;
      if (!names) return new Map(st.images.map(image => [image.filename, identity(image)]));
      const byId = imageIdxById(), out = new Map();
      for (const name of names) {
        const idx = byId.get(`${sourceSession.id}:${name}`);
        if (idx !== undefined) out.set(name, identity(st.images[idx]));
      }
      return out;
    },
    apply(name, meta, dims, owner, snapshot, outputRevision, extracted) {
      const idx = imageIdxById().get(`${owner.id}:${name}`);
      if (idx === undefined) return false;
      const image = st.images[idx];
      if (snapshot.get(name) !== `${image.outputRevision}:${image.hash ?? ""}` ||
          outputRevision != null && outputRevision !== image.outputRevision) return false;
      let graphChanged = false;
      if (shouldAdoptMetadata(image.meta, meta, extracted)) {
        graphChanged = !sameMetadata(image.meta, meta);
        setSt("images", idx, { ...(graphChanged && { meta }), hasMeta: true, extracted: true });
      }
      if (dims?.width && dims?.height && !(image.width && image.height)) {
        setSt("images", idx, { width: dims.width, height: dims.height });
      }
      return graphChanged;
    },
    // A shown entry's own record, fenced by the content identity it was read
    // for: a listing that knows different content refuses it.
    adopt(name, record, owner, identity, recordRevision) {
      const idx = imageIdxById().get(`${owner.id}:${name}`);
      if (idx === undefined) return false;
      const image = st.images[idx];
      if (record.outputRevision != null && record.outputRevision !== image.outputRevision) return false;
      if ((image.hash ?? "") !== identity || image.hash && record.hash && record.hash !== image.hash) return false;
      const patch = {};
      if (shouldAdoptMetadata(image.meta, record.meta, record.extracted)) {
        if (!sameMetadata(image.meta, record.meta)) patch.meta = record.meta;
        patch.hasMeta = true;
      } else if (!image.meta) patch.hasMeta = false;
      if ((record.meta || record.extracted) && !image.extracted) patch.extracted = true;
      if (Object.hasOwn(record, "generationTimeMs")) Object.assign(patch, { generationTimeMs: record.generationTimeMs, generationTimeRevision: recordRevision });
      if (record.width && record.height && !(image.width && image.height)) Object.assign(patch, { width: record.width, height: record.height });
      if (Object.keys(patch).length) setSt("images", idx, patch);
      return patch.meta ? "graph" : "applied";
    },
    needsEntry: image => !image.meta || image.generationTimeMs === undefined || image.generationTimeRevision !== image.recordRevision,
  });
  // The consumers of one entry — Details' current and its comparison — own
  // that entry's record through the metadata owner's direct path.
  createEffect(() => {
    const activity = sourceSession?.source?.activity;
    const recordRevision = `${activity?.epoch ?? ""}:${activity?.terminalRevision ?? 0}:${activity?.resyncRevision ?? 0}`;
    const entries = (workspace() === "details" ? [currentEntry()?.entry, entryFor(currentStack().at(-1) ?? null)?.entry] : [])
      .filter(Boolean).map(({ id, filename, hash, meta, extracted, generationTimeMs, generationTimeRevision }) => ({ id, filename, hash, meta: !!meta, extracted: !!extracted, generationTimeMs, generationTimeRevision, recordRevision }));
    untrack(() => metadata.show(entries));
  });

  function pollMetadata(s = sourceSession) {
    // An accepted inventory requests the selected window's metadata immediately.
    // Subsequent autonomous polls use the metadata lane's background default.
    return ownsSession(s) ? metadata.poll({ priority: "foreground" }) : Promise.resolve();
  }

  function wantRangeNow(viewportIds = [], { renew = false } = {}) {
    if (!ownsSession(sourceSession) || !sourceSession.inventoryReady) return [];
    const ids = view().map(index => st.images[index].id);
    const foreground = acquisition.setWindow({ ids, currentId: currentEntry()?.entry.id, viewportIds });
    const images = foreground.map(id => st.images[imageIdx(id)]).filter(Boolean);
    metadata.request(images, { renew });
    // Stage the complete foreground in one current-first order: known-size
    // srcs and unknown-size measurements share the same retained resources,
    // so neither adapter can consume every foreground slot ahead of the other.
    // Before the feed viewport is ready nothing can display: only a pending
    // browse restore's unknown sizes are measured, in that same order.
    const ready = untrack(() => feedFrame(feedRegistration())), restoring = untrack(browseRestore);
    for (const image of images) if (ready || restoring && !sizeKnown(image)) sizes_.request(image.id);
    return foreground;
  }

  async function requestBackgroundDimensions(s, entries, interest = "dimensions") {
    for (let position = 0; position < entries.length && ownsSession(s); position += 200) {
      const result = await acquisition.submit({ key: Symbol("dimension-interest"), resource: false,
        valid: () => ownsSession(s), run: () => metadata.request(entries.slice(position, position + 200),
          { interest, priority: "background" }) });
      if (result?.retired) return;
    }
  }

  // Parameter filtering needs metadata for candidates outside the filtered feed.
  // Retain that demand through the same bounded acquisition/metadata owner.
  createEffect(() => {
    const condition = parameterCondition(), indices = folderView(), loading = st.inventory.loading;
    if (condition && !loading) untrack(() => {
      if (ownsSession(sourceSession)) requestBackgroundDimensions(sourceSession, indices.map(i => st.images[i]), "full");
    });
  });

  // --- image list load -----------------------------------------------------------
  const judgments = makeJudgments({
    entryFor: (id) => st.images[imageIdx(id)],
    sourceFor: id => sourceRecords.get(id),
    isCurrent: target => !disposed && sourceRecords.get(target.host) === target.source,
    write: (collection, filename, patch, target) => api.setJudgment(collection, filename, patch, {
      origin: sourceOrigin(collection, target.source?.host), outputRevision: target.outputRevision,
    }),
    onError: (message) => actions.status.error(message),
    onDownVote(event) {
      if (disposed) { event.dispose(); return; }
      const subject = event.entries.length === 1 ? event.entries[0].filename : `${event.entries.length} images`;
      actions.status.action(`Down-voted ${subject}${st.judgmentPrefs.downvoteHides ? " (hidden)" : ""}`, {
        label: "Undo", ariaLabel: "Undo down-vote", invoke: event.undo, dispose: event.dispose,
      }, 5000);
    },
    apply(id, patch) {
      const idx = imageIdx(id);
      if (idx < 0 || !Object.keys(patch).length) return;
      batch(() => {
        if (!st.images[idx].judgment) setSt("images", idx, "judgment", {});
        for (const [field, value] of Object.entries(patch)) {
          // Reconciliation can install its target; the writer must keep its own snapshot.
          setSt("images", idx, "judgment", field,
            value && typeof value === "object" ? reconcile(structuredClone(value)) : value ?? undefined);
        }
      });
    },
  });

  function inventoryReply(reply, kind) {
    const skipped = reply?.skipped;
    if (skipped !== undefined && (!skipped || !Number.isSafeInteger(skipped.count) || skipped.count < 0 ||
        !Array.isArray(skipped.reasons) || skipped.reasons.some(item => !item || typeof item.reason !== "string" || !item.reason || !Number.isSafeInteger(item.count) || item.count <= 0) ||
        skipped.reasons.reduce((sum, item) => sum + item.count, 0) !== skipped.count)) throw new Error("Invalid skipped inventory records");
    if (!reply || !Array.isArray(reply.entries) || !Array.isArray(reply.folders) ||
        !reply.folders.includes("") || reply.folders.some((folder) => !isFolderPath(folder)) ||
        reply.entries.some((entry) => !entry || !isEntryName(kind, entry.name)) ||
        !["recursive", "root-only"].includes(reply.coverage) || !reply.subfolders ||
        typeof reply.subfolders.supported !== "boolean") {
      throw new Error("Invalid output inventory response");
    }
    return reply;
  }

  function matchingInventory(s, inventory) {
    // An injected inventory without arrival telemetry cannot acknowledge any
    // item. The real API adapter requires the negotiated modern envelope.
    if (inventory.origin === undefined && inventory.arrivals === undefined) return true;
    const record=s.source;
    return sameOrigin(inventory.origin, sourceOrigin(s.id, record?.host)) &&
      validItemArrivals(inventory.arrivals) && record.unseen.compatible(inventory.arrivals);
  }

  // All successful inventory reads share their acceptance responsibilities.
  // The first accepted read owns initial restoration, including after retry.
  function acceptInventory(s, inventory, read, before = new Map()) {
    if (!matchingInventory(s, inventory)) { judgments.endRead(read); throw new Error('Stale or foreign arrival inventory'); }
    const name = s.id, wasReady = s.inventoryReady;
    const floor = s.acceptedArrivalSeq ?? s.arrivalFloor;
    let idx = -1;
    const changedContent = [];
    batch(() => {
      if (s.source) {
        s.source.setReachability(true);
        if (s.source.offlineSlot) actions.status.clear(s.source.offlineSlot);
        s.source.offlineSlot = null;
      }
      setSt("images", reconcile(inventory.entries.map((e) => {
        const id = `${name}:${e.name}`, live = st.images[imageIdx(id)], start = before.get(id);
        const outputRevision = e.outputRevision ?? 0;
        const sameContent = live && outputRevision === live.outputRevision && !(e.hash && live.hash && e.hash !== live.hash);
        if (live && !sameContent) changedContent.push(id);
        const enriched = sameContent ? live : null;
        const meta = enriched?.meta && enriched.meta !== start?.meta ? enriched.meta : e.meta ?? enriched?.meta ?? null;
        return {
          id, host: name, filename: e.name, outputRevision,
          size: e.size ?? enriched?.size ?? null, hash: e.hash ?? enriched?.hash ?? null, state: e.state,
          meta,
          hasMeta: !!(meta || (enriched && start && enriched.hasMeta !== start.hasMeta
            ? enriched.hasMeta : e.hasMeta ?? enriched?.hasMeta)),
          extracted: e.extracted || !!enriched?.extracted,
          generationTimeMs: enriched?.generationTimeMs,
          generationTimeRevision: enriched?.generationTimeRevision,
          judgment: judgments.overlay(id, e.judgment, read, { host: name, outputRevision }),
          width: enriched?.width && enriched.width !== start?.width ? enriched.width : e.width ?? enriched?.width ?? null,
          height: enriched?.height && enriched.height !== start?.height ? enriched.height : e.height ?? enriched?.height ?? null,
          modified: e.modified ?? null,
          arrivalSeq: e.arrivalSeq ?? null,
        };
      })));
      retireStaleDrafts();
      restoreNoteDrafts();
      if (changedContent.length) {
        sizes_.reconcile();
        for (const id of changedContent) window_.replace(st.images[imageIdx(id)]);
      }
      if (inventory.coverage === "recursive" || s.source?.host.kind === "folder") {
        sourceSelection.prune(name, s.address, inventory.entries.map(entry => entry.name));
        selectionChanged();
      }
      s.inventoryReady = true;
      s.pendingBrowse = false;
      if (Number.isSafeInteger(inventory.metaVersion) && inventory.metaVersion >= 0 &&
          (!listedMetadata() || inventory.metaVersion > listedMetadata().version)) {
        setListedMetadata({ owner: s, version: inventory.metaVersion });
      }
      setSt("inventory", { revision: inventory.revision, coverage: inventory.coverage,
        folders: inventory.folders, subfolders: inventory.subfolders, skipped: inventory.skipped, loading: false });
      const c = current();
      if (!c || c.remote === name) {
        const pending = parameterBrowse?.owner === s && parameterBrowse.revision === browseRevision;
        idx = applyBrowseTarget(pending ? parameterBrowse.target : wasReady ? { ...browseTarget, ...liveBrowseTarget() } : browseTarget);
      }
      if (wasReady) setFeedMergeNonce((n) => n + 1);
      s.acceptedArrivalSeq = inventory.arrivals?.sequence ?? null;
      if (floor != null) railArrivals.stage(st.images
        .filter(image => image.arrivalSeq > floor && !["hidden", "gone"].includes(image.state))
        .map(image => image.id));
    });
    judgments.endRead(read);
    s.source?.acceptArrivals(inventory.arrivals);
    s.source?.observeInventory(inventory.arrivals?.sequence);
    exposure.invalidate();
    if (!wasReady) metadata.resume(inventory.metaVersion, s);
    mirrorCurrentHash();
    if (!wasReady) restoreBrowse(idx);
    else if (browseRestore()) restoreBrowse(findByFile(current()?.image));
    wantRangeNow([], { renew: true });
    requestBackgroundDimensions(s, st.images.slice());
  }

  function liveBrowseTarget() {
    const c = current();
    return { folder: selectedFolder(), filter: filter(), current: c?.remote === host() ? c.image : null };
  }

  function rememberedTarget(name) {
    const saved = sourceBrowse.get(name, hostsView()[name]?.address);
    return { folder: saved?.folder ?? "", current: saved ? saved.current : undefined, filter: "" };
  }

  function routeTarget(route) {
    return { folder: route.folder ?? "", filter: route.feedFilter ?? normalizeFilter(route.filter),
      current: route.view === "diff" ? route.left?.file ?? null : route.file, explicit: true };
  }

  function beginBrowse(target) {
    // The view change may make the browser clamp the scroll position; that
    // scroll is the navigation's own consequence, never user travel that
    // cancels its pending restore.
    quietScrolls();
    batch(() => {
      retireFeedScroll();
      browseRevision++;
      setAcquisitionRevision((v) => v + 1);
      setBrowseRestore(null);
      setCandidateLanding(null);
      browseTarget = { ...target, folder: hostsView()[host()]?.kind === "folder" ? "" : target.folder ?? "", filter: target.filter ?? "" };
      setSelectedFolder(browseTarget.folder); setFilter(normalizeFilter(browseTarget.filter));
    });
  }

  // Resolve only after a successful coherent listing. A remembered null is
  // deliberate; a missing/default image falls back within the retained scope.
  function applyBrowseTarget(target) {
    let idx = target.current ? findByFile(target.current) : -1;
    if (target.explicit && idx >= 0 && !inFolder(st.images[idx].filename, selectedFolder())) setSelectedFolder("");
    if (target.current !== null && parameterQuery() && !acceptedParameterMatch()) {
      parameterBrowse = { owner: sourceSession, revision: browseRevision, target };
      assignCurrent(idx >= 0 ? { remote: host(), image: st.images[idx].filename } : null, { intent: false, persist: false });
      return -1;
    }
    const visible = view();
    if (target.current === null) idx = -1;
    else if (idx < 0 || !visible.includes(idx)) idx = visible[0] ?? -1;
    assignCurrent(idx >= 0 ? { remote: host(), image: st.images[idx].filename } : null, { intent: false, persist: false });
    browseTarget = { ...target, ...liveBrowseTarget() };
    persistBrowse();
    return idx;
  }

  // A navigation restores once, when its selected entry has dimensions. This
  // is data-driven (no timer or repeated scroll), fenced by source and intent.
  function cancelTransitionLanding() {
    if (browseRestore()?.transitionMode) setBrowseRestore(null);
    landingPriority = null;
    if (!programmaticMotion.retire()) return;
    setSuppressSettleCurrent(false);
    setProgrammaticScrollUntil(0);
  }

  function restoreBrowse(idx, { transition = false } = {}) {
    if (idx < 0) return;
    const image = st.images[idx], position = view().indexOf(idx);
    if (position < 0) return;
    const known = sizeKnown(image);
    if (!transition && known) { cancelTransitionLanding(); restoreToIndex(idx); return; }
    setBrowseRestore({ id: image.id, session: sourceSession, revision: browseRevision,
      ...(transition && { transitionMode: candidatesView(), top: feedScrollEl()?.scrollTop }) });
    if (!known) {
      wantRangeNow();
      sizes_.resolveAhead(view(), position, position);
    }
  }

  function landCurrentTransition(request, index) {
    // Store and view effects can publish in either order after layout. The
    // explicit current landing wins over this render turn's compensation.
    landingPriority = request;
    queueMicrotask(() => { if (landingPriority === request) landingPriority = null; });
    restoreToIndex(index, { preserveCurrent: true });
  }

  createEffect(() => {
    const request = browseRestore();
    if (!request) return;
    const currentTarget = currentEntry();
    const mode = request.transitionMode;
    if (!ownsSession(request.session) || request.revision !== browseRevision || currentTarget?.entry.id !== request.id ||
        mode && (mode !== candidatesView() || st.diff.open || !view().includes(currentTarget.index))) {
      untrack(() => setBrowseRestore(null)); return;
    }
    if (mode) {
      if (feedPositionOf(request.id) == null || !(mode === "grid" ? gridRegistration()?.ready() : feedFrame(feedRegistration()))) return;
      untrack(() => { setBrowseRestore(null); landCurrentTransition(request, currentTarget.index); });
    } else {
      if (!sizeKnown(currentTarget.entry) || feedActivity() !== "settled") return;
      untrack(() => { setBrowseRestore(null); restoreToIndex(currentTarget.index); });
    }
  });

  async function loadImages(name, arrivalFloor) {
    const s = beginSourceSession(name);
    s.arrivalFloor = arrivalFloor;
    s.pendingBrowse = true;
    s.inventoryReady = false;
    setSt("inventory", { revision: null, coverage: null, folders: [""], skipped: undefined, loading: true,
      subfolders: hostsView()[name]?.capabilities?.subfolders ?? { supported: null, reason: "Output inventory is loading" } });
    // a host switch must not leave the previous host's feed on screen —
    // and its per-entry error state dies with the list (id-keyed, cleared)
    // Compensation belongs to the outgoing feed, never the new feed's scroll.
    setSuppressSettleCurrent(false);
    setSt("images", reconcile([]));
    window_.clear();
    if (!name) return;
    actions.status.active("load", `loading image list from ${name}…`);
    const source = s.source;
    // Initial inventory never waits for event delivery or issues an activity GET.
    if (!ownsSession(s)) return;
    const ticket = source?.freshness.capture(), requested = s.requested;
    let accepted = false;
    const read = judgments.beginRead(name);
    try {
      const inventory = inventoryReply(await api.inventory(name), hostsView()[name]?.kind);
      if (!ownsSession(s)) return;
      acceptInventory(s, inventory, read);
      await pollMetadata(s);
      if (!ownsSession(s)) return;
      if (sourceRecords.get(name) === source && source) source.freshness.accept(ticket);
      s.completed = requested;
      s.errors = 0;
      accepted = true;
      actions.status.clear("load");
      if (st.images.length === 0) {
        actions.status.info(`no output images on ${name}`);
      } else {
        const hidden = st.images.filter((i) => i.judgment?.vote === "down").length;
        const base = filterSummary().length
          ? `${view().length} of ${st.images.length} matching filters from ${name}`
          : `${st.images.length} images from ${name}`;
        actions.status.info(base + (hidden ? ` (${hidden} hidden)` : ""));
      }
    } catch (err) {
      if (!ownsSession(s)) return;
      setSt("inventory", "loading", false);
      actions.status.clear("load");
      inventoryFailure(s, err, `couldn't load images from ${name}: ${err?.message ?? err}`);
    } finally {
      judgments.endRead(read);
      s.loading = false;
      setAcquisitionRevision((v) => v + 1);
      if (ownsSession(s)) {
        if (accepted) drainRefresh(s);
        else scheduleRefreshRetry(s);
      }
    }
  }

  // Refresh: get new stuff from the server and ADD it to the feed — never a
  // wipe. The fetched listing reconciles into the existing list (keyed by
  // id): unchanged entries keep their store nodes (cards don't remount,
  // in-flight loads keep flying, selections and the src window survive),
  // new arrivals insert where the server orders them, gone entries leave.
  // The current pointer is id-keyed — it follows its entry through the
  // merge; the feed's above-fold compensation (Grid's rule, fed by the
  // merge nonce) keeps the visible cards anchored across prepends.
  const [feedMergeNonce, setFeedMergeNonce] = createSignal(0);
  function inventoryFailure(s, error, message) {
    const source = s.source;
    if (source && error?.status === 502 && error.detail?.startsWith("collection unreachable:")) {
      if (source.reachability !== false) source.offlineSlot = actions.status.error(message);
      source.setReachability(false);
    } else actions.status.error(message);
  }

  async function refreshImages(s) {
    if (!ownsSession(s)) return false;
    const name = s.id;
    actions.status.active("load", `checking ${name} for new images…`);
    const read = judgments.beginRead(name);
    try {
      const prevIds = new Set(st.images.map((i) => i.id));
      const before = new Map(st.images.map((i) => [i.id, { meta: i.meta, hasMeta: i.hasMeta, width: i.width, height: i.height }]));
      const inventory = inventoryReply(await api.inventory(name), hostsView()[name]?.kind), entries = inventory.entries;
      if (!ownsSession(s)) return false;
      acceptInventory(s, inventory, read, before);
      // Inventory freshness acknowledges its captured read, independently of
      // the acquisition lane's network/publication latency.
      pollMetadata(s);
      if (!ownsSession(s)) return false;
      setSt("inventory", "loading", false);
      actions.status.clear("load");
      const fresh = entries.filter((e) => !prevIds.has(`${name}:${e.name}`)).length;
      if (fresh > 0) actions.status.info(`${fresh} new image${fresh > 1 ? "s" : ""} from ${name}`);
      return true;
    } catch (err) {
      if (!ownsSession(s)) return false;
      setSt("inventory", "loading", false);
      actions.status.clear("load");
      inventoryFailure(s, err, `couldn't refresh ${name}: ${err?.message ?? err}`);
      return false;
    } finally {
      judgments.endRead(read);
    }
  }

  // Manual and completion requests share the same selected-source lane. Each
  // successful read consumes only its captured target; a later finish leaves
  // another pass pending. Neither navigation nor modals are part of this path.
  function requestRefresh(s = sourceSession) {
    if (!ownsSession(s)) return Promise.resolve();
    s.requested++;
    clearTimeout(s.retryTimer);
    s.retryTimer = null;
    return drainRefresh(s);
  }

  const requiresRefresh = (s) => ownsSession(s) && (s.requested > s.completed ||
    !!hostsView()[s.id]?.autoRefresh && !!s.source?.freshness.pending());

  function scheduleRefreshRetry(s) {
    if (!ownsSession(s) || s.retryTimer || !requiresRefresh(s)) return;
    s.retryTimer = setTimeout(() => {
      s.retryTimer = null;
      drainRefresh(s);
    }, Math.min(1000 * 2 ** s.errors++, 30000));
  }

  function drainRefresh(s) {
    if (!ownsSession(s) || s.loading || s.retryTimer || !requiresRefresh(s)) return Promise.resolve();
    if (s.refreshTask) return s.refreshTask;
    s.refreshTask = (async () => {
      while (requiresRefresh(s)) {
        const requested = s.requested, source = s.source, ticket = source?.freshness.capture();
        if (!await refreshImages(s)) {
          scheduleRefreshRetry(s);
          break;
        }
        s.errors = 0;
        s.completed = requested;
        if (source && sourceRecords.get(s.id) === source) source.freshness.accept(ticket);
      }
    })().finally(() => { s.refreshTask = null; });
    return s.refreshTask;
  }

  // --- deletion --------------------------------------------------------------------
  // Comparison still closes when either side is deleted; a solo feed viewer
  // follows the same replacement as the feed.
  function closeDeletedWorkbench(images) {
    // the workbench may be sitting on one of these images — either side of
    // the pair (input:<host> sides name input-dir files of that host)
    if (st.diff.open && !diffPresentation().feedContinuation) {
      const { a, b } = diffPair();
      // Deleting an output entry affects only output-root sides of that name.
      const sideMatches = (side, img) => {
        const parsed = side ? parseResourceSource(side.source) : null;
        if (!parsed || parsed.anchor || parsed.root !== "output") return false;
        return parsed.collection === img.host &&
          (side.file === img.filename || side.file === img.host + "#" + img.filename);
      };
      if (images.some((i) => sideMatches(a, i) || sideMatches(b, i))) {
        setSt("diff", "open", false);
      }
    }
  }

  async function deleteImages(images) {
    const stillCurrent = img => {
      const live = st.images[imageIdx(img.id)];
      return !disposed && sourceRecords.get(img.host) === img.source && (!live || live.outputRevision === img.outputRevision);
    };
    const addresses = images.map(img => img.source?.address);
    const results = await Promise.allSettled(images.map((img) => stillCurrent(img)
      ? api.deleteEntry(img.host, img.filename, { outputRevision: img.outputRevision, origin: img.origin })
      : Promise.reject(new Error("Output or source changed; close and review the current image"))));
    const okIds = new Set();
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        if (stillCurrent(images[i])) okIds.add(images[i].id);
      } else {
        actions.status.error(`Delete failed: ${images[i].filename}: ${r.reason?.detail || r.reason?.message || r.reason}`);
      }
    });
    if (okIds.size === 0) return false; // nothing succeeded
    applyDeletedImages(images.filter(image => okIds.has(image.id)), images.map((image, i) => [image.id, addresses[i]]));
    return true;
  }

  function applyDeletedImages(images, addresses = images.map(image => [image.id, hostsView()[image.host]?.address])) {
    const addressById = new Map(addresses);
    const okIds = new Set(images.map(image => image.id));
    closeDeletedWorkbench(images);
    for (const image of images) {
      const address = addressById.get(image.id);
      if (hostsView()[image.host]?.address === address) sourceSelection.remove(image.host, address, [image.filename]);
    }
    selectionChanged();
    if (!images.length) return;
    const deletedFiles = new Map();
    for (const { host, filename } of images) {
      if (!deletedFiles.has(host)) deletedFiles.set(host, new Set());
      deletedFiles.get(host).add(filename);
    }
    batch(() => {
      // Deleted images are dead ends: scrub them from the back-trail.
      setCurrentStack(currentStack().filter((p) =>
        !deletedFiles.get(p.remote)?.has(p.image)));
      guardCurrentVisibility(view().filter(i => !okIds.has(st.images[i].id)));
      setSt("images", (imgs) => imgs.filter((i) => !okIds.has(i.id)));
    });
    return true;
  }

  const downVotedDeletion = makeDownVotedDeletion({
    capture() {
      const id = host(), record = sourceRecords.get(id), origin = sourceOrigin(id, hostsView()[id]);
      return record && origin ? { id, record, origin } : null;
    },
    isCurrent: source => !disposed && sourceRecords.get(source.id) === source.record,
    read: confirmDelete, publish: setConfirmDelete,
    preview: (source, options) => api.deleteDownVoted(source.id, { preview: true }, source.origin, options),
    remove: (source, targets) => api.deleteDownVoted(source.id, { targets }, source.origin),
    apply: (source, names, targets) => {
      const revisions = new Map(targets.map(target => [target.name, target.outputRevision]));
      applyDeletedImages(names.flatMap(filename => {
        const id = `${source.id}:${filename}`, live = st.images[imageIdx(id)];
        return !live || live.outputRevision === revisions.get(filename) ? [{ id, host: source.id, filename }] : [];
      }));
    },
    status: message => actions.status.info(message), closeMenu: () => setMenuOpen(false),
  });

  const imageIdx = (id) => imageIdxById().get(id) ?? -1;

  const namesFor = (img) => entryNames(img, st.filePrefs);
  // the ONE transient-anchor download : download and bulk.save share it
  function triggerDownload(url, name) {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    // Resource activation is an implementation detail, not another outside
    // user click. Keep native download behavior without re-entering UI routing.
    a.addEventListener("click", (event) => event.stopPropagation());
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  // note autosave: one timer per note key, owned by the store 
  const noteDrafts = new Map();
  const noteDraftStorage = makeNoteDraftStorage({ storage, onError: message => actions.status.error(message) });
  const NOTE_SAVE_MS = 500;
  function releaseNoteDraft(key, draft) {
    if (!draft || noteDrafts.get(key) !== draft) return;
    clearTimeout(draft.timer);
    noteDrafts.delete(key);
    setSt("drafts", key, undefined);
    judgments.release(draft.id, key, draft.record);
  }
  function clearNoteDraft(key, draft) {
    if (!draft || noteDrafts.get(key) !== draft) return;
    if (noteDraftStorage.remove(draft.backup)) releaseNoteDraft(key, draft);
  }
  function draftStorageKey(record, sign) {
    return noteDraftKey(sourceOrigin(record.host, record.source?.host), record.filename, record.outputRevision, sign);
  }
  function retireNoteDraft(key, draft) {
    // The persistence owner retains the original backup; new content gets no overlay.
    releaseNoteDraft(key, draft);
    actions.status.error(`Feedback not carried forward for ${draft.record.filename}: the output or source changed`);
  }
  function retireSourceDrafts(source) {
    for (const [key, draft] of noteDrafts) {
      if (draft.record.source === source) retireNoteDraft(key, draft);
    }
  }
  function retireStaleDrafts() {
    for (const [key, draft] of noteDrafts) {
      if (!judgments.current(draft.id, draft.record)) retireNoteDraft(key, draft);
    }
  }
  function restoreNoteDrafts() {
    for (const image of st.images) for (const sign of ["pos", "neg"]) {
      const key = `${image.id}:${sign}`;
      if (noteDrafts.has(key)) continue;
      const backup = noteDraftStorage.get(draftStorageKey({ ...image, source: sourceRecords.get(image.host) }, sign));
      if (!backup) continue;
      const { ok, record } = judgments.retain(image.id, key);
      if (!ok) continue;
      noteDrafts.set(key, { id: image.id, sign, text: backup.text, record, backup, timer: null });
      setSt("drafts", key, backup.text);
    }
  }
  async function saveNoteDraft(key, draft, save) {
    if (noteDrafts.get(key) !== draft || disposed) return;
    clearTimeout(draft.timer);
    if (!judgments.current(draft.id, draft.record)) { retireNoteDraft(key, draft); return; }
    const result = await save?.(draft.text, draft.id, draft.record);
    if (result?.ok && judgments.current(draft.id, draft.record)) clearNoteDraft(key, draft);
    return result;
  }

  // : every card's size is DATA before it renders — listing dims →
  // meta dims → off-DOM measurement (sizes store). The virtualizer's item
  // list is the size-known view; the pending set drives the resolver. Both
  // memos are reactive over the listing (store paths) and the sizes store
  // (version signal), so landings recompute both by construction.
  //
  // THE TWO INDEX SPACES. The state array (st.images) is indexed by IMAGE
  // INDEX (listing order); the feed renders a filtered view of it
  // (entriesWithKnownSize), indexed by FEED POSITION. On a dense list they
  // coincide; while dims are still arriving the list is sparse and image
  // index > feed position — so they are NEVER interchangeable. The rule:
  //   feed code (Grid, Card, the src window, the rail, settle, staging)
  //   handles feed positions and entry ids only; image indices exist only
  //   in state-level code (judgment actions, bulk ops, entryFor).
  // The crossing is exactly these named conversions — nothing else maps
  // between spaces:
  //   imageIdxById / imageIdxByFile — id/file → image index (state space)
  //   feedPositionOf / feedEntryAt  — id ↔ feed position (feed space)
  // (stageResolveAhead is the one further crossing, feed → view, for the
  // size loader, which must see pending entries too.)
  const imageIdxById = createMemo(() => {
    const m = new Map();
    for (let i = 0; i < st.images.length; i++) m.set(st.images[i].id, i);
    return m;
  });
  // (host, filename) → index — entryFor/findByFile's lookup; the filename
  // is normalized (the "host#" tag is stripped) so either form hits
  const imageIdxByFile = createMemo(() => {
    const m = new Map();
    for (let i = 0; i < st.images.length; i++) {
      const img = st.images[i];
      m.set(`${img.host}:${img.filename}`, i);
    }
    return m;
  });
  const inlineTargets = new Map();
  const sizes_ = makeSizes({
    acquisition,
    srcFor: (id) => {
      if (inlineTargets.has(id)) return inlineTargets.get(id).src;
      const img = st.images[imageIdxById().get(id)];
      return img ? outputDisplayUrl(img) : null;
    },
    imageAt: (i) => st.images[i],
    entryFor: (id) => st.images[imageIdxById().get(id)],
    identityFor: (id) => {
      if (inlineTargets.has(id)) return inlineTargets.get(id).identity;
      const image = st.images[imageIdxById().get(id)];
      return image ? image.hash ?? "" : null;
    },
  });
  const sizeKnown = (img) => sizes_.sizeFor(img) !== null;
  const sizePending = (img) => !!img && !sizeKnown(img);
  const entriesWithKnownSize = createMemo(() => view().filter((i) => sizeKnown(st.images[i])));
  createEffect(() => {
    const waiting = railArrivals.waiting();
    if (!waiting.length) return;
    const present = new Map(st.images.map(image => [image.id, image]));
    const ready = waiting.filter(id => present.has(id) && sizeKnown(present.get(id)));
    untrack(() => railArrivals.resolve(ready, present));
  });
  // the pending set as a COUNT — never a
  // 3000-element materialization per landing (RC8)
  const pendingSizeCount = createMemo(() => {
    let n = 0;
    for (const i of view()) if (sizePending(st.images[i])) n++;
    return n;
  });
  // the feed-space conversions (see THE TWO INDEX SPACES above)
  const feedPosById = createMemo(() => {
    const m = new Map();
    const list = entriesWithKnownSize();
    for (let p = 0; p < list.length; p++) m.set(st.images[list[p]].id, p);
    return m;
  });
  const feedEntryAt = (pos) => st.images[entriesWithKnownSize()[pos]];
  const feedPositionOf = (id) => feedPosById().get(id);
  // the staging pass shared by the reactive pump and the settle pipeline:
  // resolve sizes around the virtualizer's current range. The range's
  // indices are KNOWN-LIST positions (the virtualizer's index space); the
  // resolver walks VIEW positions — the visible window's edges are mapped
  // between the two so the behind window covers every pending entry above
  // the first visible, and the ahead window stages past the last.
  function stageResolveAhead(range) {
    if (!range) {
      const items = feedVirtualizer()?.getVirtualItems() ?? [];
      if (!items.length) return;
      range = [items[0].index, items[items.length - 1].index];
    }
    const known = entriesWithKnownSize();
    const v = view();
    const firstView = v.indexOf(known[range[0]]);
    const lastView = v.indexOf(known[range[1]]);
    if (firstView < 0 || lastView < 0) return;
    sizes_.resolveAhead(v, firstView, lastView);
  }
  // the image-src window: frozen while scrolling (sweeping 200 cards fires
  // nothing), rippling C, C+1, C-1, … from the current card at settle;
  // in-flight loads are never aborted. Membership by entry id (landings
  // shift positions under a frozen window; ids don't move).
  const window_ = makeImageWindow({
    entryAt: feedEntryAt,
    count: () => entriesWithKnownSize().length,
    admit: (entry, onStart, { valid, nonce }) => {
      const s = sourceSession, hash = entry.hash, revision = entry.outputRevision;
      const live = () => {
        const image = st.images[imageIdx(entry.id)];
        return ownsSession(s) && valid() && image?.hash === hash && image?.outputRevision === revision;
      };
      acquisition.submit({ key: Symbol("feed-src-admission"), id: entry.id, resource: false, valid: live,
        run: () => {
          const interest = { onStart, valid: live, nonce };
          if (nonce) sizes_.retry(entry.id, interest); else sizes_.request(entry.id, interest);
        } });
    },
  });
  // A registered feed's frame, or null while its geometry is not ready.
  function feedFrame(registration) {
    if (!registration) return null;
    const frame = registration.viewport ? registration.viewport() : {
      width: registration.scrollEl?.clientWidth, height: registration.scrollEl?.clientHeight,
      items: registration.virtualizer?.getVirtualItems() ?? [],
    };
    return frame?.ready === false || !Number.isFinite(frame?.width) || frame.width <= 0 ||
      !Number.isFinite(frame?.height) || frame.height <= 0 ? null : frame;
  }
  function candidatesRange() {
    if (candidatesView() === "grid") return gridRegistration()?.visibleRange() ?? null;
    const frame = feedFrame(feedRegistration());
    if (!frame) return null;
    const top = feedScrollTop(), bottom = top + frame.height;
    let first = Infinity, last = -1;
    for (const item of frame.items ?? []) {
      if (item.end <= top || item.start >= bottom) continue;
      first = Math.min(first, item.index);
      last = Math.max(last, item.index);
    }
    return last < 0 ? null : [first, last];
  }

  function queueCandidateLanding(id, currentOnly = false) {
    setCandidateLanding(id ? { id, currentOnly, mode: candidatesView(), revision: browseRevision } : null);
  }
  function tryCandidateLanding() {
    const request = candidateLanding();
    if (!request || request.mode !== candidatesView()) return;
    const position = feedPositionOf(request.id);
    if (request.revision !== browseRevision || request.currentOnly && currentEntry()?.entry.id !== request.id ||
        position == null && !view().includes(imageIdxById().get(request.id))) {
      untrack(() => setCandidateLanding(null));
      return;
    }
    if (position == null || !(request.mode === "grid" ? gridRegistration()?.ready() : feedFrame(feedRegistration()))) return;
    untrack(() => {
      setCandidateLanding(null);
      restoreToIndex(imageIdxById().get(request.id), { preserveCurrent: request.currentOnly });
    });
  }
  createEffect(tryCandidateLanding);

  // Both views feed the same size/metadata owners. Grid mounts thumbnail
  // display leases only for its row window; it never starts full feed cards.
  createEffect(() => {
    acquisitionRevision();
    if (candidatesView() !== "grid" || !gridRegistration()?.ready() || !ownsSession(sourceSession) ||
        !sourceSession.inventoryReady || sourceSession.pendingBrowse || st.inventory.loading) return;
    const range = candidatesRange(), pending = pendingSizeCount();
    if (!range) {
      if (!entriesWithKnownSize().length && pending) untrack(() => sizes_.resolveAhead(view(), 0, 0));
      return;
    }
    const ids = [];
    for (let i = range[0]; i <= range[1]; i++) {
      const id = feedEntryAt(i)?.id;
      if (id) ids.push(id);
    }
    untrack(() => {
      wantRangeNow(ids);
      if (pending) stageResolveAhead(range);
    });
  });
  // ONE readiness -> acquisition reconciliation. Geometry/range changes are
  // real dependencies, independent of permission to commit scrolling state.
  createEffect(() => {
    acquisitionRevision();
    const registration = feedRegistration(), s = sourceSession;
    const ce = currentEntry(), known = entriesWithKnownSize(), pending = pendingSizeCount();
    const loading = st.inventory.loading;
    if (disposed || candidatesView() !== "feed" || !ownsSession(s) || !s.inventoryReady || s.pendingBrowse || loading || feedActivity() !== "settled" || !registration) return;
    const frame = feedFrame(registration);
    if (!frame) return;
    const items = frame.items ?? [];
    // An all-pending feed has no virtual items to stage from (including a
    // deliberately null current). Bootstrap the same bounded measurement owner.
    if (!known.length && pending) {
      untrack(() => sizes_.resolveAhead(view(), 0, 0));
      return;
    }
    if (!items.length) return;
    const ids = [];
    let previous = -1;
    for (const item of items) {
      const entry = Number.isInteger(item.index) ? st.images[known[item.index]] : null;
      if (!entry || item.key !== entry.id || item.index <= previous || !Number.isFinite(item.start) ||
          !Number.isFinite(item.end) || item.end <= item.start) return;
      previous = item.index;
      ids.push(entry.id);
    }
    const first = items[0].index, last = items[items.length - 1].index;
    const currentId = ce?.entry.id ?? null, position = currentId ? feedPositionOf(currentId) : null;
    const anchor = position != null && position >= first && position <= last ? position : Math.round((first + last) / 2);
    const anchorId = feedEntryAt(anchor)?.id;
    if (!anchorId) return;
    const contextChanged = !lastAcquisition || lastAcquisition.session !== s || lastAcquisition.registration !== registration ||
      lastAcquisition.revision !== browseRevision || lastAcquisition.currentId !== currentId || lastAcquisition.anchorId !== anchorId;
    const coverageChanged = contextChanged || lastAcquisition.width !== frame.width || lastAcquisition.height !== frame.height ||
      ids.length !== lastAcquisition.ids.length || ids.some((id, index) => id !== lastAcquisition.ids[index]);
    untrack(() => {
      const top = registration.scrollEl?.scrollTop ?? feedScrollTop();
      const viewportIds = items.filter(item => item.end > top && item.start < top + frame.height).map(item => item.key);
      wantRangeNow(viewportIds);
      if (contextChanged) window_.settle(anchor, first, last);
      else if (coverageChanged) window_.coverRange(first, last);
      if (pending) stageResolveAhead();
      lastAcquisition = { session: s, registration, revision: browseRevision, currentId, anchorId,
        width: frame.width, height: frame.height, ids };
    });
  });

  // --- status-stack helpers ------------------------------------------------------
  const chipTimers = { transient: 0 };
  const chipActions = new Map();
  let errSeq = 0;

  // --- keymap ------------------------------------------------------------------------
  // The registry itself is framework-free (client/js/keys.mjs); the version
  // signal fans mutations out to the keys panel.
  let inputPolicy;
  const handles = makeCommandHandles({ observe: (result) => inputPolicy?.observe(result) });
  const players = makeMediaPlayers({ workbenchOpen: () => st.diff.open,
    onError: error => actions.status.error(`playback failed: ${error?.message ?? error}`) });
  const keymap = makeKeymap({
    describe: (id) => handles.get(id).description,
    request: (binding) => inputPolicy.request(binding),
  });
  const [keysVersion, setKeysVersion] = createSignal(0);
  const bumpKeys = () => setKeysVersion((v) => v + 1);

  // a running key capture is the TOP key layer: plain Escape cancels it
  // (the panel stays open); a modified Escape declines — that is a rebind
  // candidate, not a cancel
  createEffect(() => {
    if (!capturing()) return;
    const disposeLayer = actions.keys.pushLayer({
      id: "keys-capture",
      command: "keys.capture.cancel",
      decline: (e) => !!(e?.ctrlKey || e?.altKey || e?.shiftKey || e?.metaKey),
    });
    onCleanup(disposeLayer);
  });

  // --- per-image zoom views (folded from views.mjs — : no second
  // module-level store; the state lives in the tree and the debounced
  // persistence lives here). Keys are image ids ("host:filename") for
  // candidates, "anchor:<name>" for anchors; normalized image-space centres;
  // default-absent (an untouched view is absent, not a default object).
  const viewPersistence = makeDebouncedSettings({ save: patch => saveSetting("core.views", patch, "Image views") });
  // Compatibility belongs to the owning port, not to individual renderers.
  // A legacy value is retained untouched until a real fit is available; the
  // first compatible read replaces it once, so resize never reinterprets it.
  function viewFor(views, key, geometry, write) {
    const v = views[key] ?? null;
    if (!v || v.version === 2 || !readyViewGeometry(geometry)) return v;
    const converted = readZoomView(v, geometry);
    write(key, converted);
    return converted;
  }

  // --- anchor helpers --------------------------------------------------------------
  const ANCHORS_LS_KEY = "kosmozoo.anchors.v1";
  const ANCHOR_MAX_DIM = 1200;

  function persistAnchors() {
    try {
      localStorage.setItem(ANCHORS_LS_KEY, JSON.stringify(
        st.anchors.map((a) => ({ name: a.name, src: a.src, ...(a.meta ? { meta: a.meta } : {}) }))));
    } catch {
      actions.status.error("anchors not saved: browser storage full");
    }
  }

  function readAsDataUrl(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
  }

  // Downscale via canvas so persisted anchors fit the storage quota.
  function shrinkToStore(src, fileName) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        if (Math.max(img.width, img.height) <= ANCHOR_MAX_DIM) return resolve(src);
        const k = ANCHOR_MAX_DIM / Math.max(img.width, img.height);
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        resolve(/\.png$/i.test(fileName) ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.85));
      };
      img.onerror = () => resolve(src);
      img.src = src;
    });
  }

  const registryObservation = ({ online, capabilities, stale }) => ({ online, capabilities, stale });
  // Wire shape -> store shape; capabilities.delete drives the affordances.
  const toHosts = (colls) => Object.fromEntries(Object.entries(colls ?? {}).map(([n, c]) => [n, {
    address: c.address, kind: c.kind, online: c.online,
    pinned: !!c.pinned, autoRefresh: !!c.autoRefresh,
    incarnation: c.incarnation, sourceVersion: c.sourceVersion,
    capabilities: c.capabilities ?? null,
    ...(validRegistryObservation(c) ? registryObservation(c) : {}),
  }]));

  let booted = false;
  let registryRevision = 0, streamEpoch = null, streamRevision = -1;
  let membershipFloor = null;
  let deliveryStarted = false, deliverySuspended = false, deliveryGeneration = 0, deliveryDispose = null;
  let everDelivered = false, deliveryGap = false, pageDispose = null;
  const sameSource = sameSourceIdentity;

  function confirmAttributes(record, attributes, display = !record.writes) {
    const before = record.confirmed;
    if (validSourceVersion(before?.sourceVersion)) {
      const order = compareSourceVersions(attributes.sourceVersion, before.sourceVersion);
      if (order === null) return false;
      if (order < 0) return true;
      if (order === 0 && (before.pinned !== !!attributes.pinned || before.autoRefresh !== !!attributes.autoRefresh)) return false;
    } else if (streamEpoch && !validSourceVersion(attributes.sourceVersion)) return false;
    record.confirmed = { pinned: !!attributes.pinned, autoRefresh: !!attributes.autoRefresh, sourceVersion: attributes.sourceVersion };
    if (display) record.patchHost(record.confirmed);
    return true;
  }

  function acceptActivity(record, snapshot) {
    record.acceptActivity(snapshot);
    record.freshness.observe(snapshot);
  }

  function acceptSourceSnapshot(input) {
    const frame = validateSourceSnapshot(input, { items: 'optional' });
    if (disposed || deliverySuspended) return false;
    if (membershipFloor && (frame.epoch === membershipFloor.epoch && frame.revision < membershipFloor.revision ||
        frame.epoch === streamEpoch && membershipFloor.epoch !== streamEpoch)) return everDelivered;
    if (membershipFloor && (frame.epoch !== membershipFloor.epoch || frame.revision >= membershipFloor.revision)) membershipFloor = null;
    const previous = new Set(sourceRecords.values());
    if (frame.epoch !== streamEpoch || frame.revision > streamRevision) {
      // Preflight causal contradictions before any model write.
      for (const [id, value] of Object.entries(frame.sources)) {
        const record = sourceRecords.get(id);
        if (!record || !sameSource(record, value)) continue;
        if (value.arrivals !== undefined && !record.unseen.compatible(value.arrivals)) return false;
        const confirmed = record.confirmed;
        if (compareSourceVersions(value.sourceVersion, confirmed.sourceVersion) === 0 &&
            (confirmed.pinned !== value.pinned || confirmed.autoRefresh !== value.autoRefresh)) return false;
      }
      batch(() => {
        const next = Object.fromEntries(Object.entries(frame.sources).map(([id, value]) => {
          const record = sourceRecords.get(id), keep = record && sameSource(record, value);
          const flags = keep ? record.confirmed : value;
          return [id, { ...(keep ? record.registryHost : { online: null, capabilities: null }),
            ...(value.stale !== undefined ? registryObservation(value) : {}), address: value.address,
            kind: value.kind, incarnation: value.incarnation,
            pinned: flags.pinned, autoRefresh: flags.autoRefresh, sourceVersion: flags.sourceVersion }];
        }));
        sourceRecords.reconcile(next);
        for (const [id, value] of Object.entries(frame.sources)) {
          const record = sourceRecords.get(id);
          if (value.stale !== undefined) record.streamRegistry = true;
          confirmAttributes(record, value);
          acceptActivity(record, value.activity);
          record.acceptArrivals(value.arrivals);
        }
        streamEpoch = frame.epoch; streamRevision = frame.revision; registryRevision++;
        markSourcesReady();
      });
      exposure.invalidate();
    }
    if (deliveryGap) {
      for (const record of sourceRecords.values()) if (previous.has(record)) record.freshness.deliveryGap();
      deliveryGap = false;
    }
    everDelivered = true;
    sourceDiscovery.reconcile();
    if (sourceSession && !ownsSession(sourceSession) || booted && !host() && Object.keys(hostsView()).length) {
      const id = Object.hasOwn(hostsView(), host()) ? host() : Object.keys(hostsView())[0] ?? null;
      actions.hosts.select(id, { force: true, historyMode: "replace" });
    } else drainRefresh(sourceSession);
    return true;
  }

  function acceptMembershipReply(reply, id, removed, capturedEpoch) {
    const cursor = reply?.sourceCursor;
    if (!validSourceCursor(cursor)) { if (streamEpoch) resyncSources(); return false; }
    if (streamEpoch && cursor.epoch !== streamEpoch && capturedEpoch !== streamEpoch) return false;
    if (cursor.epoch === streamEpoch && cursor.revision <= streamRevision) return false;
    if (!validSourceVersion(reply.sourceVersion) || reply.sourceVersion.epoch !== cursor.epoch ||
        !removed && (reply.name !== id || reply.sourceVersion.incarnation !== reply.incarnation || typeof reply.address !== "string" ||
          !["comfy", "folder"].includes(reply.kind) || typeof reply.pinned !== "boolean" || typeof reply.autoRefresh !== "boolean")) {
      resyncSources(); return false;
    }
    membershipFloor = membershipFloor?.epoch === cursor.epoch && membershipFloor.revision > cursor.revision ? membershipFloor : cursor;
    const observation = !removed && validRegistryObservation(reply) ? registryObservation(reply) : { online: reply.online };
    batch(() => {
      if (removed) sourceRecords.delete(id);
      else {
        const record = sourceRecords.get(id);
        if (record && sameSource(record, reply)) {
          if (!confirmAttributes(record, reply)) resyncSources();
          if (!record.streamRegistry) record.patchHost(observation);
        } else sourceRecords.reconcile({ ...hostsView(), [id]: {
          address: reply.address, kind: reply.kind, incarnation: reply.incarnation, sourceVersion: reply.sourceVersion,
          pinned: reply.pinned, autoRefresh: reply.autoRefresh, capabilities: null, ...observation,
        } });
      }
      registryRevision++;
    });
    sourceDiscovery.reconcile();
    if (sourceSession && !ownsSession(sourceSession)) {
      actions.hosts.select(Object.hasOwn(hostsView(), host()) ? host() : Object.keys(hostsView())[0] ?? null,
        { force: true, historyMode: "replace" });
    }
    return true;
  }

  function startDelivery() {
    if (disposed || deliverySuspended || deliveryDispose || !subscribeSources) return;
    deliveryStarted = true;
    const own = ++deliveryGeneration;
    const current = () => !disposed && !deliverySuspended && own === deliveryGeneration;
    deliveryDispose = subscribeSources({
      onSnapshot: frame => current() ? acceptSourceSnapshot(frame) : false,
      onConnection(status) {
        if (!current()) return;
        if (status !== "ready" && everDelivered) deliveryGap = true;
        setSourceDelivery(status === "connecting" && deliveryGap ? "reconnecting" : status);
      },
    });
  }

  function suspendDelivery() {
    runtimeIdentity.suspend();
    sourceDiscovery.suspend();
    if (disposed || deliverySuspended) return;
    deliverySuspended = true; deliveryGeneration++;
    deliveryDispose?.(); deliveryDispose = null;
    if (everDelivered) deliveryGap = true;
    setSourceDelivery("suspended");
  }

  function resumeDelivery() {
    runtimeIdentity.resume();
    sourceDiscovery.resume();
    if (disposed || !deliverySuspended) return;
    deliverySuspended = false;
    if (deliveryStarted) startDelivery();
  }

  function resyncSources() { deliveryDispose?.resync?.(); }

  const bootstrapDiscovery = {};
  const discoveryTargets = () => [...sourceRecords.values()].filter(record => !record.streamRegistry);
  const sourceDiscovery = makeSourceDiscovery({
    capture: () => ({ targets: sourcesReady() ? discoveryTargets() : [bootstrapDiscovery],
      revision: registryRevision, stamps: new Map([...sourceRecords].map(([id, r]) => [id, { record: r, revision: r.revision }])) }),
    read: options => api.collections(options),
    accept: acceptDiscovery,
  });

  function acceptDiscovery(response, { revision, stamps }) {
    if (disposed || !streamEpoch && revision !== registryRevision) return [];
    if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("Invalid collection discovery");
    let next = toHosts(response);
    const accepted = [];
    if (streamEpoch) {
      // Discovery enriches current stream identities; it never owns membership.
      next = Object.fromEntries([...sourceRecords].map(([id, record]) => {
        const discovered = next[id];
        if (record.streamRegistry || stamps.get(id)?.record !== record || !sameSource(record, discovered)) return [id, record.registryHost];
        if (knownCapabilities(discovered.capabilities)) accepted.push(record);
        return [id, { ...record.registryHost, ...(discovered.stale !== undefined ? registryObservation(discovered) : {
          online: discovered.online, capabilities: enrichCapabilities(record.registryHost.capabilities, discovered.capabilities),
        }) }];
      }));
    } else {
      for (const [id, source] of Object.entries(next)) {
        const record = sourceRecords.get(id);
        if (source.stale === undefined) source.capabilities = enrichCapabilities(
          record && sameSource(record, source) ? record.registryHost.capabilities : null, source.capabilities);
      }
    }
    for (const [id, source] of Object.entries(next)) {
      const record = sourceRecords.get(id), stamp = stamps.get(id);
      if (record && (record !== stamp?.record || record.revision !== stamp.revision || record.writes)) {
        source.pinned = hostsView()[id].pinned;
        source.autoRefresh = hostsView()[id].autoRefresh;
      }
    }
    sourceRecords.reconcile(next);
    if (!streamEpoch) for (const [id, source] of Object.entries(response)) {
      if (knownCapabilities(source.capabilities)) accepted.push(sourceRecords.get(id));
    }
    markSourcesReady();
    if (booted && !host()) {
      const first = initialHost(hostsView(), st.ui.host);
      if (first) actions.hosts.select(first, { historyMode: "replace" });
    }
    drainRefresh(sourceSession);
    return accepted;
  }

  function refreshHosts(options) {
    if (streamEpoch && Object.keys(hostsView()).length && !discoveryTargets().length) return Promise.resolve(true);
    return sourceDiscovery.refresh(options);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    keyEdits.next();
    viewPersistence.dispose();
    settingsPersistence.dispose();
    for (const slot of Object.keys(chipTimers)) clearTimeout(chipTimers[slot]);
    for (const action of chipActions.values()) action.dispose?.();
    chipActions.clear();
    exposure.dispose(); faviconGeneration++; faviconOwner?.dispose(); faviconOwner=null;
    resolveMembership();
    runtimeIdentity.dispose();
    downVotedDeletion.dispose();
    for (const [key, draft] of noteDrafts) releaseNoteDraft(key, draft);
    noteDraftStorage.dispose();
    sourceDiscovery.dispose();
    for (const disposeFeature of featureDisposals) disposeFeature();
    featureDisposals.clear();
    railArrivals.retire();
    deliveryGeneration++; deliveryDispose?.(); deliveryDispose = null; pageDispose?.(); pageDispose = null;
    batch(retireFeedScroll);
    window_.clear();
    sizes_.dispose();
    players.dispose();
    metadata.dispose();
    setListedMetadata(null);
    acquisition.dispose();
    clearTimeout(sourceSession?.retryTimer);
    for (const record of sourceRecords.values()) record.freshness.retire();
  }
  if (getOwner()) onCleanup(dispose);

  // the loaded collection's record — the delete affordances read
  // capabilities.delete from HERE, never a derived mirror : indexing
  // hosts with the host SIGNAL function always read the "hide" fallback)
  const currentCollection = createMemo(() => Object.hasOwn(hostsView(), host()) ? hostsView()[host()] : null);

  // registered feature modules — a plain module-level list, not store
  // state: registration happens once at boot (before first render), and
  // store array proxies can't support flatMap/map chains on function-valued
  // items (the Symbol(solid-proxy) defineProperty trap)
  const registeredFeatures = [];
  const featureDisposals = new Set();
  let comparisonProvider = null;
  const comparisonContext = () => ({ session: st.diff.session, open: st.diff.open,
    eligible: st.diff.open && diffPresentation().comparison && !differenceReason(),
    alignment: st.diff.alignment,
    resources: { a: resolveSide(diffPair().a), b: resolveSide(diffPair().b) } });
  // A modal surface's image (e.g. a Load Image input thumbnail) defaults to
  // foreground work outside any source entry; ahead-of-viewport demand can
  // declare background intent. Both share the same policy/capacity, and only
  // their owner's disposal retires them. Features receive this
  // port at installation; they never reach into the Store's actions.
  function surfaceDisplay(input) {
    const priority = () => (typeof input.priority === "function" ? input.priority() : input.priority) === "background" ? "background" : "foreground";
    // A retained surface can change its queued intent without retiring native
    // work. The existing policy already accepts live priority readers.
    const display = sizes_.display({ ...input, foregroundId: null, priority, scoped: false });
    createEffect(() => { priority(); input.order?.(); untrack(() => acquisition.reconcile()); });
    return display;
  }
  // Modal control reads are independent of the feed's current source. Their
  // owner aborts the transport and also retires any queued admission.
  async function surfaceControl(run, { signal }) {
    if (signal.aborted) return;
    const key = Symbol("surface-control");
    function cancel() { acquisition.cancel(key); }
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await acquisition.submit({ key, scoped: false, resourceClass: "control", priority: "foreground",
        valid: () => !signal.aborted, run });
    } finally { signal.removeEventListener("abort", cancel); }
  }
  function updateFeedFilter(value) {
    const v = normalizeFilter(value);
    if (JSON.stringify(v) === JSON.stringify(filter())) return;
    quietScrolls(); // A filter can clamp the viewport without user travel.
    batch(() => {
      retireFeedScroll();
      browseRevision++;
      setAcquisitionRevision(n => n + 1);
      setBrowseRestore(null);
      browseTarget = { ...browseTarget, filter: v };
      setFilter(v);
    });
    mirrorCurrentHash();
  }

  const actions = {
    features: {
      workspaceComponents(components) { spaces.components(components); setSpacesRevision(n => n + 1); },
      ready() { actions.ui.setWorkspace(spaces.resolve()); },
      // Feature installation defines private operations/owner ports and semantic
      // commands before data bindings/affordances join the registry.
      register(f) {
        if (registeredFeatures.some((x) => x.name === f.name)) return;
        const installed = f.install?.({ state: stateObj, handles, setSt, reconcile, surfaceDisplay, surfaceControl,
          reportError: message => { if (!disposed) return actions.status.error(message); },
          reportWarning: message => { if (!disposed) return actions.status.warning(message); },
          comparison: { context: comparisonContext, accepted: () => displayReader()?.() ?? {} } });
        if (installed) {
          spaces.register(installed.workspaceSpaces ?? []); setSpacesRevision(n => n + 1);
          if (installed.dispose) featureDisposals.add(installed.dispose);
          for (const command of installed.commands ?? []) handles.register(command);
          for (const command of installed.ownedCommands ?? []) handles.registerOwned(command);
          publicActions[f.name] = installed.ports;
          if (installed.comparison) {
            if (comparisonProvider) throw new Error("Only one comparison presentation provider may be installed");
            comparisonProvider = installed.comparison;
          }
        }
        for (const binding of f.bindings ?? []) actions.keys.register(binding);
        registeredFeatures.push({ ...f, installed });
      },
    },

    // boot-time data, loaded exactly once (the bootData.mjs contract).
    // api.hosts is deliberately not caught — a failed host list fails the
    // whole boot (the caller surfaces it).
    async boot() {
      // Whitelisted, browser-local presentation only. The existing status owner
      // renders sticky plain text; no query text becomes commands or HTML.
      if (typeof window !== "undefined" && window.location?.href) {
        const url = new URL(window.location.href);
        const message = launchNotice(url.searchParams.get("launchReason"), url.origin + "/");
        if (message) {
          actions.status.error(message);
          url.searchParams.delete("launchReason");
          window.history.replaceState(window.history.state, "", url.href);
        }
      }
      startDelivery();
      runtimeIdentity.start();
      sourceDiscovery.start();
      await membershipReady;
      if (disposed) return;
      const ui = await api.settings("core.ui").catch(() => ({}));
      settingsPersistence.seed("core.ui", ui);
      setSt("ui", { ...ui, nextImage: ui.nextImage === "older" || ui.nextImage === "newer" ? ui.nextImage : "auto" });
      // persisted info-panel split hydrates the uiSt tree the details pane
      // renders from (clamped — a wild stored value must not poison the
      // layout); infoLayout hydrates from its localStorage key at signal
      // construction
      if (typeof ui.infoSplit === "number" && ui.infoSplit > 0) {
        setUiSt("info", "split", clampSplit(ui.infoSplit));
      }
      setSt("nodesRegistry", await api.nodes().catch(() => ({})));
      const del = await api.settings("core.delete").catch(() => ({}));
      settingsPersistence.seed("core.delete", del);
      setSt("deletePrefs", { useAssetsPlus: del.useAssetsPlus ?? true });
      const jns = await api.settings("core.judgment").catch(() => ({}));
      settingsPersistence.seed("core.judgment", jns);
      setSt("judgmentPrefs", "downvoteHides", jns.downvoteHides ?? true);
      const files = await api.settings("core.files").catch(() => ({}));
      settingsPersistence.seed("core.files", files);
      setSt("filePrefs", "sourcePrefix", files.sourcePrefix ?? true);
      setSt("scraper", reconcile(await api.prefetch().catch(() => null)));
      actions.anchors.load();
      await actions.keys.loadSaved();
      await actions.anchors.loadPaneWidth();
      // persisted per-image zoom views (feed zoom carries across reloads)
      await actions.views.init();
      // the URL hash outranks the stored host: /#host[#filename] is shareable state
      const route = parseUrl();
      const urlHost = route.view === "diff" ? route.left?.source : route.host;
      const h = urlHost && Object.hasOwn(hostsView(), urlHost) ? urlHost : initialHost(hostsView(), st.ui.host);
      const target = urlHost && Object.hasOwn(hostsView(), urlHost) ? routeTarget(route) : { ...rememberedTarget(h), filter: route.feedFilter ?? normalizeFilter(route.filter) };
      if (h) await actions.hosts.select(h, { target, historyMode: "replace" });
      // a /diff URL boots its pair with the route's subject
      if (route.view === "diff") await actions.diff.openDiff(route.left, route.right, { subject: route.subject });
      booted = true;
    },

    hosts: {
      // Explicit URLs supply their complete target. UI source navigation
      // captures outgoing memory first, then restores the incoming pair.
      async select(name, { keepFile, target, historyMode = "push", force = false } = {}) {
        setHostMenuOpen(false);
        if (!force && !keepFile && !target && host() === name && ownsSession(sourceSession)) {
          if (settingsPersistence.field("core.ui", "host")?.failed) {
            void saveSetting("core.ui", { host: name }, "Selected source memory");
          }
          return sourceSession.loadTask;
        }
        persistBrowse();
        target ??= keepFile ? routeTarget(parseUrl()) : rememberedTarget(name);
        if (!isFolderPath(target.folder ?? "") || (target.current != null && !isEntryName(hostsView()[name]?.kind, target.current))) {
          actions.status.error("Invalid browsing address"); return;
        }
        const arrivalFloor = sourceRecords.get(name)?.inventorySequence;
        batch(() => {
          setSt("inventory", "loading", true);
          setHost(name);
          beginBrowse(target);
          assignCurrent(target.current ? { remote: name, image: target.current } : null, { persist: false, intent: false });
        });
        if (historyMode !== "none") mirrorCurrentHash(historyMode);
        // Persistence owns its explicit result/report; navigation never waits for memory.
        void saveSetting("core.ui", { host: name }, "Selected source memory");
        const task = loadImages(name, arrivalFloor);
        if (sourceSession?.id === name) sourceSession.loadTask = task;
        await task;
      },
      async add(name, addr) {
        name = (name ?? "").trim();
        addr = (addr ?? "").trim();
        if (!name || !addr) return sourceFailure(new Error("Name and address are required"), name || "(unnamed)", "add");
        const capturedEpoch = streamEpoch;
        try {
          const saved = await api.addCollection(name, addr);
          if (disposed) return { ok: true, stale: true };
          acceptMembershipReply(saved, name, false, capturedEpoch);
          registryRevision++;
          sourceDiscovery.reconcile();
          if (!sourcesReady() || !Object.hasOwn(hostsView(), name)) sourceDiscovery.refresh();
          return { ok: true };
        } catch (error) {
          return sourceFailure(error, name, "add");
        }
      },
      async remove(name) {
        const record = sourceRecords.get(name);
        const capturedEpoch = streamEpoch;
        try {
          const saved = await api.removeCollection(name);
          if (disposed || sourceRecords.get(name) !== record) return { ok: true, stale: true };
          if (streamEpoch) {
            acceptMembershipReply(saved, name, true, capturedEpoch);
            sourceDiscovery.reconcile(); return { ok: true };
          }
          registryRevision++;
          sourceRecords.delete(name);
          sourceDiscovery.reconcile();
          if (host() === name) {
            await actions.hosts.select(Object.keys(hostsView())[0] ?? null);
          }
          return { ok: true };
        } catch (error) { return sourceFailure(error, name, "remove", !disposed && sourceRecords.get(name) === record); }
      },
      toggleMenu() { setHostMenuOpen(!hostMenuOpen()); },
      openMenu() { setHostMenuOpen(true); },
      closeMenu() { setHostMenuOpen(false); },
      refresh: refreshHosts,
      patch(id, patch) {
        const record = sourceRecords.get(id);
        if (!record) return Promise.resolve({ ok: false });
        const savedPatch = { ...patch };
        record.revision++;
        record.writes++;
        record.setSaving(true);
        const task = record.writeTask.then(async () => {
          if (sourceRecords.get(id) !== record || disposed) return { ok: false };
          try {
            const actualPatch = savedPatch.toggle ? { [savedPatch.toggle]: !record.confirmed[savedPatch.toggle] } : savedPatch;
            const saved = await api.patchCollection(id, actualPatch);
            if (sourceRecords.get(id) !== record || disposed) return { ok: false };
            if (!confirmAttributes(record, saved, true)) resyncSources();
            record.revision++;
            if (sourceSession?.source === record) drainRefresh(sourceSession);
            return { ok: true };
          } catch (error) {
            return sourceFailure(error, id, "attributes", sourceRecords.get(id) === record && !disposed);
          } finally {
            record.writes--;
            if (sourceRecords.get(id) === record && !record.writes) {
              confirmAttributes(record, record.confirmed, true);
              record.setSaving(undefined);
              if (sourceSession?.source === record) drainRefresh(sourceSession);
            }
          }
        });
        record.writeTask = task;
        return task;
      },
    },

    lifecycle: {
      suspendDelivery, resumeDelivery,
      registerPage(target, { stylesReady = Promise.resolve() } = {}) {
        if (disposed) return () => {};
        pageDispose?.();
        const stopMagnification = observeNativeMagnification(target, setNativeViewport);
        const stopExposure=exposure.page(target), own=++faviconGeneration;
        faviconOwner?.dispose(); faviconOwner=null;
        Promise.resolve(stylesReady).then(()=>{
          if(disposed||own!==faviconGeneration)return;
          const link=target.document?.querySelector('link[rel="icon"]');if(!link)return;
          const style=target.getComputedStyle(target.document.documentElement);
          faviconOwner=makeFaviconAttention({link,palette:{dot:style.getPropertyValue('--negative').trim(),separator:style.getPropertyValue('--foreground-bright').trim()},
            createImage:()=>new target.Image(),createCanvas:()=>target.document.createElement('canvas')});
          faviconOwner.update(anySourceHasNew());
        });
        let active = true;
        const hide = () => { if (active) suspendDelivery(); };
        const show = () => { if (active) resumeDelivery(); };
        target.addEventListener("pagehide", hide);
        target.addEventListener("pageshow", show);
        runtimeIdentity.resume();
        const retire = () => {
          if (!active) return;
          active = false;
          stopMagnification();
          stopExposure();
          if(own===faviconGeneration){faviconGeneration++;faviconOwner?.dispose();faviconOwner=null;}
          target.removeEventListener("pagehide", hide);
          target.removeEventListener("pageshow", show);
          if (pageDispose === retire) { pageDispose = null; runtimeIdentity.suspend(); }
        };
        pageDispose = retire;
        return retire;
      },
    },

    folders: {
      select(folder) {
        if (!isFolderPath(folder) || folder === selectedFolder() || !host()) return;
        if (hostsView()[host()]?.kind === "folder" && folder !== "") return;
        const c = current();
        const target = { folder, filter: filter(), current: c?.remote === host() ? c.image : undefined };
        if (sourceSession?.loading || !sourceSession?.inventoryReady) {
          if (target.current && !inFolder(target.current, folder)) target.current = undefined;
          batch(() => {
            beginBrowse(target);
            assignCurrent(target.current ? { remote: host(), image: target.current } : null, { persist: false, intent: false });
          });
        } else {
          let idx;
          batch(() => { beginBrowse(target); sourceSession.pendingBrowse = false; idx = applyBrowseTarget(target); });
          restoreBrowse(idx);
        }
        mirrorCurrentHash("push");
        wantRangeNow();
      },
    },

    images: {
      display: input => sizes_.display(input),
      // A modal surface's image (e.g. a Load Image input thumbnail) is user-
      // visible foreground work outside any source entry: it shares the same
      // policy and capacity, and only its owner's disposal retires it.
      surface: input => surfaceDisplay(input),
      inline({ src, identity, foregroundId }) {
        const s = sourceSession;
        let active = true;
        let id = [...inlineTargets].find(([, target]) => target.src === src && target.identity === identity && target.foregroundId === foregroundId)?.[0];
        if (!id) { id = Symbol("inline-image"); inlineTargets.set(id, { src, identity, foregroundId, leases: 0 }); }
        const target = inlineTargets.get(id);
        target.leases++;
        const valid = () => active && ownsSession(s) && inlineTargets.get(id) === target;
        let admitted = null;
        acquisition.submit({ key: Symbol("inline-admission"), id: foregroundId, resource: false, valid,
          run: () => sizes_.request(id, { foregroundId, valid, onStart: request => { admitted = request; } }) });
        return {
          read() { const size = sizes_.sizeOf(id); return { id, foregroundId, size: size ?? (sizes_.loadFailed(id) ? "failed" : "pending"), src: admitted?.src, priority: admitted?.priority }; },
          dispose() { if (!active) return; active = false; if (--target.leases === 0) { inlineTargets.delete(id); sizes_.reconcile(); } },
        };
      },
      reload() { return actions.hosts.select(host(), { target: liveBrowseTarget(), force: true, historyMode: "replace" }); },
      delete(images) { return deleteImages(images); },
      // byte size isn't in every host's listing — a HEAD on the bytes route fills it
      async fillSize(id) {
        const s = sourceSession;
        const idx = imageIdx(id);
        if (idx < 0 || st.images[idx].size != null) return;
        const img = st.images[idx];
        const hash = img.hash;
        const size = await acquisition.submit({ key: `byte-size:${id}`, id, resourceClass: "control",
          valid: () => ownsSession(s) && st.images[imageIdx(id)]?.hash === hash,
          run: ({ priority }) => api.entrySizeProbe(img.host, img.filename, { priority }) });
        const resolved = imageIdx(id);
        if (ownsSession(s) && resolved >= 0 && st.images[resolved].hash === hash && typeof size === "number") setSt("images", resolved, "size", size);
      },
      // download via a transient anchor (plain download — the "saved"
      // indicator was removed with the feature, Q3)
      download(id) {
        const idx = imageIdx(id);
        if (idx < 0) return;
        const img = st.images[idx];
        triggerDownload(api.entryBytesUrl(img.host, img.filename), namesFor(img).download);
      },
    },

    collections: {
      downloadFeedback(source) {
        return triggerDownload(`/api/collections/${encodeURIComponent(source)}/feedback.json`, `kosmozoo_${source}_feedback.json`);
      },
    },

    judgments: {
      dispatch: judgments.dispatch,
      dispatchMany: judgments.dispatchMany,
      setVote(id, vote) { return actions.judgments.dispatch(id, { type: "set", patch: { vote } }); },
      toggleFavorite(id) { return actions.judgments.dispatch(id, { type: "toggle", field: "favorite" }); },
      toggleBookmark(id) { return actions.judgments.dispatch(id, { type: "toggle", field: "bookmark" }); },
      saveNotes(id, notes) { return actions.judgments.dispatch(id, { type: "set", patch: { notes } }); },
      // "Show thumbed-down" toggles a session flag — the votes are never touched
      toggleReveal() {
        setSt("judgmentPrefs", "revealThumbedDown", !st.judgmentPrefs.revealThumbedDown);
        return st.judgmentPrefs.revealThumbedDown;
      },
      // "Hide thumbed-up" — the session-only counterpart
      toggleHideUp() {
        setSt("judgmentPrefs", "hideUp", !st.judgmentPrefs.hideUp);
        return st.judgmentPrefs.hideUp;
      },
      async setDownvoteHides(on) {
        setSt("judgmentPrefs", "downvoteHides", on);
        return saveSetting("core.judgment", { downvoteHides: on }, "Down-vote hiding");
      },
    },

    selected: {
      set(id, on) {
        const image = st.images[imageIdx(id)];
        if (!image || image.host !== host()) return false;
        sourceSelection.set(image.host, hostsView()[image.host]?.address, image.filename, on);
        selectionChanged(); return true;
      },
    },

    // per-image zoom views: zoomable.mjs reads/writes through these (the
    // module-level Map/Set/timer are gone — ); one debounce owns the save
    views: {
      async init() {
        const stored = await api.settings("core.views").catch(() => ({}));
        settingsPersistence.seed("core.views", stored);
        const clean = {};
        for (const [k, v] of Object.entries(stored)) if (v) clean[k] = v;
        setSt("views", reconcile(clean));
      },
      get(key, geometry) { return viewFor(st.views, key, geometry, actions.views.set); },
      // persist:false — a restore writing the stored view back is a read,
      // not a write: it must not schedule a settings PATCH
      set(key, v, { persist = true } = {}) {
        if (v) setSt("views", key, reconcile(v));
        else setSt("views", key, undefined);
        if (!persist) return;
        viewPersistence.set(key, v ?? null);
      },
    },

    // unsaved note text — lives here so neighbors read drafts without
    // walking the DOM for a rendered textarea. setDraft owns the autosave
    // debounce : the draft mirror is the controlled textarea's value;
    // the save lands first and the draft clears only when it still holds
    // the saved text (no rollback flicker mid-edit).
    notes: {
      setDraft(id, cls, text, save) {
        const key = `${id}:${cls}`;
        const previous = noteDrafts.get(key);
        if (previous && !judgments.current(id, previous.record)) retireNoteDraft(key, previous);
        const { ok, record } = judgments.retain(id, key);
        if (!ok) return;
        clearTimeout(previous?.timer);
        const backup = noteDraftStorage.set(draftStorageKey(record, cls), text);
        const draft = { id, sign: cls, text, record, backup, timer: setTimeout(() => saveNoteDraft(key, draft, save), NOTE_SAVE_MS) };
        noteDrafts.set(key, draft);
        setSt("drafts", key, text);
      },
      flushDraft(id, cls, save, outputRevision) {
        const key = `${id}:${cls}`;
        const draft = noteDrafts.get(key);
        if (!draft || outputRevision != null && outputRevision !== draft.record.outputRevision) return;
        return saveNoteDraft(key, draft, save);
      },
      clearDraft(id, cls) {
        const key = `${id}:${cls}`;
        clearNoteDraft(key, noteDrafts.get(key));
      },
      save: judgments.saveNote,
    },

    ui: {
      setFilter(v) { updateFeedFilter({ ...filter(), filename: v }); },
      editFilter(field, value) { updateFeedFilter({ ...filter(), [field]: value }); },
      filterParameter(parameter, value) { updateFeedFilter({ ...filter(), parameter, parameterMode: "equals", parameterValue: value }); },
      clearFilter() { updateFeedFilter(emptyFilter()); },
      setResizing(v) { setResizing(!!v); },
      toggleMenu() { setMenuOpen(!menuOpen()); },
      closeMenu() { setMenuOpen(false); },
      async refresh() {
        const s = sourceSession;
        try {
          if (Object.values(hostsView()).some(host => host.stale !== undefined)) await api.refreshCollections();
          await refreshHosts();
          if (ownsSession(s)) await requestRefresh(s);
        } catch (error) { if (ownsSession(s)) actions.status.error(`couldn't refresh sources: ${error.message}`); }
      },
      setWorkspace(space) {
        if (!spaces.has(space)) return false;
        if (workspace() === space) return;
        setWorkspaceSig(space);
        try { localStorage.setItem("kosmozoo.workspace.v1", space); } catch { /* private mode */ }
      },
      setInfoLayout(mode) {
        if (!(mode === "split" || mode === "rev" || mode === "stacked" || mode === "stacked-rev") || infoLayout() === mode) return;
        setInfoLayoutSig(mode);
        try { localStorage.setItem("kosmozoo.infoLayout.v1", mode); } catch { /* private mode */ }
      },
      info: {
        split: {
          set(ratio) {
            const r = clampSplit(ratio);
            setUiSt("info", "split", r);
            // optimistic: the local split stands; a failed persist only
            // loses the memory across reloads
            return saveSetting("core.ui", { infoSplit: r }, "Details split");
          },
        },
      },
      // collapsed metadata groups; the whole map persists under the same key
      infoGroup: {
        toggle(group) {
          const now = !uiSt.infoGroups[group];
          setUiSt("infoGroups", group, now ? true : undefined);
          try { localStorage.setItem("kosmozoo.infoGroups.v1", JSON.stringify(uiSt.infoGroups)); }
          catch { /* private mode */ }
        },
      },
      toggleKeysPanel() { actions.keys.togglePanel(); },
    },

    current: {
      set(remote, image) {
        batch(() => { retireFeedScroll(); assignCurrent({ remote, image }); });
        mirrorCurrentHash();
      },
      linkUrl(remote, image) {
        const folder = remote === host() && inFolder(image, selectedFolder()) ? selectedFolder() : "";
        return feedUrl(remote, image, { folder, filter: "", search: typeof location === "undefined" ? "" : location.search ?? "" });
      },
      async navigate(remote, image) {
        if (!Object.hasOwn(hostsView(), remote) || !isEntryName(hostsView()[remote]?.kind, image)) { actions.status.error("Image source or address is unavailable"); return false; }
        const url = actions.current.linkUrl(remote, image);
        const previous = (location.pathname ?? "/") + (location.search ?? "") + (location.hash ?? "");
        if (previous === url) return true;
        persistBrowse();
        history.pushState({ kzBrowse: 1 }, "", url);
        await actions.route.changed();
        return true;
      },
      assign(next, options) { batch(() => { retireFeedScroll(); assignCurrent(next, options); }); },
      pop() { return batch(() => { retireFeedScroll(); return popCurrent(); }); },
      mirror: mirrorCurrentHash,
      // Scrolling is browsing: once the scroll settles, commit the physical
      // edge card or the last card whose top crossed the feed's midpoint.
      // items: the virtualizer's visible range — [{ index, start, size }] in
      // scroll order, where index is a KNOWN-LIST position (the virtualizer's
      // index space) — mapped through entriesWithKnownSize, never view
      // (they only coincide when every entry's size is known). Viewport
      // geometry comes from the seamed scroll element. Index math, never
      // the DOM.
      settleFromRange(items, viewportTop, clientHeight, scrollHeight) {
        if (st.diff.open) return;
        const id = selectFeedTarget(items, viewportTop, clientHeight, {
          entryAt: feedEntryAt, scrollHeight, totalCount: entriesWithKnownSize().length,
        });
        const entry = id == null ? null : st.images[imageIdxById().get(id)];
        if (!entry || entry.filename === current()?.image) return;
        assignCurrent({ remote: host(), image: entry.filename });
        mirrorCurrentHash();
      },
    },

    confirm: {
      open(req) {
        if (confirmDelete()?.kind === "down-voted" && !downVotedDeletion.cancel()) return false;
        const capture = image => {
          const live = st.images[imageIdx(image.id)], source = sourceRecords.get(image.host);
          return { ...image, source, origin: sourceOrigin(image.host, source?.host), outputRevision: live?.outputRevision ?? 0 };
        };
        setConfirmDelete(req.image ? { image: capture(req.image) } : { images: req.images.map(capture) });
      },
      close() { if (confirmDelete()?.kind === "down-voted") return downVotedDeletion.cancel(); setConfirmDelete(null); },
    },

    downVotedDeletion,

    media: { register: player => players.register(player), toggle: () => players.toggle(), report: error => players.report(error) },
    diff: {
      registerDisplay(read) {
        setDisplayReader(() => read);
        return () => { if (displayReader() === read) setDisplayReader(null); };
      },
      // Mechanical zoom port, local to the viewer session. Card/inline keys
      // retain their own persisted owner; opening never consumes those crops.
      views: {
        get: (key, geometry) => viewFor(st.diff.views, key, geometry, actions.diff.views.set),
        set: (key, view) => setSt("diff", "views", key, view ? reconcile(view) : undefined),
      },
      // read-only model query the workbench surface derives its src from
      resolve: resolveSide,
      // All openers supply a subject and pair to this single session owner.
      // An omitted B retains the right pane's ordinary current/default.
      open({ subject = "a", pair = { a: diffPair().a } } = {}) {
        if (!canCompareSide(pair.a) || !canCompareSide(pair.b)) return false;
        if (!pair.a || !resolveSide(pair.a) || (subject === "b" && (!pair.b || !resolveSide(pair.b)))) return false;
        batch(() => {
          retireFeedScroll();
          const remote = pair.a.source ?? pair.a.remote, image = pair.a.file ?? pair.a.image;
          if (pair.b) setSt("diff", "pairedWith", `${remote}:${image}`);
          if (current()?.remote !== remote || current()?.image !== image) assignCurrent({ remote, image });
          if (pair.b) {
            const source = pair.b.source ?? pair.b.remote, file = pair.b.file ?? pair.b.image;
            if (source === "anchor") {
              setSt("diff", "anchorName", file);
              actions.ui.setWorkspace("anchors");
            } else {
              setSt("diff", "infoFile", file);
              setSt("diff", "infoSource", source);
              actions.ui.setWorkspace("details");
            }
          }
          actions.diff.ensureRightDefault();
          setSt("diff", "subject", subject);
          prepareDiffOpen();
          setSt("diff", "open", true);
        });
        return true;
      },
      hide() { batch(() => { retireFeedScroll(); setSt("diff", "open", false); }); },
      // --- comparator session state (all session-only) -------------------------
      setMode(mode) {
        if (!diffViews().some(view => view.mode === mode)) return false;
        if (diffKind() === "video" && mode !== "full" && !diffPair().b) return false;
        if (mode === "difference" && differenceReason()) return false;
        setSt("diff", "mode", mode);
      },
      setCol(col) {
        if (col === "feed" || col === "right") {
          setSt("diff", "subject", sideForColumn(col));
          mirrorCurrentHash();
        }
      },
      setLocked(x) { setSt("diff", "alignment", x ? "shared" : "independent"); },
      setAlignment(mode) {
        if (!["independent", "shared", ...registeredFeatures.flatMap(f => f.installed?.alignmentModes ?? [])].includes(mode)) return false;
        setSt("diff", "alignment", mode); return true;
      },
      setSplit(t) { setSt("diff", "splitT", Math.min(1, Math.max(0, t))); },
      setActiveOpacity(x) { setSt("diff", "activeOpacity", Math.min(1, Math.max(0, x))); },
      setDiffAbs(x) { setSt("diff", "diffAbs", !!x); },
      setDiffOpacity(x) { setSt("diff", "diffOpacity", Math.min(1, Math.max(0, x))); },
      setDiffThreshold(x) { setSt("diff", "diffThreshold", Math.min(255, Math.max(0, Math.round(x)))); },
      // step the active column: the feed column walks the feed view list,
      // the right column walks its pane (anchors, or the current graph's
      // node images)
      step(dir) {
        if (st.diff.col === "feed") {
          const next = nextWorkbenchFeedIndex(dir);
          if (next == null) return;
          lastFeedDirection = dir;
          batch(() => { retireFeedScroll(); assignCurrent({ remote: host(), image: st.images[next].filename }); });
          mirrorCurrentHash();
          return;
        }
        batch(retireFeedScroll);
        if (workspace() === "anchors") {
          const names = st.anchors.map((a) => a.name);
          const i = names.indexOf(st.diff.anchorName ?? names[0]);
          if (names[i + dir] != null) setSt("diff", "anchorName", names[i + dir]);
          return;
        }
        if (workspace() !== "details") return;
        const imgs = currentNodeImages();
        const f = st.diff.infoFile, s = st.diff.infoSource;
        const i = f == null ? 0 : imgs.findIndex((im) => im.file === f && (s == null || im.source === s));
        const n = imgs[i + dir];
        if (n) { setSt("diff", "infoFile", n.file); setSt("diff", "infoSource", n.source); }
      },
      close() {
        if (!st.diff.open) return;
        const c = current();
        batch(() => { retireFeedScroll(); setSt("diff", "open", false); });
        if (location.pathname === "/diff") {
          // opened from a /diff URL: land back on the feed
          if (history.state?.kz) {
            history.back(); // a pushed entry: popstate lands on the feed URL
          } else {
            const feed = feedUrl(host(), c?.remote === host() ? c.image : null,
              { folder: selectedFolder(), filter: filter(), search: location.search ?? "" });
            history.replaceState(null, "", feed);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }
        } else if (c && c.remote !== "anchor" && c.remote === host()) {
          // opened from the feed: re-center it on the current image
          const idx = findByFile(c.image);
          if (idx >= 0) restoreToIndex(idx);
        }
      },
      // first item of the active pane becomes the right current when none
      // is set yet — the right position is remembered session-wide after that
      ensureRightDefault() {
        if (workspace() === "anchors") {
          if (!st.diff.anchorName && st.anchors.length) setSt("diff", "anchorName", st.anchors[0].name);
        } else if (workspace() === "details") {
          const imgs = currentNodeImages();
          if (!st.diff.infoFile && imgs.length) { setSt("diff", "infoFile", imgs[0].file); setSt("diff", "infoSource", imgs[0].source); }
        }
      },
      // feed card click: the current image is that candidate; the pair is
      // feed × (first item of the right pane when unset)
      openFromFeed(imgIdx) {
        const im = st.images[imgIdx];
        if (!im) return;
        actions.diff.open({ subject: "a", pair: { a: { source: im.host, file: im.filename } } });
        mirrorCurrentHash();
      },
      // discovered image click: that node image becomes the right side (B) —
      // the feed current stays; the pair is the generated image × its source
      // `root` names the resource root explicitly; `fromOutput` is its facade.
      openInput(h, file, fromOutput = false, root = fromOutput ? "output" : "input") {
        if (!h || !file) return;
        return actions.diff.open({ subject: "b", pair: { a: diffPair().a, b: { source: resourceSource(h, root), file } } });
      },
      // anchor thumb click: that anchor becomes the right side (B) — the
      // feed current stays; the pair is feed current × that anchor
      openFromAnchor(anchorIdx) {
        const anchor = st.anchors[anchorIdx];
        if (!anchor) return;
        return actions.diff.open({ subject: "b", pair: { a: diffPair().a, b: { source: "anchor", file: anchor.name } } });
      },
      // /diff deep links: both sides apply — left sets the feed current,
      // right sets the right current by source (anchor → the anchors pane;
      // anything else → the details pane, with its source kept for
      // resolution). A push entry keeps the /diff URL so browser
      // back/forward close/re-open via the route.
      openDiff(left, right, { push, subject = "a" } = {}) {
        if (!left || !canCompareSide(left) || !canCompareSide(right) || !resolveSide(left)) return false;
        const remote = left.source ?? left.remote, image = left.file ?? left.image;
        if (Object.hasOwn(hostsView(), remote) && remote !== host()) {
          const context = typeof location === "undefined" ? { folder: "", filter: "" } : parseUrl();
          const loading = actions.hosts.select(remote, { target: { folder: context.folder ?? "", filter: context.feedFilter ?? normalizeFilter(context.filter), current: image, explicit: true }, historyMode: "none" });
          const intent = browseRevision;
          return loading.then(() => intent === browseRevision && host() === remote ? actions.diff.openDiff(left, right, { push, subject }) : false);
        }
        if (!actions.diff.open({ subject, pair: { a: left, ...(right ? { b: right } : {}) } })) return false;
        if (push && right) history.pushState({ kz: 1 }, "", diffUrl(left, right,
          { folder: selectedFolder(), filter: filter(), search: location.search ?? "", subject }));
        else mirrorCurrentHash();
        return true;
      },
    },

    feed: {
      takeArrivals: railArrivals.take,
      occluder: element => exposure.occluder(element),
      invalidateExposure: () => exposure.invalidate(),
      expose(id, input) {
        const session=sourceSession, record=session?.source, entry=st.images[imageIdx(id)];
        if(!record||!entry||!ownsSession(session))return ()=>{};
        const ticket={session,record,id,name:entry.filename,sequence:entry.arrivalSeq,hash:entry.hash,resource:input.resource};
        let live=true;
        const valid=()=>{const current=st.images[imageIdx(id)];return live&&ownsSession(ticket.session)&&sourceRecords.get(session.id)===ticket.record&&
          current?.filename===ticket.name&&current.arrivalSeq===ticket.sequence&&!(ticket.hash&&current.hash&&ticket.hash!==current.hash)&&input.valid();};
        const retire=exposure.surface({...input,valid,expose:()=>{if(valid())record.unseen.acknowledge(ticket.sequence);}});
        return ()=>{live=false;retire();};
      },
      register(seamsIn) {
        const registration = seamsIn ? { ...seamsIn } : null;
        const retireExposure=exposure.root(seamsIn?.scrollEl ?? null);
        batch(() => {
          if (seams.virtualizer !== (seamsIn?.virtualizer ?? null) || feedScrollEl() !== (seamsIn?.scrollEl ?? null)) retireFeedScroll();
          seams.virtualizer = seamsIn?.virtualizer ?? null;
          feedMotionOrigin = seamsIn?.scrollEl?.scrollTop ?? 0;
          setFeedScrollEl(seamsIn?.scrollEl ?? null);
          setFeedVirtualizer(seamsIn?.virtualizer ?? null);
          setFeedRegistration(registration);
        });
        untrack(tryCandidateLanding);
        return () => {
          if (feedRegistration() !== registration) return;
          retireExposure();
          batch(() => {
            retireFeedScroll(); seams.virtualizer = null;
            setFeedRegistration(null); setFeedScrollEl(null); setFeedVirtualizer(null);
          });
        };
      },
      registerGrid(seamsIn) {
        setGridRegistration(seamsIn);
        untrack(tryCandidateLanding);
        return () => { if (gridRegistration() === seamsIn) setGridRegistration(null); };
      },
      gridWheel(dy) {
        if (disposed || candidatesView() !== "grid" || !dy) return;
        cancelTransitionLanding();
        setBrowseRestore(null);
        setCandidateLanding(null);
      },
      swapView(mode) {
        if (mode === candidatesView()) return;
        const next = { ...candidatesPrefs(), mode };
        batch(() => {
          cancelTransitionLanding();
          retireFeedScroll();
          window_.freeze();
          lastAcquisition = null;
          setCandidatesPrefs(next);
          queueCandidateLanding(currentEntry()?.entry.id, true);
        });
        preference.write(next);
      },
      resizeTiles(size) {
        const next = { ...candidatesPrefs(), tileSize: normalizeTileSize(size) };
        if (next.tileSize === gridTileSize()) return;
        setCandidatesPrefs(next);
        preference.write(next);
      },
      selectTile(id) {
        const position = feedPositionOf(id);
        if (candidatesView() !== "grid" || position == null || currentEntry()?.entry.id === id) return;
        actions.current.set(host(), feedEntryAt(position).filename);
      },
      restoreToIndex,
      // Reveal one entry: immediately when its size is known, else once it is
      // (the same single navigation restore, fenced by source and intent).
      reveal: restoreBrowse,
      // a programmatic scroll in flight must not invite the snap — restores
      // call this so the next settle does not re-tidy
      quiet: quietScrolls,
      // a COMPENSATION scroll (landing/merge): applied here, never travel,
      // and the settle must not reassign current — it preserves position
      compensate: compensateFeed,
      // the single scroll entry point — the store owns the activity state
      // and the settle pipeline; the model never moves mid-gesture
      scrolled: feedScrolled,
      wheel: feedWheel,
      wantRangeNow,
      retryImage(id) { window_.retry(id); },
      // floating button: back to the top of the feed
      scrollTop() {
        cancelTransitionLanding();
        if (candidatesView() === "grid") { gridRegistration()?.reveal(0); return; }
        const col = feedScrollEl();
        if (!col) return;
        quietScrolls();
        smoothFeedOffset(0);
      },
    },

    // URL-as-mirror routing: hashchange/popstate land here. The hash adopts
    // host + file into the store; navigating away closes the workbench.
    route: {
      async changed() {
        const r = parseUrl();
        const remote = r.view === "diff" ? r.left?.source : r.host;
        if (remote && !Object.hasOwn(hostsView(), remote) && parseResourceSource(remote)?.root === "output" && remote !== "anchor") return;
        const name = Object.hasOwn(hostsView(), remote) ? remote : host();
        if (!name || !isFolderPath(r.folder ?? "")) return;
        const target = routeTarget(r);
        if (target.current != null && !isEntryName(hostsView()[name]?.kind, target.current)) return;
        let intent;
        if (name !== host() || !ownsSession(sourceSession)) {
          const loading = actions.hosts.select(name, { target, historyMode: "none" });
          intent = browseRevision;
          await loading;
        } else {
          const s = sourceSession;
          if (s.loading) {
            batch(() => {
              beginBrowse(target);
              assignCurrent(target.current ? { remote: name, image: target.current } : null, { persist: false, intent: false });
            });
            intent = browseRevision;
            await s.loadTask;
          } else if (target.current && findByFile(target.current) < 0) {
            batch(() => {
              setSt("inventory", "loading", true);
              s.pendingBrowse = true;
              beginBrowse(target);
              assignCurrent({ remote: name, image: target.current }, { persist: false, intent: false });
            });
            intent = browseRevision;
            await requestRefresh(s);
          } else {
            let idx;
            batch(() => { beginBrowse(target); s.pendingBrowse = false; idx = applyBrowseTarget(target); });
            intent = browseRevision;
            restoreBrowse(idx);
          }
        }
        if (intent !== browseRevision || host() !== name) return;
        if (r.view === "diff") await actions.diff.openDiff(r.left, r.right, { subject: r.subject });
        else {
          if (st.diff.open) setSt("diff", "open", false);
          mirrorCurrentHash();
        }
      },
    },

    // --- status stack ----------------------------------------------------------
    // transient: one shared chip, fades 6s after its last update. active:
    // pinned chips keyed by slot, visible for the activity's duration.
    // error: sticky. Warning chips clear through their producer's handle.
    status: {
      info(msg) {
        setSt("chips", (chips) => {
          const rest = chips.filter((c) => c.slot !== "transient");
          return [...rest, { slot: "transient", kind: "info", msg }];
        });
        clearTimeout(chipTimers.transient);
        chipTimers.transient = setTimeout(() => actions.status.dismiss("transient"), 6000);
      },
      action(msg, action, duration) {
        const slot = `action-${++errSeq}`;
        chipActions.set(slot, action);
        setSt("chips", chips => [...chips, { slot, kind: "info", msg,
          action: { label: action.label, ariaLabel: action.ariaLabel } }]);
        chipTimers[slot] = setTimeout(() => actions.status.dismiss(slot), duration);
        return slot;
      },
      run(slot) {
        const action = chipActions.get(slot);
        if (!action) return;
        // Consume before invoking: a double activation cannot repeat the effect.
        chipActions.delete(slot);
        const result = action.invoke();
        actions.status.dismiss(slot);
        action.dispose?.();
        return result;
      },
      active(slot, msg) {
        setSt("chips", (chips) => {
          const rest = chips.filter((c) => c.slot !== slot);
          return [...rest, { slot, kind: "active", msg }];
        });
      },
      error(msg) {
        const slot = `err-${++errSeq}`;
        setSt("chips", (chips) => [...chips, { slot, kind: "error", msg }]);
        return slot;
      },
      warning(msg) {
        const slot = `warning-${++errSeq}`;
        setSt("chips", chips => [...chips, { slot, kind: "warning", msg }]);
        return () => actions.status.dismiss(slot);
      },
      clear(slot) {
        actions.status.dismiss(slot);
      },
      dismiss(slot) {
        setSt("chips", (chips) => chips.filter((c) => c.slot !== slot));
        clearTimeout(chipTimers[slot]);
        delete chipTimers[slot];
        chipActions.get(slot)?.dispose?.();
        chipActions.delete(slot);
      },
    },

    // --- keys: bindings, capture, persisted keymap ------------------------------
    keys: {
      setFilter(v) { setKeysFilter(v); },
      register(binding, ...legacy) {
        keymap.bind(binding, ...legacy);
        bumpKeys();
      },
      togglePanel() {
        setKeysPanelOpen(!keysPanelOpen());
        setCapturing(null);
      },
      closePanel() {
        setKeysPanelOpen(false);
        setCapturing(null);
      },
      startCapture(id) { setCapturing(id); },
      cancelCapture() { setCapturing(null); },
      // key layers: open modals push themselves; Escape goes to the top one
      pushLayer(layer) {
        if (typeof layer.command !== "string" || layer.onEscape) throw new TypeError("Layer requires a command reference");
        handles.get(layer.command);
        const registration = { ...layer };
        setKeyLayers((ls) => [...ls.filter((l) => l.id !== layer.id), registration]);
        return () => setKeyLayers((ls) => ls.filter((l) => l !== registration));
      },
      // the capture hook: a pressed key rebinds the capturing action.
      // (Plain Escape never reaches here — the capture layer cancels first;
      // a modified Escape declines the layer and lands here as a rebind.)
      captureEvent(e) {
        const id = capturing();
        if (!id) return;
        const combo = comboFromEvent(e);
        const res = keymap.rebind(id, combo);
        if (res.conflict || res.error) {
          actions.status.error(res.error ?? `${combo} already bound to ${res.conflict}`);
        } else {
          const ticket = keyEdits.next();
          bumpKeys();
          setCapturing(null);
          return saveKeys({ [id]: combo }, ticket, `${id} -> ${combo}`);
        }
        bumpKeys();
        setCapturing(null);
      },
      resetOne(id) {
        const ticket = keyEdits.next();
        keymap.resetKey(id);
        bumpKeys();
        return saveKeys({ [id]: null }, ticket, `${id} reset to default`);
      },
      async resetAll() {
        const ticket = keyEdits.next();
        let saved;
        try { saved = await api.settings("core.keys"); }
        catch (error) {
          const result = mutationFailure(error, { label: "Key bindings reset", retained: true },
            message => actions.status.error(message), keyEdits.current(ticket));
          if (keyEdits.current(ticket)) {
            if (keyResetReadSlot) actions.status.clear(keyResetReadSlot);
            keyResetReadSlot = result.slot;
          }
          return result;
        }
        if (!keyEdits.current(ticket)) return { ok: false, stale: true };
        // Include local edits admitted before this read, even if their save is
        // still queued and the GET has not seen them yet.
        const ids = new Set([...Object.keys(saved), ...settingsPersistence.keys("core.keys")]);
        keymap.resetAll();
        bumpKeys();
        const result = await saveKeys(Object.fromEntries([...ids].map(id => [id, null])), ticket, "keys reset to defaults");
        if (result.ok && !result.stale && keyEdits.current(ticket) && keyResetReadSlot) {
          actions.status.clear(keyResetReadSlot); keyResetReadSlot = null;
        }
        return result;
      },
      async loadSaved() {
        const saved = await api.settings("core.keys").catch(() => ({}));
        settingsPersistence.seed("core.keys", saved ?? {});
        keymap.setKeymap(saved ?? {});
        bumpKeys();
      },
      // the ONE keydown entry point (main.tsx binds it): Escape goes to the
      // top key layer first (an open modal, a running capture), then the
      // keymap's bindings — first match wins, in registration order (the
      // panel registers before the workbench so keys.close outranks wb.close)
      dispatch(e, phase) { return inputPolicy.dispatch(e, keymap, phase); },
    },

    // --- anchors: local reference images, persisted as data URLs ----------------
    anchors: {
      load() {
        try {
          const list = (JSON.parse(localStorage.getItem(ANCHORS_LS_KEY)) || [])
            .filter((a) => a && a.name && a.src);
          setSt("anchors", reconcile(list));
        } catch {
          setSt("anchors", []);
        }
      },
      async addFiles(files) {
        for (const file of files) {
          if (!file.type.startsWith("image/")) continue;
          const [dataUrl, buf] = await Promise.all([
            readAsDataUrl(file),
            file.arrayBuffer(),
          ]);
          if (!dataUrl) continue;
          let meta = null;
          try {
            [meta] = await metaFromPngBytes(new Uint8Array(buf));
          } catch { /* metadata optional */ }
          const src = await shrinkToStore(dataUrl, file.name);
          setSt("anchors", (as) => [...as, { name: file.name, src, meta }]);
        }
        persistAnchors();
      },
      remove(name) {
        setSt("anchors", (as) => as.filter((a) => a.name !== name));
        persistAnchors();
      },
      // drag reorder: move the dragged anchor before/after the hovered one.
      // A no-op when the position would not change, and persistence waits
      // for the drop ( — stringifying every base64 anchor per pointer
      // move was the drag cost)
      reorder(draggedName, overName, before) {
        if (!draggedName || draggedName === overName) return;
        const arr = [...st.anchors];
        const from = arr.findIndex((a) => a.name === draggedName);
        if (from < 0 || arr.findIndex((a) => a.name === overName) < 0) return;
        const [item] = arr.splice(from, 1);
        const to = arr.findIndex((a) => a.name === overName);
        const insertAt = before ? to : to + 1;
        if (insertAt === from) return; // unchanged position — no write
        arr.splice(insertAt, 0, item);
        setSt("anchors", reconcile(arr));
      },
      // the drop end of a reorder: persist once 
      persist() { persistAnchors(); },
      showInfo(name, meta) { setSt("infoOverlay", { open: true, name, meta }); },
      closeInfo() { setSt("infoOverlay", "open", false); },
      setPaneWidth(w) {
        setAnchorPaneWidth(w);
        return saveSetting("core.ui", { anchorWidth: w + "px" }, "Anchor width");
      },
      async loadPaneWidth() {
        const ui = await api.settings("core.ui").catch(() => ({}));
        if (ui.anchorWidth) {
          const w = parseInt(ui.anchorWidth, 10);
          if (w) setAnchorPaneWidth(w);
        }
      },
    },

    // --- bulk actions on the selection -------------------------------------------
    bulk: {
      images() { return st.images.filter((i) => selected()[i.id]); },
      clear() { sourceSelection.clear(host(), hostsView()[host()]?.address); selectionChanged(); },
      async vote(vote) {
        const ids = actions.bulk.images().map((img) => img.id);
        const results = await Promise.all(ids.map((id) => actions.judgments.setVote(id, vote)));
        const count = results.filter((result) => result.ok).length;
        if (count) actions.status.info(`${count} image${count > 1 ? "s" : ""} ${vote === "up" ? "up-voted" : "down-voted"}`);
        return results;
      },
      async favorite() {
        const ids = actions.bulk.images().map((img) => img.id);
        const results = await Promise.all(ids.map((id) => actions.judgments.dispatch(id, { type: "set", patch: { favorite: true } })));
        const count = results.filter((result) => result.ok).length;
        if (count) actions.status.info(`${count} image${count > 1 ? "s" : ""} favorited`);
        return results;
      },
      save() {
        const images = actions.bulk.images();
        for (const img of images) {
          triggerDownload(api.entryBytesUrl(img.host, img.filename), namesFor(img).download);
        }
        actions.status.info(`saving ${images.length} image${images.length > 1 ? "s" : ""}`);
      },
    },

    // --- menu / settings rows -----------------------------------------------------
    menu: {
      setFilter(v) { setMenuFilter(v); },
      async nextImage(value) {
        setSt("ui", "nextImage", value);
        return saveSetting("core.ui", { nextImage: value }, "Next image");
      },
      async sourcePrefix(on) {
        setSt("filePrefs", "sourcePrefix", on);
        return saveSetting("core.files", { sourcePrefix: on }, "Source prefix");
      },
      async scraperToggle(on) {
        await api.setPrefetch({ enabled: on });
        setSt("scraper", reconcile(await api.prefetch().catch(() => st.scraper)));
      },
      async scraperPause() {
        await api.setPrefetch({ paused: !st.scraper?.paused });
        setSt("scraper", reconcile(await api.prefetch().catch(() => st.scraper)));
      },
      async deleteAssetsPlus(on) {
        const result = await saveSetting("core.delete", { useAssetsPlus: on }, "AssetsPlus deletion", false);
        if (!result.ok || disposed) return result;
        setSt("deletePrefs", { ...st.deletePrefs, useAssetsPlus: on });
        await refreshHosts({ invalidate: true }); // Fence pre-toggle capability observations.
        return result;
      },
    },
  };

  function anySourceHasNew() { hostsView(); return [...sourceRecords.values()].some(record=>record.hasNew); }
  createEffect(()=>{const value=anySourceHasNew();untrack(()=>faviconOwner?.update(value));});
  function entryHasNew(id) { const image=st.images[imageIdx(id)];return !!image && !!sourceRecords.get(image.host)?.isUnseen(image.arrivalSeq); }
  const stateObj = {
    workspaceSpaces: () => { spacesRevision(); return spaces.list(); },
    featureContributions: slot => registeredFeatures.flatMap(f => f.installed?.[slot] ? [{ component: f.installed[slot], ports: f.installed.ports }] : []),
    comparisonProvider: () => comparisonProvider,
    comparisonAlignments: () => [{ value: "independent", label: "Independent" }, { value: "shared", label: "Shared" },
      ...registeredFeatures.flatMap(f => (f.installed?.alignmentOptions ?? []).filter(option => !option.available || option.available()))],
    // trees — getters keep reads subscribed to the live store paths
    featureEntryActions: (target) => registeredFeatures.flatMap((feature) => {
      const action = feature[target.target === "selected" ? "bulkAction" : "cardAction"];
      return action ? [{ ...action, args: { ...action.args, ...target } }] : [];
    }),
    get hosts() { return sourceRecords.hosts(); },
    noSources,
    get sourceActivity() { return sourceRecords.activities(); },
    sourceHasNew(id) {
      hostsView(); // membership is reactive; exact IDs stay private Map keys.
      return !!sourceRecords.get(id)?.hasNew;
    },
    anySourceHasNew,
    entryHasNew,
    sourceDelivery,
    nativeMagnification,
    nativeViewport,
    railArrivalEvent: railArrivals.event,
    appVersion,
    get sourceSaving() { return sourceRecords.saving(); },
    get nodesRegistry() { return st.nodesRegistry; },
    get scraper() { return st.scraper; },
    get deletePrefs() { return st.deletePrefs; },
    get ui() { return st.ui; },
    get judgmentPrefs() { return st.judgmentPrefs; },
    get nextImage() { return st.ui.nextImage; },
    get filePrefs() { return st.filePrefs; },
    resizing,
    downloadName: (image) => namesFor(image).download,
    referenceName: (image) => namesFor(image).reference,
    get images() { return st.images; },
    get inventory() { return st.inventory.coverage !== null ? st.inventory : { ...st.inventory,
      subfolders: hostsView()[host()]?.capabilities?.subfolders ?? st.inventory.subfolders }; },
    selectedFolder,
    folderView,
    folderOptions() {
      const choices = st.inventory.folders;
      return choices.includes(selectedFolder()) ? choices : [...choices, selectedFolder()].sort();
    },
    get selected() { return selected(); },
    get anchors() { return st.anchors; },
    get diff() { return st.diff; },
    diffPair,
    diffSubject,
    viewerFeedbackEntry,
    diffKind,
    diffViews,
    diffPresentation,
    get variations() { return st.variations; },
    get infoOverlay() { return st.infoOverlay; },
    get chips() { return st.chips; },
    get metaPending() { return st.metaPending; },
    get drafts() { return st.drafts; },
    cardState(id, { current: override, surface = "card" } = {}) {
      const img = st.images[imageIdxById().get(id)];
      return cardState(img?.judgment, !!img && (override ?? currentEntry()?.entry.id === id), {
        surface, unseen: surface === "rail" && entryHasNew(id), kind: entryKind(img),
      });
    },
    get views() { return st.views; },
    // derived
    view,
    fieldsList,
    // the image-src window (a capability, not data)
    window: window_,
    // scalar atoms
    host,
    current,
    currentStack,
    currentEntry,
    currentNodeImages,
    currentCollection,
    entryFor,
    filter: () => filter().filename,
    feedFilter: filter,
    filterSummary,
    filterParameters,
    filterLoading,
    filterTotal: () => folderView().length,
    hostMenuOpen,
    menuOpen,
    menuFilter,
    keysFilter,
    capturing,
    // the keymap's action list, fanned out by the version signal
    bindings: () => { keysVersion(); return keymap.list(); },
    anchorPaneWidth,
    confirmDelete,
    keysPanelOpen,
    workspace,
    infoLayout,
    candidatesView,
    gridTileSize,
    candidatesRange,
    gridScrollTop: () => gridRegistration()?.scrollTop?.(),
    gridThumbnail(id) {
      const entry = st.images[imageIdxById().get(id)];
      return entry && mediaKind(entry.filename) === "image" ? outputDisplayUrl(entry) : null;
    },
    feedScrollEl,
    feedScrollTop,
    feedAbsoluteWrites: () => absoluteFeedWrites,
    feedDiagnostics,
    feedMotionRevision,
    feedMergeNonce,
    feedVirtualizer,
    feedActivity,
    feedMarkerEntryId,
    // One owner supplies listing/meta/measured dimensions or the fixed terminal
    // failure box. Only pending (null-size) entries stay out of the feed.
    cardSize(idx) {
      return sizes_.sizeFor(st.images[idx]);
    },
    sizeFailed: (id) => sizes_.loadFailed(id),
    differenceReason,
    pendingSizeCount,
    imageIdxById,
    feedEntryAt,
    feedPositionOf,
    entriesWithKnownSize: () => entriesWithKnownSize(),
  };

  // UI state accessor — separate reactive graph
  const uiStateObj = {
    get info() { return uiSt.info; },
    get infoGroups() { return uiSt.infoGroups; },
  };

  sourceBrowse = makeSourceBrowse({ storage, onError: (message) => actions.status.error(message),
    validCurrent: (address, name) => isEntryName(Object.values(hostsView()).find((source) => source.address === address)?.kind, name) });
  sourceSelection = makeSourceSelection({ storage, onError: message => actions.status.error(message) });
  selectionChanged();
  registerCoreCommands(handles, { ops: actions, state: stateObj });
  const publicActions = commandFacades(handles, actions, stateObj);
  inputPolicy = makeInputPolicy({ handles, state: stateObj, layers: keyLayers,
    canToggleMedia: players.canToggle,
    captureEvent: actions.keys.captureEvent, onError: (error) => actions.status.error(`input failed: ${error?.message ?? error}`) });
  return { state: stateObj, actions: publicActions, handles, ui: uiStateObj, dispose };
}

export const AppStoreContext = createContext(null);

export function useAppStore() {
  return useContext(AppStoreContext);
}
