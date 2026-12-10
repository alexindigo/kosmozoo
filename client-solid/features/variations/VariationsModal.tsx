// client-solid/features/variations/VariationsModal.tsx — the variations
// panel, declarative: the shared Modal portals it to the page level.
//
// Three tracks: unadded catalogue, explicitly enabled editor cards, summary/Run.
// All rows start off; removing a card retains its private recipe buffers.
//
// Slider rows are populated once the probe returns — the graph decides which
// parameters have a target node, and only those render. Each parameter name
// inserts the per-graph placeholder key into whichever prefix/suffix input
// was last focused. Prefix/suffix WRAP the original filename basename in the
// submission (they don't replace it).

import { createSignal, createMemo, createEffect, createResource, onMount, onCleanup, For, Show } from "solid-js";
import { iconSvg } from "/js/icons.mjs";
import { templateLabels, templateValue } from "/shared/features/variations/shared.mjs";
import { sourceOrigin, sameOrigin } from "/shared/source-origin.mjs";
import { useAppStore } from "../../store/app-store.js";
import { SliderRow } from "./SliderRow.js";
import { ModeSwitch } from "../../components/ModeSwitch.js";
import { SEED_MODES } from "/shared/features/variations/recipe-model.mjs";
import { Modal } from "../../components/Modal.js";
import { snapshotDraft, makeLeaveGuard, focusMemory } from "./draft.js";
import { makeVariationEditor } from "./editor.js";
import { makePexelsBrowse } from "./pexels-browse.js";
import { VariationDiscardConfirmation } from "./VariationDiscardConfirmation.js";
import { ImageSetPanel } from "./ImageSetPanel.js";
import { SingleLineText } from "../../components/SingleLineText.js";
import { Checkbox } from "../../components/Checkbox.js";
import { INPUT_SCALING_LABELS } from "./input-scaling.js";
import { IconButton } from "../../components/IconButton.js";
import { TextField } from "../../components/TextField.js";
import { ParameterRow } from "./ParameterRow.js";
import { isFileDrag } from "./image-drop.js";
import { matchesFieldFilter, cataloguePresentation } from "./field-filter.js";
import { ParameterCatalogue } from "./ParameterCatalogue.js";
import { CandidateEditor } from "./CandidateEditor.js";
import { makeKeyboardReveal } from "./keyboard-reveal.js";
import { UPLOAD_IMG_EXT } from "../../store/fields.js";
import { HistoryDropdown } from "./HistoryDropdown.js";
import { BatchTargets } from "./BatchTargets.js";
import { RunOn } from "./RunOn.js";
import { RunStatus } from "./RunStatus.js";
import { variationProblem, problemText } from "/shared/features/variations/problems.mjs";
import { ProblemFeedback } from "./ProblemFeedback.js";
import { makeImagePeek } from "./image-peek.js";
import { ImagePeek } from "./ImagePeek.js";

export function VariationsModal() {
  const store = useAppStore();
  createEffect(() => {
    if (!store.state.variations.open) return;
    // One dialog-lifetime guard covers the entire page, including inert areas.
    const preventFileNavigation = event => { if (isFileDrag(event.dataTransfer)) event.preventDefault(); };
    window.addEventListener("dragover", preventFileNavigation, true);
    window.addEventListener("drop", preventFileNavigation, true);
    onCleanup(() => {
      window.removeEventListener("dragover", preventFileNavigation, true);
      window.removeEventListener("drop", preventFileNavigation, true);
    });
  });
  // A permitted replacement changes the scalar mount identity, even when the
  // store reconciles the descriptor. Targets are captured for this owner only.
  return (
    <Show
      when={store.state.variations.open ? store.state.variations.session : null}
      keyed
    >
      {(session) => {
        const images = [...store.state.variations.images].map(snapshotDraft);
        const byteCounts = store.actions.variations.services.createSessionByteCounts();
        return <Modal class="vz-root" closeCommand="variations.close" closeArgs={{ session }}>
          <ModalBody session={session} images={images} cohortMode={store.state.variations.cohortMode} historyRef={snapshotDraft(store.state.variations.historyRef)} byteCounts={byteCounts} />
        </Modal>;
      }}
    </Show>
  );
}

function ModalBody(props) {
  const store = useAppStore();
  const services = store.actions.variations.services;
  const original = props.historyRef ? services.history.retained(props.historyRef.id, props.historyRef.leaseId) : null;
  const anchorIndex = original ? original.catalogueAnchor === undefined ? 0 : original.catalogueAnchor : 0;
  const image = props.images[anchorIndex ?? 0];
  // batch = more than one image: ranges become RELATIVE offsets from each
  // image's own current value (resolved by the plugin at run time), and the
  // count shows the total across the whole selection.
  const batch = props.cohortMode === "bulk" || props.images.length > 1;
  const [version, setVersion] = createSignal(0);
  const [catalogueVersion, setCatalogueVersion] = createSignal(0);
  const [selectionVersion, setSelectionVersion] = createSignal(0);
  // Membership is interactive; compilation, count planning and whole-editor
  // presentation are background work. Coalesce settlements into one owned task.
  let backgroundTask = null;
  const deferEditor = callback => {
    if (backgroundTask) return;
    const controller = new AbortController();
    backgroundTask = controller;
    const run = () => { if (controller.signal.aborted) return; backgroundTask = null; callback(); };
    if (globalThis.scheduler?.postTask) scheduler.postTask(run, { priority: "background", signal: controller.signal }).catch(error => { if (error.name !== "AbortError") throw error; });
    else { const timer = setTimeout(run, 0); controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true }); }
  };
  onCleanup(() => backgroundTask?.abort());
  // The header's selected ComfyUI is the default Run destination; otherwise the image's own.
  const hostOrigin = host => sourceOrigin(host, store.state.hosts[host]);
  const selectedHost = hostOrigin(store.state.host());
  const editor = makeVariationEditor({ targets: props.images, cohortMode: props.cohortMode, services,
    destination: selectedHost?.kind === "comfy" ? selectedHost : image.origin ?? null,
    currentOrigin: host => sourceOrigin(host, store.state.hosts[host]),
    changed: () => setVersion(value => value + 1),
    catalogueChanged: () => setCatalogueVersion(value => value + 1),
    selectionChanged: () => setSelectionVersion(value => value + 1), defer: deferEditor,
    close: () => store.handles.invoke("variations.close", { automatic: true, session: props.session }) });
  onMount(() => { editor.loadGenerationTimes(); });
   if (original) {
     try { editor.restoreHistory(original); }
     catch (error) { editor.reportProblem("restore", variationProblem("restore-failed", { phase: "recall", runId: original.id, detail: error.message })); }
   }
  const [historySelection, setHistorySelection] = createSignal(original);
  const [recallWarnings, setRecallWarnings] = createSignal([]);
  const [recallStatus, setRecallStatus] = createSignal(null);
  const [recallNotice, setRecallNotice] = createSignal(null);
  let alive = true, recalling = null;
  onCleanup(() => { alive = false; });
  const read = getter => { version(); return getter(); };
  // Pexels browsing is readonly presentation data for this mount; chosen
  // photos enter the image set through the editor's own File lane.
  const [browseVersion, setBrowseVersion] = createSignal(0);
  const pexelsBrowse = makePexelsBrowse({ api: services.pexelsApi, changed: () => setBrowseVersion(value => value + 1),
    name: id => services.pexelsServices().services.find(service => service.id === id)?.name ?? id });
  onCleanup(() => pexelsBrowse.dispose());
  services.loadPexelsServices(true);
  const pexelsSources = createMemo(() => services.pexelsServices().services.map(service => ({ source: service.id, label: service.name, url: service.url })));
  const pexelsUrls = new Map();
  createEffect(() => {
    const active = new Set(pexelsSources().map(service => service.source));
    for (const [source, { label }] of pexelsUrls) if (!active.has(source)) { pexelsBrowse.forget(source); editor.retirePexelsService(source, label); pexelsUrls.delete(source); }
    for (const { source, url, label } of pexelsSources()) {
      if (pexelsUrls.has(source) && pexelsUrls.get(source).url !== url) { pexelsBrowse.forget(source); editor.retirePexelsService(source, label); }
      pexelsUrls.set(source, { url, label });
    }
  });
  const browse = getter => { browseVersion(); return getter(); };
  const pexelsPort = id => ({
    sources: pexelsSources,
    status: services.pexelsServices,
    retryServices: () => services.loadPexelsServices(true),
    results: (service, query) => browse(() => pexelsBrowse.results(service.source, query)),
    request: (service, query) => pexelsBrowse.request(service.source, query),
    more: (service, query) => pexelsBrowse.more(service.source, query),
    retry: (service, query) => pexelsBrowse.retry(service.source, query),
    state: (service, photo) => { selectionVersion(); return editor.pexelsState(id, service.source, photo, service.url); },
    label: (service, photo) => browse(() => pexelsLabel(pexelsBrowse.photo(service.source, photo), photo)),
    thumbnail: (service, photo) => services.pexelsApi.pexelsThumbnail(service.source, photo, service.url),
    image: (service, photo) => services.pexelsApi.pexelsImage(service.source, photo, service.url),
    toggle: (service, photo) => editor.togglePexels(id, service.source, photo, service.url, service.label),
  });
  const targets = () => read(editor.targets);
  const destination = () => read(editor.destination);
  // One shared projection per editor publication. Tile/field readers must not
  // rebuild the entire image set or validate the graph on every property read.
  const rows = createMemo(() => read(() => editor.rows("numeric")));
  const imgRows = createMemo(() => read(() => editor.rows("images")));
  const enumRows = createMemo(() => read(() => editor.rows("enums")));
  const textRows = createMemo(() => read(() => editor.rows("texts")));
  const candidateRows = createMemo(() => read(() => editor.rows("candidates")));
  const catalogue = createMemo(() => read(editor.catalogue));
   const catalogueSections = createMemo(() => cataloguePresentation(catalogue()));
  const catalogueById = createMemo(() => new Map(catalogue().map(row => [row.id, row])));
  const catalogueFocus = new Map(), panelFocus = new Map();
  let pendingPanelFocus = null;
  const registerFocus = (ports, id, focus) => {
    ports.set(id, focus);
    if (ports === panelFocus && pendingPanelFocus === id) queueMicrotask(() => { if (pendingPanelFocus === id) { pendingPanelFocus = null; focus(); } });
    return () => { if (ports.get(id) === focus) ports.delete(id); };
  };
  const panelFocusPort = id => focus => registerFocus(panelFocus, id, focus);
  const setEnabled = (id, enabled) => {
    pendingPanelFocus = enabled ? id : null;
    editor.setEnabled(id, enabled);
    queueMicrotask(() => {
      if (enabled) panelFocus.get(id)?.();
      else if (fieldMatches(catalogueById().get(id))) catalogueFocus.get(id)?.();
      else filterInput?.focus();
    });
  };
  const params = () => read(() => editor.ready() ? Object.values(rows()) : null);
  const strParams = () => Object.keys(imgRows());
  const enumList = () => Object.values(enumRows());
  const textList = () => Object.values(textRows());
  const running = () => read(editor.running);
  const result = () => read(editor.result);
  const prefix = () => read(() => editor.naming("prefix"));
  const suffix = () => read(() => editor.naming("suffix"));
  const seed = () => read(() => editor.seedMode());
  const seedHint = `vz-seed-hint-${props.session}`;
  const [decision, setDecision] = createSignal(null);
  let bodyScroll, editorSurface;
  const keyboardReveal = makeKeyboardReveal({ schedule: requestAnimationFrame, cancel: cancelAnimationFrame,
    read: target => {
      if (decision() || !target?.isConnected || !bodyScroll.contains(target) || !target.matches(":focus") || !target.getClientRects().length) return null;
      const targetBox = target.getBoundingClientRect(), surface = bodyScroll.getBoundingClientRect();
      if (!targetBox.width || !targetBox.height || getComputedStyle(target).visibility !== "visible") return null;
      return { target: targetBox, viewport: { left: surface.left + bodyScroll.clientLeft, right: surface.left + bodyScroll.clientLeft + bodyScroll.clientWidth },
        left: bodyScroll.scrollLeft, maximum: bodyScroll.scrollWidth - bodyScroll.clientWidth };
    }, write: left => { bodyScroll.scrollLeft = left; } });
  createEffect(() => { if (decision()) keyboardReveal.retire(); });
  onMount(() => {
    const key = event => {
      if (event.isTrusted && event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey && !decision() && editorSurface.contains(event.target)) keyboardReveal.tab(event.target);
      else keyboardReveal.retire();
    };
    const focus = event => { if (bodyScroll.contains(event.target)) keyboardReveal.focus(event.target); else keyboardReveal.retire(); };
    const retire = () => keyboardReveal.retire();
    document.addEventListener("keydown", key, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("pointerdown", retire, true);
    document.addEventListener("pointermove", retire, true);
    window.addEventListener("blur", retire);
    onCleanup(() => {
      keyboardReveal.dispose();
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("pointerdown", retire, true);
      document.removeEventListener("pointermove", retire, true);
      window.removeEventListener("blur", retire);
    });
  });
  const [fieldFilter, setFieldFilter] = createSignal("");
  let filterInput;
  const fieldMatches = row => matchesFieldFilter(row, fieldFilter());
  const hasMatchingFields = createMemo(() => catalogue().some(row => !row.enabled && fieldMatches(row)));
  const children = new Set();
  const registerEditor = (capability) => { children.add(capability); return () => children.delete(capability); };
  let restoreFocus = () => {};
  const rememberFocus = (restore) => { restoreFocus = restore; };
  const focus = focusMemory(rememberFocus);
  const guard = makeLeaveGuard({ dirty: intent => intent?.type === "apply-history" ? intent.overlap : editor.dirty(),
    failure: problem => problem ? editor.reportProblem("transition", problem) : editor.clearProblem("transition"),
    suspend: () => { for (const child of children) child.suspend(); },
    restore: () => { for (const child of children) child.resume(); restoreFocus(); },
    decision: value => { setDecision(value); editor.decision(value); }, invalidate: editor.invalidateClose });
  onCleanup(store.actions.variations.registerOwner(props.session, { requestLeave: guard.request, requestRun: editor.run }));
  onCleanup(() => { editor.dispose(); guard.dispose(); });
  const settleRecall = promise => {
    if (recalling?.promise !== promise) return;
    recalling = null;
    if (recallNotice()?.owner === promise) setRecallNotice(null);
  };
  const recall = id => {
    if (!alive) return Promise.resolve({ status: "stale" });
    if (recalling) {
      if (recalling.id === id) return recalling.promise;
      setRecallNotice({ owner: recalling.promise, text: problemText(variationProblem("recall-busy", { phase: "recall", current: recalling.id, runId: id })) });
      return Promise.resolve({ status: "busy" });
    }
    setRecallNotice(null);
    const revision = editor.revision();
    const promise = (async () => {
      const saved = await services.history.open(id);
      let transferred = false;
      try {
         if (!alive || guard.pending() || editor.revision() !== revision) {
           if (alive) setRecallNotice({ text: problemText(variationProblem("recall-changed", { phase: "recall", runId: id })) });
           return { status: "stale" };
         }
        const plan = await editor.planRecall(saved);
        // Even a clean guard invalidates accepted close eligibility. An empty
        // overlay is a terminal selection, not an editor transition.
        const result = !plan.patch.length ? editor.applyRecall(plan) : await guard.request({ intent: { type: "apply-history", id, leaseId: saved.leaseId, revision, overlap: plan.overlap },
          cancel() {}, permit: () => editor.applyRecall(plan) });
        if (result.status === "applied") {
           transferred = true; setHistorySelection(saved);
        }
        if (result.status === "applied" || result.status === "unchanged") {
          setRecallWarnings(plan.warnings);
          setRecallStatus(plan.warnings.length || result.status === "unchanged" ? problemText(variationProblem("recall-summary", { phase: "recall", runId: id, numbers: plan.counts })) : null);
        }
         if (result.status === "stale") setRecallNotice({ text: problemText(variationProblem("recall-changed", { phase: "recall", runId: id })) });
         return result;
      } finally {
        // The transition has settled. Lease cleanup remains owned by the
        // history client (failures stay retained for retry); it must neither
        // delay this terminal result nor coalesce the next user action into it.
        settleRecall(promise);
        if (!transferred) services.history.release(saved).catch(() => {});
      }
    })();
    recalling = { id, promise };
    promise.finally(() => settleRecall(promise)).catch(() => {});
    return promise;
  };
  // refs exist solely to read the live selection and restore the caret
  // after an explicit parameter insert.
  let prefixEl, suffixEl;
  // Remember the naming target while a parameter name is focused; each input
  // retains its own live caret selection.
  const [focused, setFocused] = createSignal(null); // "prefix" | "suffix"
  // The parameter action inserts its {placeholder} at the naming input's
  // selection. The live value+selection are read at click time — direct
  // programmatic sets bypass onInput, so the signal adopts the buffer here,
  // then the write goes through the signal (the only writer). Solid's
  // signal write is synchronous outside a batch, so the caret restores
  // right after it — no microtask hop.
  const onInsertPlaceholder = (key) => {
    const which = focused() ?? "suffix";
    const el = which === "prefix" ? prefixEl : suffixEl;
    if (!el) return;
    const cur = el.value;
    const start = el.selectionStart ?? cur.length;
    const end = el.selectionEnd ?? cur.length;
    const placeholder = `{${key}}`;
    const next = cur.slice(0, start) + placeholder + cur.slice(end);
    const caret = start + placeholder.length;
    editor.edit("naming", "root", which, next);
    el.focus();
    el.setSelectionRange(caret, caret);
  };

  // The complete recorded graph is the catalogue, independent of live schema.
  // Per-source input readiness settles separately from editable recipe work.
  // Each Run destination needs its own catalogue: the workflow as that ComfyUI
  // declares it, with conflicts. Only the latest destination request installs.
   const [folderCapability, { refetch: retryFolderCapability }] = createResource(() => services.folderCapability());
  let catalogueGeneration = 0;
  const loadCatalogue = () => {
    const ticket = ++catalogueGeneration, chosen = editor.destination();
    if (original && (!chosen || anchorIndex === null)) return;
    const request = original ? services.historyCatalogue(original.id, original.leaseId, anchorIndex, chosen) : services.probe(image, chosen);
     Promise.resolve(request).then(data => { if (alive && ticket === catalogueGeneration) editor.installCatalogue(data, !!original); })
       .catch(error => { if (alive && ticket === catalogueGeneration) editor.catalogueFailure(error); });
  };
  onMount(loadCatalogue);
  const chooseDestination = host => { if (editor.setDestination(hostOrigin(host))) loadCatalogue(); };
  const retryCatalogue = () => { if (editor.retryCatalogue()) loadCatalogue(); };
  const resetOverride = id => editor.resetOverride(id);
  const resolveConflict = (id, value) => editor.resolveConflict(id, value);

   const inputSources = createMemo(() => services.inputSources().sort((a, b) => Number(b.source === image.host) - Number(a.source === image.host)));
   const destinationProblem = createMemo(() => !services.runDestinations().some(origin => origin.source === destination()?.source)
     ? variationProblem("no-destination", { phase: "destination" }) : null);
  const targetThumbnail = () => original ? batchThumbnail(image) : services.inputThumbnail(image.host, image.filename, image.origin, "output");
  const batchThumbnail = target => original ? services.historyThumbnail({ runId: original.id,
    resourceId: `target-${props.images.findIndex(image => image.id === target.id)}`, leaseId: original.leaseId })
    : services.inputThumbnail(target.host, target.filename, target.origin, "output");
  const currentThumbnail = row => original ? services.historyThumbnail({ runId: original.id, resourceId: original.targets[anchorIndex]?.graphResources?.[row.id], leaseId: original.leaseId }) : services.inputThumbnail(image.host, row.current, image.origin, row.currentRoot);
  const unavailable = () => {
    const missing = targets().filter(target => target.unavailable);
    return missing.length ? problemText(variationProblem("saved-unavailable", { phase: "history", numbers: { unavailable: missing.length, total: targets().length }, names: missing.map(target => `${target.filename}: ${target.unavailable}`) })) : original ? read(() => editor.sourceProblem()) : null;
  };
  let initializedImages = false;
  createEffect(() => {
    if (!read(editor.ready) || !strParams().length) return;
    if (initializedImages) return;
    initializedImages = true;
    editor.loadSourceInputs(image.origin);
  });

  const onToggle = (key, checked) => {
    setEnabled(key, checked);
  };

  const onRange = (key, { min, max }) => {
    editor.range(key, { min, max });
  };

  const onIncrement = (key, rawIncrement) => {
    editor.edit("numeric", key, "rawIncrement", rawIncrement);
  };

  // Enablement changes membership only; automatic names are a compile projection.
  const onImgToggle = (id, checked) => {
    setEnabled(id, checked);
  };
  const registerImagePopup = close => {
    const disown = store.handles.own("variations.images.close", close);
    const unlayer = store.actions.keys.pushLayer({ id: "variations-images", command: "variations.images.close", phase: "capture" });
    return () => { unlayer(); disown(); };
  };
  // One Space peek owner for the picker and the chosen set; the dispatcher's
  // capture layer admits the keydown and the owner observes its own release.
  const [peekVersion, setPeekVersion] = createSignal(0);
  const peek = makeImagePeek({ changed: () => setPeekVersion(value => value + 1) });
  onCleanup(() => peek.dispose());
  onCleanup(store.handles.own("variations.peek.start", () => peek.start()));
  onCleanup(store.actions.keys.pushLayer({ id: "variations-peek", command: "variations.peek.start", phase: "capture",
    keys: { " ": {} }, decline: event => !peek.admits(event) }));
  const peekTarget = descriptor => { const target = peek.target(descriptor); onCleanup(target.retire); return target.props; };
  const registerTabKeys = (capability, group = "source") => {
    const command = group === "feed" ? "variations.feed-tabs.move" : "variations.tabs.move";
    const disown = store.handles.own(command, capability.move);
    const unlayer = store.actions.keys.pushLayer({ id: `variations-${group}-tabs`, command, phase: "capture",
      keys: { ArrowLeft: { step: -1 }, ArrowRight: { step: 1 }, Home: { step: "first" }, End: { step: "last" } },
      decline: event => !capability.contains(event.target) });
    return () => { unlayer(); disown(); };
  };

  // Catalogue Add and the shared remove action own axis membership; option
  // checkboxes pick values through the existing imageParams channel.
  // The current value starts pre-checked — unchecking it is how the current
  // combo leaves the sweep.
  const onEnumToggle = (id, checked) => {
    setEnabled(id, checked);
  };
  const onEnumPick = (id, v, checked) => {
    const r = enumRows()[id];
    editor.edit("enums", id, "picks", checked ? [...r.picks, v] : r.picks.filter(value => value !== v));
  };

  // Text sweep rows: explicit membership; the textarea holds
  // one literal template to expand (pre-filled with the current text)
  const onTextToggle = (id, checked) => {
    setEnabled(id, checked);
  };
  const onTextField = (id, field, value) => {
    editor.edit("texts", id, field, value);
  };
  const onTextTpl = (id, label, value) => {
    editor.template(id, label, value);
  };

  // Row order mirrors the info panel: registry title (fallback class_type),
  // then input name; per-instance rows of one type+input keep graph (probe)
  // order, and prompt (CLIPTextEncode) rows sink to the bottom — exactly the
  // info panel's group order. Stable scalar keys retain active editor identity.
  const enumById = createMemo(() => new Map(enumList().map((p) => [p.id, p])));
  const textById = createMemo(() => new Map(textList().map((p) => [p.id, p])));
  const orderedItems = createMemo(() => catalogue().filter(row => row.domain !== "images").map(row =>
    ({ numeric: "num:", enums: "enum:", texts: "txt:", candidates: "candidate:" })[row.domain] + row.id));

  const tally = createMemo(() => read(editor.preview));
  const valueSummary = id => {
    const count = tally().axes.find(axis => axis.id === id)?.count ?? "—";
    return `${count} ${count === 1 ? "value" : "values"}`;
  };

  return (
    <div class="vz-panel" data-session={props.session}>
      <div ref={editorSurface} class="vz-editor" inert={!!decision()}>
        <div class="vz-header">
          <SingleLineText class="vz-title" value="Generate image variations" />
          <HistoryDropdown history={services.history} state={services.historyState} thumbnail={services.historyThumbnail} registerThumbnail={services.registerThumbnail}
            registerPopup={registerImagePopup} registerEditor={registerEditor} rememberFocus={rememberFocus} bulk={batch}
            selected={historySelection()} targetCount={targets().length} warnings={recallWarnings()} recallStatus={recallStatus()} notice={recallNotice()?.text ?? ""} onRecall={recall} />
           <RunOn destinations={services.runDestinations()} value={destination()?.source ?? ""} offline={host => !store.state.hosts[host]?.online}
             problem={destinationProblem()}
            fixed={running()} onChoose={chooseDestination} focus={focus} />
          <IconButton chrome size="md" variant="plain vz-close" title="Close"
            onAction={() => store.handles.invoke("variations.close", { session: props.session })}
            icon={iconSvg("x")} />
        </div>
        <div ref={bodyScroll} class="vz-body-scroll"><div class="vz-body">
          <div class="vz-catalogue">
            <div class="vz-filter-tools">
              <TextField controlClass="vz-field-filter" ref={filterInput} type="text" placeholder="Filter fields" aria-label="Filter fields"
                {...focus} value={fieldFilter()} onInput={event => setFieldFilter(event.currentTarget.value)}
                trailing={<Show when={fieldFilter()}><IconButton chrome size="md" variant="plain vz-filter-clear" title="Clear field filter" icon={iconSvg("x")}
                  onAction={() => { setFieldFilter(""); filterInput.focus(); }} /></Show>} />
            </div>
            <ParameterCatalogue sections={catalogueSections()} row={id => catalogueById().get(id)} cohort={targets()} matches={fieldMatches}
              registerPopup={registerImagePopup} registerEditor={registerEditor}
              previewActive={!decision() && sameOrigin(image.origin, sourceOrigin(image.host, store.state.hosts[image.host]))}
              thumbnail={currentThumbnail} registerThumbnail={services.registerThumbnail}
              ready={params() !== null} anyMatch={hasMatchingFields()} onAdd={id => setEnabled(id, true)}
              onFiles={(id, resources) => editor.dropImages(id, resources, name => UPLOAD_IMG_EXT.test(name))}
              registerFocus={(id, focus) => registerFocus(catalogueFocus, id, focus)} />
          </div>
          <div class="vz-left">
            <div class="vz-sliders">
              <Show when={params() !== null && !catalogue().some(row => row.enabled)}><SingleLineText class="vz-loading vz-editing-empty" value="Add a parameter from the left to edit it." /></Show>
              {/* One chosen set, independent of how each image was acquired. */}
              <For each={strParams()}>
                {(id) => {
                  const r = () => imgRows()[id];
                  return (
                    <Show when={r()?.enabled}>
                      <ImageSetPanel id={id} row={r} cohort={targets()} onEnable={checked => onImgToggle(id, checked)} registerFocus={panelFocusPort(id)}
                         totalSelected={(() => { selectionVersion(); return editor.imageCount(id); })()}
                         onInsert={onInsertPlaceholder} onReset={resetOverride}
                         onFiles={(resources, index) => editor.dropImages(id, resources, name => UPLOAD_IMG_EXT.test(name), index)}
                        onAdd={(items, index) => editor.addImages(id, items, index)} onRemove={item => editor.removeImage(id, item)}
                        onMove={(item, index) => editor.moveImage(id, item, index)} onRotate={(item, direction) => editor.rotateImage(id, item, direction)}
                        onToggleTarget={() => editor.toggleTargetImage(id)}
                        targetThumbnail={targetThumbnail} archiveThumbnail={services.historyThumbnail}
                         thumbnail={(name, root = "input", item) => item?.kind === "pexels" ? services.pexelsApi.pexelsThumbnail(item.service, item.photo, item.url)
                           : services.inputThumbnail(item?.source ?? image.host, name, item?.origin ?? image.origin, root)}
                         fullImage={item => item?.kind === "pexels" ? services.pexelsApi.pexelsImage(item.service, item.photo, item.url) : null}
                         sources={inputSources()} sourceInputs={(origin, root, _query, filters) => { catalogueVersion(); return editor.sourceInputs(origin, root, filters); }}
                         inputSelection={(origin, root) => { selectionVersion(); return editor.sourceInputSelection(id, origin, root); }}
                        onSource={(origin, root) => editor.loadSourceInputs(origin, false, root)} onRetrySource={(origin, root) => editor.loadSourceInputs(origin, true, root)}
                         inputState={(origin, name, root) => { selectionVersion(); return editor.sourceInputState(id, origin, name, root); }}
                        onToggleInput={(origin, name, root) => editor.toggleSourceInput(id, origin, name, root)}
                        inputThumbnail={(origin, name, root) => services.inputThumbnail(origin.source, name, origin, root)} registerTabKeys={registerTabKeys}
                        byteCounts={props.byteCounts}
                        registerThumbnail={services.registerThumbnail}
                        pathThumbnail={services.pathThumbnail} onAddFolder={path => editor.addFolder(id, path)}
                         folderCapability={() => folderCapability.error ? null : folderCapability()} folderError={() => folderCapability.error} onRetryFolder={retryFolderCapability} onChooseFolder={services.chooseFolder}
                        pexels={pexelsPort(id)} peekTarget={peekTarget}
                        registerPopup={registerImagePopup} registerEditor={registerEditor} rememberFocus={rememberFocus} />
                    </Show>
                  );
                }}
              </For>
              {/* One ordered list; only explicitly enabled cards render here. */}
              <Show
                when={params() !== null}
                fallback={<SingleLineText class="vz-loading" value="Reading workflow…" />}
              >
                <Show
                  when={orderedItems().length > 0}
                  fallback={<Show when={!fieldFilter().trim()}><SingleLineText class="vz-loading" value={problemText(variationProblem("catalogue-empty", { phase: "catalogue", target: { name: targets()[0]?.filename } }))} /></Show>}
                >
                  <For each={orderedItems()}>
                    {(itemId) => {
                      if (itemId.startsWith("candidate:")) {
                        const id = itemId.slice(10), row = () => candidateRows()[id];
                        return <Show when={row()?.enabled}><CandidateEditor row={row} cohort={targets()} summary={valueSummary(id)}
                          onEnable={enabled => setEnabled(id, enabled)} registerFocus={panelFocusPort(id)} rememberFocus={rememberFocus}
                          onInsert={onInsertPlaceholder} nodes={read(() => editor.connectionNodes(id))}
                          onCandidate={(index, raw) => editor.candidate(id, index, raw)} onAdd={() => editor.addCandidate(id)}
                          onRemove={index => editor.removeCandidate(id, index)} onMove={(from, to) => editor.moveCandidate(id, from, to)}
                          onPick={(raw, on) => editor.pickCandidate(id, raw, on)} onConnection={(index, node, slot) => editor.connection(id, index, node, slot)}
                          onReset={resetOverride} onResolve={resolveConflict} /></Show>;
                      }
                      if (itemId.startsWith("enum:")) {
                        const id = itemId.slice(5);
                        const p = enumById().get(id);
                        return (
                           <Show when={p && enumRows()[id]?.enabled}>
                            <EnumRow
                              p={p}
                              row={() => enumRows()[id]}
                              cohort={targets()}
                               registerFocus={panelFocusPort(id)}
                              onToggle={onEnumToggle}
                              onPick={onEnumPick}
                              onReset={resetOverride}
                              onResolve={resolveConflict}
                              onInsert={onInsertPlaceholder}
                              rememberFocus={rememberFocus}
                            />
                          </Show>
                        );
                      }
                      if (itemId.startsWith("txt:")) {
                        const id = itemId.slice(4);
                        const p = textById().get(id);
                        return (
                           <Show when={p && textRows()[id]?.enabled}>
                            <TextRow
                              p={p}
                              row={() => textRows()[id]}
                              cohort={targets()}
                               registerFocus={panelFocusPort(id)}
                              onToggle={onTextToggle}
                              onField={onTextField}
                              onTpl={onTextTpl}
                              onReset={resetOverride}
                              onInsert={onInsertPlaceholder} summary={valueSummary(id)}
                              rememberFocus={rememberFocus}
                            />
                          </Show>
                        );
                      }
                      const key = itemId.slice(4);
                      const row0 = rows()[key];
                      const p = row0.tuning;
                      return (
                        <Show when={rows()[key]?.enabled}><SliderRow
                          row={() => rows()[key]}
                          cohort={targets()}
                           registerFocus={panelFocusPort(key)}
                          param={{ ...p, key, label: row0.label }}
                          current={() => rows()[key]?.current ?? null}
                          enabled={() => !!rows()[key]?.enabled}
                          increment={() => rows()[key]?.increment}
                          rawIncrement={() => rows()[key]?.rawIncrement ?? ""}
                          placeholderKey={key}
                          relative={batch}
                          onToggle={onToggle}
                          onRange={onRange}
                          onIncrement={onIncrement}
                          onReset={resetOverride}
                          onField={(key, name, value) => editor.edit("numeric", key, name, value)}
                          onInsert={onInsertPlaceholder} summary={valueSummary(key)}
                          registerEditor={registerEditor} rememberFocus={rememberFocus}
                         /></Show>
                      );
                    }}
                  </For>
                </Show>
              </Show>
            </div>
          </div>
          <div class="vz-right">
            <div class="vz-sidebar-body">
            <div class="vz-count-group">
              <SingleLineText class="vz-rlabel" value={tally().overLimit ? "Variations (over limit)" : tally().exact ? "Variations" : tally().status === "invalid" ? "Check the recipe" : "Estimated variations"} />
              <span class="vz-rlabel vz-time-label">Estimated time:</span>
              <SingleLineText class={"vz-count" + (tally().n >= 1e15 ? " vz-count-large" : "") + (tally().overLimit ? " vz-count-over-limit vz-count-hot" : tally().n > 1000 ? " vz-count-hot" : tally().n > 100 ? " vz-count-warn" : "")}
                 value={tally().status === "invalid" ? "--" : tally().display} hint={tally().fullCount} aria-busy={tally().busy ? "true" : "false"} />
              <SingleLineText class="vz-time-value" value={tally().timeEstimate.display}
                hint="Based on original image generation times and the displayed job-count estimate. Edited settings can change speed; existing queues are not included. Independent backends may run concurrently." />
               <p class="vz-count-sub" title={tally().countChain || tally().breakdown}>{tally().countChain || tally().breakdown}</p>
            </div>
            <div class="vz-naming-group">
              <span class="vz-rlabel">Output names</span>
              <label for={`prefix-${props.session}`}>Prefix</label>
              <TextField
                id={`prefix-${props.session}`} type="text" class="vz-tinput vz-prefix" ref={prefixEl}
                value={prefix()}
                title="Click a parameter name to insert its token at the caret"
                {...focus} onFocus={(e) => { setFocused("prefix"); focus.onFocus(e); }}
                onInput={(e) => editor.edit("naming", "root", "prefix", e.currentTarget.value)}
              />
              <label for={`suffix-${props.session}`}>Suffix</label>
              <TextField
                id={`suffix-${props.session}`} type="text" class="vz-tinput vz-suffix" ref={suffixEl}
                value={suffix()}
                title="Click a parameter name to insert its token at the caret"
                {...focus} onFocus={(e) => { setFocused("suffix"); focus.onFocus(e); }}
                onInput={(e) => editor.edit("naming", "root", "suffix", e.currentTarget.value)}
              />
               <div class="vz-output-preview" classList={{ "vz-output-empty": !tally().naming.example }}>
                <span>Example</span>
                <SingleLineText class="vz-output-example" value={tally().naming.example ?? ""} hint={tally().naming.help} />
               </div>
               <div class="vz-seed-mode">
                 <span>Seed</span>
                 <ModeSwitch label="Seed" value={seed().mode} disabled={seed().disabled} describedBy={seed().disabled || seed().partialOverride ? seedHint : undefined}
                   options={Object.entries(SEED_MODES).map(([value, label]) => ({ value, label }))} onChange={mode => editor.setSeedMode(mode)} />
                 <Show when={seed().disabled || seed().partialOverride}><span id={seedHint} class="vz-seed-hint">{seed().partialOverride ? "A seed override takes precedence for some images." : "A seed override takes precedence."}</span></Show>
               </div>
               <div class="vz-naming-feedback" role="status" title={[...(tally().naming.notices ?? []), ...(tally().naming.problems ?? [])].map(problemText).join("\n")}>
                 <ProblemFeedback problems={[...(tally().naming.notices ?? []), ...(tally().naming.problems ?? [])]} />
               </div>
            </div>
            </div>
             <RunStatus preview={tally()} result={result()} unavailable={unavailable()} onRetry={retryCatalogue}
               destinationConflict={read(editor.destinationConflictStatus)} onAutoResolve={() => editor.autoResolveConflicts()}
               problems={[...(read(editor.problems)), ...(tally().notices ?? []), ...(tally().naming?.notices ?? []), ...(destinationProblem() ? [destinationProblem()] : [])]} />
            <div class="vz-run-slot">
              <div class="vz-run-options">
                <div class="vz-submission-slot">
                  <Show when={!unavailable() && running()}>
                    <div class="vz-submitting" role="status" aria-live="polite">
                      <span class="vz-submit-spinner" aria-hidden="true" />
                      <SingleLineText value={`Submitting ${read(editor.submission)?.sent ?? "--"} / ${read(editor.submission)?.total ?? "--"}`} />
                    </div>
                  </Show>
                </div>
                <div class="vz-input-scaling" role="group" aria-label="Input scaling">
                  <For each={Object.entries(INPUT_SCALING_LABELS)}>{([direction, label]) =>
                    <label><Checkbox size="option" checked={read(editor.inputScaling)[direction]}
                      disabled={!!decision()} onChange={enabled => editor.setInputScaling(direction, enabled)} />
                      <SingleLineText value={label} />
                    </label>
                  }</For>
                </div>
              </div>
              <div class="vz-run-action">
                <Show when={!unavailable()}><Show when={!running()} fallback={
                  <button class="vz-cancel-run" type="button" disabled={!read(editor.canCancelRun)} onClick={() => editor.cancelRun()}>Cancel Run</button>
                }>
                  <button class="vz-run" disabled={!!destinationProblem() || !read(editor.canRun)} onClick={() => store.handles.invoke("variations.run")}><SingleLineText value="Run" /></button>
                </Show></Show>
              </div>
            </div>
          </div>
        </div></div>
        <BatchTargets targets={targets()} thumbnail={batchThumbnail} registerThumbnail={services.registerThumbnail}
          showProblem={batch} problem={id => read(() => editor.targetProblem(id))} outcome={id => read(() => editor.targetOutcome(id))}
          generationTime={id => read(() => editor.generationTime(id))} removable={!running()}
          rememberFocus={rememberFocus} onRemove={id => editor.removeTarget(id)} />
      </div>
      <ImagePeek state={() => { peekVersion(); return peek.state(); }} register={services.registerThumbnail} />
      <Show when={decision()}>
        <VariationDiscardConfirmation owner={props.session} running={running()} applying={decision().type === "apply-history"} onCancel={guard.cancel} onDiscard={guard.discard} />
      </Show>
    </div>
  );
}

// One enum sweep row: shared heading and the host's filterable option list.
// The current option starts checked and retains its existing marker.
// Props convention mirrors SliderRow:
// p is stable per row, row is a GETTER, interactions report through the
// callbacks — the row never reaches into its parent.
function EnumRow(props) {
  const focus = focusMemory(props.rememberFocus);
  const [filter, setFilter] = createSignal("");
  const r = () => props.row();
  return (
    <ParameterRow class="vz-imgrow vz-enumrow" row={r} cohort={props.cohort} enabled={() => r().enabled} filteredOut={props.filteredOut}
      attributes={{ "data-enum-id": props.p.id }} onEnable={checked => props.onToggle(props.p.id, checked)}
      registerFocus={props.registerFocus} onInsert={props.onInsert} onReset={props.onReset} onResolve={props.onResolve} summary={`${r().picks.length} ${r().picks.length === 1 ? "option" : "options"}`}>
        <div class="vz-imgrow-body vz-enum-body">
          <Show when={r().values.length > 10}>
            <div class="vz-enum-filter-line">
              <TextField
                {...focus}
                type="text" class="vz-enum-filter" placeholder="filter…"
                aria-label={`Filter ${r().label} options`}
                value={filter()}
                onInput={(e) => setFilter(e.currentTarget.value)}
              />
              <SingleLineText class="vz-enum-selected" value={`${r().picks.length} selected`} />
            </div>
          </Show>
          <EnumOptions row={r} filter={filter()} onPick={props.onPick} focus={focus} />
        </div>
    </ParameterRow>
  );
}

// Own the list's intrinsic sizing and native resize lifetime with its body.
// Selection never participates in ordering; the current item stays visible
// before the filtered catalogue, even when it doesn't match the query.
function EnumOptions(props) {
  const r = () => props.row();
  const compact = () => r().values.length <= 10;
  // A picked value this host does not offer stays listed (red) so it can be unpicked.
  const missing = createMemo(() => r().picks.filter(value => !r().values.includes(value)));
  const filtered = createMemo(() => {
    const values = r().values, current = r().current;
    if (compact()) return [...missing(), ...values];
    const query = props.filter.trim().toLowerCase();
    return [...missing(), ...values.filter(value => value === current),
      ...values.filter(value => value !== current && value.toLowerCase().includes(query))];
  });
  let list, option, check;
  onMount(() => {
    if (!compact()) return;
    const context = document.createElement('canvas').getContext('2d');
    const measure = () => {
      if (!option) return;
      // Measure glyphs with the native label's font and our own checkbox slot.
      // Shared Checkbox/SingleLineText DOM remains private to those components.
      const style = getComputedStyle(option);
      context.font = style.font;
      const width = Math.max(...r().values.map(value => context.measureText(value).width))
        + check.getBoundingClientRect().width + parseFloat(style.columnGap);
      if (Number.isFinite(width)) list.style.setProperty('--vz-option-width', `${Math.ceil(width) + 1}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    onCleanup(() => observer.disconnect());
  });
  return <div ref={list} class={"vz-enum-list" + (compact() ? " vz-enum-grid" : "")}>
    <For each={filtered()}>
      {(v) => (
        <label ref={option} class={"vz-enum-opt" + (v === r().current ? " vz-enum-current" : "")} classList={{ "vz-enum-picked": r().picks.includes(v), "vz-enum-missing": missing().includes(v) }}>
          <span ref={check} class="vz-enum-check">
            <Checkbox
              {...props.focus}
              size="option"
              checked={r().picks.includes(v)}
              onChange={checked => props.onPick(r().id, v, checked)}
            />
          </span>
          <SingleLineText class="vz-enum-opt-name" value={v} />
        </label>
      )}
    </For>
    <Show when={!filtered().length}><p class="vz-field-help">No options match “{props.filter}”.</p></Show>
  </div>;
}

// Native content/width measurements stay local to the textarea. CSS supplies
// the one-to-eight-line bounds; recipe changes and wrapping both resize it.
function AutoSizeTextArea(props) {
  let input;
  const resize = () => {
    input.style.height = 'auto';
    const style = getComputedStyle(input);
    input.style.height = `${input.scrollHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)}px`;
  };
  createEffect(() => { props.value; resize(); });
  onMount(() => {
    let width;
    const observer = new ResizeObserver(() => {
      const next = input.clientWidth;
      if (next !== width) { width = next; resize(); }
    });
    observer.observe(input);
    onCleanup(() => observer.disconnect());
  });
  return <TextField multiline {...props} ref={input} rows="1" />;
}

// One text sweep row: shared heading and a textarea holding one literal template (the
// current text pre-filled). Each {{label}} in the text spawns a substitution
// input below the textarea (semicolon-separated values, cartesian-expanded
// at tally/run time). Same props convention as EnumRow/SliderRow.
function TextRow(props) {
  const focus = focusMemory(props.rememberFocus);
  const r = () => props.row();
  return (
    <ParameterRow class="vz-imgrow vz-textrow" row={r} cohort={props.cohort} enabled={() => r().enabled} filteredOut={props.filteredOut}
      attributes={{ "data-text-id": props.p.id }} onEnable={checked => props.onToggle(props.p.id, checked)}
      registerFocus={props.registerFocus} onInsert={props.onInsert} onReset={props.onReset} summary={props.summary}>
        <div class="vz-imgrow-body vz-enum-body">
          <AutoSizeTextArea
            {...focus}
            class="vz-text-values"
            aria-label={`${r().label} template`}
            placeholder="text template — {{label}} adds a substitution axis"
            value={r().text}
            onInput={(e) => props.onField(props.p.id, "text", e.currentTarget.value)}
          />
          <For each={templateLabels(r().text)}>
            {(lab) => (
              <div class="vz-tpl-row">
                <SingleLineText class="vz-tpl-label" value={lab} />
                <TextField
                  {...focus}
                   type="text" class="vz-tpl-input"
                  aria-label={`${r().label}: ${lab} alternatives`}
                  aria-invalid={!String(templateValue(r().tpl, lab) ?? "").trim()}
                  value={templateValue(r().tpl, lab) ?? ""}
                  placeholder="values; separated; by; semicolons"
                  onInput={(e) => props.onTpl(props.p.id, lab, e.currentTarget.value)}
                />
              </div>
            )}
          </For>
        </div>
    </ParameterRow>
  );
}

// Picker names stay tooltip/accessibility text: the photo's description and
// its photographer, as Pexels asks.
function pexelsLabel(photo, id) {
  if (!photo) return `Photo ${id}`;
  const title = photo.alt || `Photo ${id}`;
  return photo.photographer ? `${title} - photo by ${photo.photographer}` : title;
}
