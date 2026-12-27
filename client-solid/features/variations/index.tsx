// client-solid/features/variations/index.tsx — the variations feature:
// batch parameter sweep from a card. Exports the feature contract:
// { install, Modal, cardAction, bulkAction }.

import { iconSvg } from "/js/icons.mjs";
import { VariationsModal } from "./VariationsModal.js";
import * as api from "./api.js";
import { makeVariationSession } from "./session.js";
import { variationCommands } from "./commands.js";
import { sourceOrigin, validOrigin, sameOrigin } from "/shared/source-origin.mjs";
import { judgmentVisible } from "/js/image-visibility-model.mjs";
import { createRoot, createSignal, onCleanup } from "solid-js";
import { makeHistoryClient } from "./history-client.js";
import { HistoryPanel } from "./HistoryPanel.js";
import { makePexelsServices } from "./pexels-services.js";
import { rotateImageFile } from "./image-rotate.js";
import { PexelsSettings } from "./PexelsSettings.js";
import { problemText } from "/shared/features/variations/problems.mjs";
import { makeByteCounts } from "./byte-counts.js";

// Assembly injects modal services and registers owner-safe command definitions.
export function install(store) {
  return createRoot(disposeRoot => {
  const [historyRevision, setHistoryRevision] = createSignal(0);
  const report = problem => store.reportError(problemText(problem));
  let clearCleanup;
  const history = makeHistoryClient({ api, changed: () => setHistoryRevision(n => n + 1), notifyProblem: report,
    notifyCleanup(problem) {
      if (problem) clearCleanup = store.reportWarning(problemText(problem));
      else { clearCleanup?.(); clearCleanup = undefined; }
    } });
  onCleanup(() => clearCleanup?.());
  const historyState = () => { historyRevision(); return history.state(); };
  const activate = () => history.activate();
  window.addEventListener("focus", activate); window.addEventListener("pageshow", activate);
  const [pexelsRevision, setPexelsRevision] = createSignal(0);
  const pexels = makePexelsServices({ api, changed: () => setPexelsRevision(n => n + 1) });
  const pexelsState = () => { pexelsRevision(); return pexels.state(); };
   const broker = makeVariationSession({ read: () => store.state.variations, report,
    write: (opening) => store.setSt("variations", store.reconcile(opening)) });
  function readByteCount(address, options) {
    return store.surfaceControl(() => api.headBytes(address, options), options);
  }
  function createSessionByteCounts() {
    const owner = makeByteCounts({ head: readByteCount });
    onCleanup(owner.dispose);
    return owner;
  }
  const services = {
    // modal I/O — the feature's api.js owns the transport; the modal keeps
    // session-scoped results (probe params, file lists) in local signals
    probe(image, destination) { return api.probe(image, destination); },
    historyCatalogue: api.historyCatalogue,
    plan: api.plan,
    // Every ComfyUI source can be a Run destination; the header selection is the default.
    runDestinations: () => Object.keys(store.state.hosts).filter(host => store.state.hosts[host].kind === "comfy")
      .map(host => sourceOrigin(host, store.state.hosts[host])).filter(validOrigin),
    generationTime: api.generationTime,
    history, historyState, historyThumbnail: api.historyThumbnail,
    inputList(hostName, origin, root = "input") { return api.inputList(hostName, origin, root); },
    outputCandidate(origin, record) {
      // Exact local entries include optimistic writes and identity-safe rollback.
      // A foreign catalogue retains its own judgments, never a name/hash alias.
      const local = sameOrigin(origin, sourceOrigin(origin.source, store.state.hosts[origin.source]))
        ? store.state.entryFor({ remote: origin.source, image: record.name })?.entry : null;
      const current = local?.filename === record.name && local.host === origin.source &&
        (local.outputRevision ?? 0) >= (record.outputRevision ?? 0) ? local : record;
      return { judgment: current.judgment, visible: judgmentVisible(current.judgment, store.state.judgmentPrefs), model: current === local ? local.meta?.model : record.model };
    },
    uploadInput(hostName, form, origin) { return api.uploadInput(hostName, form, origin); },
    inspectImage: api.inspectImage,
    inputThumbnail: api.inputThumbnail,
    createSessionByteCounts,
    readInput: api.readInput,
    readPath: api.readPath,
    readArchive: api.readArchive,
    rotateImage: rotateImageFile,
    inputSources: () => Object.keys(store.state.hosts).filter(host => store.state.hosts[host].kind === "comfy" && store.state.hosts[host].capabilities?.list !== false)
      .map(host => sourceOrigin(host, store.state.hosts[host])).filter(validOrigin),
    // Thumbnail bytes share the feed's engine route and browser connections:
    // they join the Store's one acquisition policy as foreground displays.
    registerThumbnail: input => store.surfaceDisplay(input),
    listFolder: api.listFolder,
    folderCapability: api.folderCapability,
    chooseFolder: api.chooseFolder,
    pathThumbnail: api.pathThumbnail,
    inspectPath: api.inspectPath,
    uploadPath: api.uploadPath,
    pexelsServices: pexelsState,
    loadPexelsServices: force => pexels.load(force),
    pexelsApi: { pexelsPhotos: api.pexelsPhotos, pexelsThumbnail: api.pexelsThumbnail, pexelsImage: api.pexelsImage },
    readPexelsPhoto: api.readPexelsPhoto,
    async run(payload) {
      if (!payload.history) throw new Error("A durable history capture is required before Run");
      const { ok, status, text } = await api.run(payload);
      let data = null;
      try { data = api.readRunResult(text); } catch { /* non-JSON error body */ }
      return { ok, status, data, text };
    },
  };
  return {
    workspaceSpaces: [{ id: "variation-history", title: "Variations history", icon: "history", component: HistoryPanel,
      ports: { history, state: historyState, thumbnail: api.historyThumbnail, registerThumbnail: input => store.surfaceDisplay(input),
        recall: id => store.handles.invoke("variations.history.open", { id }) } }],
    settingsRow: PexelsSettings,
    dispose() { window.removeEventListener("focus", activate); window.removeEventListener("pageshow", activate); pexels.dispose(); const cleanup = history.dispose(); disposeRoot(); return cleanup; },
    ownedCommands: [
      ...["variations.discard.cancel", "variations.images.close"].map(id => ({ id, validate: args => Object.keys(args).length === 0 })),
      { id: "variations.tabs.move", validate: args => Object.keys(args).length === 1 && [-1, 1, "first", "last"].includes(args.step) },
      { id: "variations.feed-tabs.move", validate: args => Object.keys(args).length === 1 && [-1, 1, "first", "last"].includes(args.step) },
      { id: "variations.peek.start", description: "peek at the hovered image while Space is held", validate: args => Object.keys(args).length === 0 },
    ],
     commands: [...variationCommands({ state: store.state, broker, report }),
      { id: "variations.history.open", description: "recall original variation run", validate: args => Object.keys(args).length === 1 && typeof args.id === "string",
        async execute({ id }) {
          const opening = broker.captureOpening();
          const record = await history.open(id);
          let transferred = false;
          try {
            const result = await broker.openHistory(record, opening);
            transferred = result.status === "applied";
            return result;
          } finally {
            // The history owner retains cleanup failures; they are not recall results.
            if (!transferred) await history.release(record).catch(() => {});
          }
        } }],
    ports: {
      services,
      registerOwner: broker.register,
      pexels: { state: pexelsState, status: id => { pexelsRevision(); return pexels.status(id); }, checkAll: pexels.checkAll,
        load: pexels.load, create: pexels.create, update: pexels.update, remove: pexels.remove },
      open: (image) => store.handles.invoke("variations.open", { id: image.id }),
    },
  };
  });
}

export function Modal() {
  return <VariationsModal />;
}

export const cardAction = {
  icon: iconSvg("wand", 16),
  variant: "variations",
  title: "generate variations",
  command: "variations.open",
};

export const bulkAction = {
  icon: iconSvg("wand", 16),
  variant: "variations",
  title: "generate variations of all selected (one relative sweep, applied to each)",
  command: "variations.open", args: { bulk: true },
};
