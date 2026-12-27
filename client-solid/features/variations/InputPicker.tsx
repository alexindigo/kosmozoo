import { createSignal, createMemo, createEffect, createUniqueId, onMount, onCleanup, For, Show } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { useClickOutside } from "../../lib/click-outside.js";
import { focusMemory } from "./draft.js";
import { Thumbnail, ThumbnailJudgments } from "./Thumbnail.js";
import { ImageAction } from "./ImageAction.js";
import { SingleLineText } from "../../components/SingleLineText.js";
import { popoverPlacement } from "../../lib/popover-placement.js";
import { Chevron } from "../../components/Select.js";
import { IconButton } from "../../components/IconButton.js";
import { TextField } from "../../components/TextField.js";
import { Tabs } from "../../components/Tabs.js";
import { iconSvg } from "/js/icons.mjs";
import { sameOrigin } from "/shared/source-origin.mjs";
import { ProblemFeedback } from "./ProblemFeedback.js";
import { variationProblem, problemText } from "/shared/features/variations/problems.mjs";
import { scrollSample, lookaheadBand, lookaheadRange, demandOrder, demandRank, VELOCITY_IDLE_MS } from "./lookahead.js";
import { pickerJudgments } from "./picker-judgments.js";
import { useSizeBadge } from "./size-badge.js";
import { SizeBadge } from "./SizeBadge.js";

const TILE_SIZE = 96, GAP = 6;

// Presentation only: catalogue, selection, thumbnail addresses, thumbnail
// display registration and popup scope registration are injected. The child owns focus, search and virtual geometry.
// Only a caller displaying original image bytes injects the session byte owner.
// One picker serves every remote image catalogue. Callers supply its label,
// optional feed tabs (`roots`), wording (`noun`) and whether search is
// answered by the catalogue (`remoteSearch`, with paged `onMore`) or filtered here.
export function InputPicker(props) {
  const [open, setOpen] = createSignal(false), [query, setQuery] = createSignal("");
  const [activeSource, setActiveSource] = createSignal(props.sources[0].source);
  const [resourceRoot, setResourceRoot] = createSignal(props.roots?.[0]?.value ?? null);
  const [judgments, setJudgments] = createSignal({});
  const source = createMemo(() => props.sources.find(origin => origin.source === activeSource()) ?? props.sources[0]);
  const search = () => props.remoteSearch ? query().trim() : "";
  createEffect(() => { if (open()) props.onSource(source(), resourceRoot(), search()); });
  // One live projection per browsing context, shared by membership, markers and
  // status. Per-tile getters must not enumerate the whole remote catalogue.
  // The memo still tracks editor and live judgment dependencies while open.
  const catalogue = createMemo(() => open() ? props.sourceInputs(source(), resourceRoot(), search(), judgments()) : null);
  const [suspended, setSuspended] = createSignal(false);
  const id = `vz-image-input-${createUniqueId().replace(/[^\w-]/g, "")}`;
  let root, trigger, surface = null, requestPlacement = () => {};
  const close = () => { setOpen(false); trigger?.focus(); };
  useClickOutside(() => root, () => { if (!suspended()) setOpen(false); });
  const registerSurface = capability => {
    surface = capability;
    if (suspended()) capability.suspend();
    else requestPlacement();
    return () => { if (surface === capability) surface = null; };
  };
  onCleanup(props.registerEditor({
    suspend() { setSuspended(true); surface?.suspend(); },
    resume() { surface?.resume(); setSuspended(false); },
  }));
  createEffect(() => {
    if (!open() || suspended()) return;
    let frame = null, alive = true, previous = null;
    const update = () => {
      frame = null;
      if (!alive || !trigger.isConnected || !surface) return;
      const size = surface.measure();
      if (!size) return;
      const placed = popoverPlacement(trigger.getBoundingClientRect(), { width: innerWidth, height: innerHeight }, size);
      if (!placed) { if (previous) surface.place(null); previous = null; return; }
      if (previous && Object.keys(placed).every(key => placed[key] === previous[key])) return;
      previous = placed; surface.place(placed);
    };
    const schedule = () => { if (alive && frame === null) frame = requestAnimationFrame(update); };
    requestPlacement = schedule;
    // Only the trigger is observed. Popover/list resizing cannot feed placement
    // back into itself, and a scroll inside the popup is not ancestor travel.
    const observer = new ResizeObserver(schedule); observer.observe(trigger);
    const onScroll = event => {
      if (event.target === window || event.target === document || event.target?.contains?.(trigger)) schedule();
    };
    window.addEventListener("resize", schedule, { passive: true });
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    schedule();
    onCleanup(() => {
      alive = false; if (frame !== null) cancelAnimationFrame(frame);
      observer.disconnect(); window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", onScroll, true);
      if (requestPlacement === schedule) requestPlacement = () => {};
    });
  });
  createEffect(() => { if (open()) onCleanup(props.registerPopup(close)); });
  return <div class="vz-input-picker" ref={root}>
    <ImageAction class="select-trigger control-size-md vz-input-trigger" ref={trigger}
      aria-expanded={open()} aria-haspopup="listbox" aria-controls={id} {...focusMemory(props.rememberFocus)} onClick={() => setOpen(!open())}><SingleLineText value={props.label} /><Chevron /></ImageAction>
    <Show when={open()}>
      <InputOptions id={id} query={query} onQuery={setQuery} files={catalogue().files} totalSelected={props.totalSelected} parameterLabel={props.parameterLabel}
        context={JSON.stringify([source(), resourceRoot(), search()])} resourceRoot={resourceRoot()} onRoot={setResourceRoot}
        roots={props.roots} noun={props.noun(resourceRoot())} remoteSearch={!!props.remoteSearch}
        judgments={judgments()} onJudgment={name => setJudgments(value => ({ ...value, [name]: !value[name] }))}
        itemLabel={name => props.itemLabel?.(source(), name) ?? name}
        onMore={() => props.onMore?.(source(), resourceRoot(), search())}
        catalogue={catalogue()} onRetrySource={() => props.onRetrySource(source(), resourceRoot(), search())}
        sources={props.sources} source={source()} onSource={setActiveSource} registerTabKeys={props.registerTabKeys}
         state={name => props.inputState(source(), name, resourceRoot())}
         selection={props.inputSelection?.(source(), resourceRoot())}
        current={props.current != null && sameOrigin(source(), props.sources[0]) && resourceRoot() === props.currentRoot ? props.current : null}
        thumbnail={name => props.thumbnail(source(), name, resourceRoot())} registerThumbnail={props.registerThumbnail}
        byteCounts={props.byteCounts}
        full={name => (props.fullImage ?? props.thumbnail)(source(), name, resourceRoot())} peekTarget={props.peekTarget}
         onToggle={name => props.onToggle(source(), name, resourceRoot())} rememberFocus={props.rememberFocus} registerSurface={registerSurface} />
    </Show>
  </div>;
}

function InputOptions(props) {
  let panel, search, scrollElement, summary, toolbar, tabs;
  const sourceLabel = () => props.source.label ?? props.source.source;
  const activity = () => props.catalogue.appending ? `Loading more ${props.noun}…`
    : props.remoteSearch && props.query().trim() ? `Searching ${sourceLabel()} for "${props.query().trim()}"…`
    : `Loading ${props.noun} from ${sourceLabel()}…`;
  const selected = name => props.selection ? props.selection.has(name) : props.state(name).selected;
  const [placement, setPlacement] = createSignal(null);
  const [placed, setPlaced] = createSignal(false);
  // Both first focus and the modal's retained caret restoration belong to this
  // surface. No focus callback may run until its visible placement is committed.
  let restoreFocus = () => scrollElement.focus({ preventScroll: true });
  const rememberFocus = restore => props.rememberFocus?.(() => {
    if (placed()) restore();
    else restoreFocus = restore;
  });
  createEffect(() => {
    if (!placed()) return;
    let alive = true;
    queueMicrotask(() => {
      if (!alive || !panel.isConnected || !panel.matches(":popover-open")) return;
      const restore = restoreFocus; restoreFocus = null; restore?.();
    });
    onCleanup(() => { alive = false; });
  });
  const [scroll, setScroll] = createSignal(null), [active, setActive] = createSignal(0);
  const [gridWidth, setGridWidth] = createSignal(3 * (TILE_SIZE + GAP) - GAP);
  // Allocation owns the grid, independently of the popup's intrinsic width floor.
  // CSS divides this width into equal tracks; the virtualizer uses that same size.
  const columns = createMemo(() => Math.max(1, Math.floor((gridWidth() + GAP) / (TILE_SIZE + GAP))));
  const rowHeight = createMemo(() => (gridWidth() - (columns() - 1) * GAP) / columns() + GAP);
  const [placeholderRows, setPlaceholderRows] = createSignal(1);
  const [pendingFocus, setPendingFocus] = createSignal(null);
  const files = createMemo(() => props.files);
  const filtered = createMemo(() => props.remoteSearch ? files() : files().filter(name => name.toLowerCase().includes(props.query().toLowerCase())));
  const membership = createMemo(() => new Set(filtered()));
  const selectedCount = createMemo(() => props.selection ? [...props.selection].filter(name => membership().has(name)).length : filtered().filter(selected).length);
  const countText = () => props.totalSelected !== undefined ? variationProblem("picker-selection", { phase: "acquisition", parameter: { label: props.parameterLabel ?? "this input" }, numbers: { visible: selectedCount(), total: props.totalSelected } }).message : `${selectedCount()} selected in this listing`;
  const rows = createMemo(() => Array.from({ length: Math.ceil(filtered().length / columns()) }, (_, row) =>
    filtered().slice(row * columns(), (row + 1) * columns())));
  const [motion, setMotion] = createSignal(null);
  let sample = null, idle = null;
  const band = createMemo(() => lookaheadBand(motion(), motion()?.at ?? 0, rowHeight(), columns()));
  onCleanup(() => clearTimeout(idle));
  const virtualizer = createVirtualizer({ get count() { return rows().length; }, getScrollElement: scroll,
    onChange(instance) {
      const offset = instance.scrollOffset ?? 0;
      if (sample?.offset === offset) return;
      sample = scrollSample(sample, offset, performance.now());
      setMotion(sample); clearTimeout(idle);
      idle = setTimeout(() => { sample = null; setMotion(null); }, VELOCITY_IDLE_MS);
    },
    get getItemKey() { const groups = rows(), context = props.context; return index => JSON.stringify([context, groups[index][0]]); }, estimateSize: () => rowHeight(),
    // Keep preload and display on the SAME keyed native element: moving into
    // the mounted-ahead band must not abort/re-fetch a background image.
    get rangeExtractor() {
      const current = band(), width = columns();
      // Virtual geometry remains sorted/unique, separate from demand order.
      return range => lookaheadRange(range, current, width);
     } });
  createEffect(() => { rowHeight(); virtualizer.measure(); });
  const thumbnailRows = createMemo(() => {
    const mounted = virtualizer.getVirtualItems(), range = virtualizer.range;
    if (!range) return mounted;
    return [...mounted].sort((a, b) => demandOrder(a.index, b.index, range, band().direction));
  });
  // A remote catalogue's context already names its search; appended pages keep
  // the reader's place instead of returning to the top.
  createEffect(() => { props.context; if (!props.remoteSearch) filtered(); setPendingFocus(null); setActive(0); virtualizer.scrollToOffset(0); });
  // Paged catalogues ask for more once the mounted window nears the end.
  createEffect(() => {
    const mounted = virtualizer.getVirtualItems(), last = mounted.at(-1)?.index ?? -1;
    if (!placed() || !props.catalogue.more || props.catalogue.pending || props.catalogue.error) return;
    if (last >= rows().length - 2) props.onMore();
  });
  createEffect(() => {
    const index = pendingFocus(), context = props.context;
    if (!placed() || index == null || !virtualizer.getVirtualItems().some(row => row.index === Math.floor(index / columns()))) return;
    queueMicrotask(() => {
      if (!placed() || props.context !== context || pendingFocus() !== index || !panel?.isConnected) return;
      const option = panel.querySelector(`#${props.id}-option-${index}`);
      if (option) { option.focus({ preventScroll: true }); setPendingFocus(null); }
    });
  });
  // Template refs exist before their ownerDocument has a window. Admit the
  // visible scroll surface only after insertion/open, so the virtualizer can
  // attach its native resize/scroll observers to the real document.
  onMount(() => {
    panel.showPopover();
    const measure = () => {
      setGridWidth(Math.max(1, scrollElement.clientWidth));
      setPlaceholderRows(Math.max(1, Math.ceil(scrollElement.clientHeight / rowHeight())));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel); observer.observe(scrollElement); onCleanup(() => observer.disconnect());
    onCleanup(props.registerSurface({
      measure() {
        if (!panel.isConnected || !panel.matches(":popover-open")) return null;
        const style = getComputedStyle(panel), list = getComputedStyle(scrollElement);
        const horizontalChrome = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, key) => sum + (parseFloat(style[key]) || 0), 0);
        const preferredGridWidth = Number(style.getPropertyValue("--vz-input-preferred-columns")) * (TILE_SIZE + GAP) - GAP;
        // Preferred width and height consume only the grid and allocated chrome.
        // Text is rendered inside those allocations, never measured for placement.
        const chromeWidth = parseFloat(style.getPropertyValue("--vz-input-chrome-width"));
        const width = Math.max(preferredGridWidth + scrollElement.offsetWidth - scrollElement.clientWidth, chromeWidth) + horizontalChrome;
        const listHeight = parseFloat(list.maxHeight);
        if (!Number.isFinite(width) || !Number.isFinite(listHeight)) return null;
        const bands = [tabs, toolbar, summary].filter(Boolean);
        const chrome = bands.reduce((height, band) => height + band.getBoundingClientRect().height, 0)
          + bands.length * (parseFloat(style.rowGap) || 0)
          + ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce((sum, key) => sum + (parseFloat(style[key]) || 0), 0);
        return { width, height: chrome + listHeight, minHeight: chrome + TILE_SIZE };
      },
      place(value) { setPlacement(value); setPlaced(!!value); setScroll(value ? scrollElement : null); },
      // Retain intrinsic geometry/rows across the blocking decision. Readiness
      // gates interaction until the next placement frame, not widget identity.
      suspend() { setPlaced(false); if (panel.matches(":popover-open")) panel.hidePopover(); setScroll(null); },
      resume() { if (!panel.matches(":popover-open")) panel.showPopover(); },
    }));
  });
  const move = event => {
    if (event.target.closest?.('[role=tablist]')) return;
    if (event.target.closest?.(".vz-thumbnail-retry, .vz-input-filters")) return;
    if (!["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Enter") { const name = filtered()[active()]; if (name) props.onToggle(name); }
    else {
      if (!filtered().length) return;
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: columns(), ArrowUp: -columns() }[event.key];
      const next = Math.max(0, Math.min(filtered().length - 1, active() + delta));
      // A scroll event may mount the destination on a later frame. Keep a
      // stable key target until that row exists, rather than focusing a retired tile.
      scrollElement.focus({ preventScroll: true });
      setActive(next); setPendingFocus(next);
      virtualizer.scrollToIndex(Math.floor(next / columns()), { align: "auto" });
    }
  };
  return <div ref={panel} id={props.id} popover="manual" class="vz-input-popover"
    classList={{ "is-placed": placed() }} inert={!placed()}
    data-side={placement()?.side}
    style={{ "--vz-input-tile-size": `${TILE_SIZE}px`, "--vz-input-gap": `${GAP}px`,
      left: `${placement()?.left ?? 0}px`, top: `${placement()?.top ?? 0}px`,
      width: placement() ? `${placement().width}px` : undefined,
      height: placement() ? `${placement().height}px` : undefined,
      "max-height": placement() ? `${placement().maxHeight}px` : undefined,
      "min-height": placement() ? `${placement().minHeight}px` : undefined }} onKeyDown={move}>
    <Show when={props.sources.length > 1}>
      <div ref={tabs} class="vz-input-tabs">
        <Tabs label="Image source" options={props.sources.map(origin => ({ value: origin.source, label: origin.label ?? origin.source,
          id: `${props.id}-tab-${encodeURIComponent(origin.source)}` }))}
          value={props.source.source} panelId={`${props.id}-source-panel`} onChange={props.onSource}
          registerKeys={props.registerTabKeys} rememberFocus={rememberFocus} />
      </div>
    </Show>
    <div ref={toolbar} class="vz-input-toolbar">
      <Show when={props.roots}><div class="vz-input-filters" role="group" aria-label="Judgment filters">
        <For each={pickerJudgments}>{filter => <IconButton chrome size="md" variant={`plain vz-input-filter is-${filter.name}`}
          active={!!props.judgments[filter.name]} disabled={props.resourceRoot !== "output"}
          aria-label={filter.label} title={props.resourceRoot === "output" ? filter.label : "Input files have no votes"}
          onFocus={focusMemory(rememberFocus).onFocus} onAction={() => props.onJudgment(filter.name)}
          icon={'<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5" /></svg>'} />}</For>
      </div></Show>
      <TextField ref={search} type="search" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={`${props.id}-list`}
      aria-activedescendant={placement() && filtered().length ? `${props.id}-option-${active()}` : undefined}
      class="vz-input-search" placeholder={`Search ${props.noun}...`} aria-label={`Search ${props.noun}`}
      {...focusMemory(rememberFocus)} value={props.query()} onInput={e => props.onQuery(e.currentTarget.value)}
      trailing={<Show when={props.query()}><IconButton chrome size="md" variant="plain vz-search-clear" title="Clear search"
        icon={iconSvg("x")} onAction={() => { props.onQuery(""); search.focus(); }} /></Show>} />
    </div>
    <div class="vz-input-source-panel" id={`${props.id}-source-panel`} role="tabpanel"
      aria-labelledby={[props.sources.length > 1 ? `${props.id}-tab-${encodeURIComponent(props.source.source)}` : "", props.roots ? `${props.id}-feed-${props.resourceRoot}` : ""].filter(Boolean).join(" ") || undefined}
      aria-label={props.sources.length > 1 || props.roots ? undefined : `${sourceLabel()} ${props.noun}`}>
    <div class="vz-input-activity-bar" classList={{ "is-active": !!props.catalogue.pending }} aria-hidden="true" />
    <div class="vz-input-list" style={{ "--vz-input-columns": columns() }} classList={{ "is-stale": !!props.catalogue.stale }} id={`${props.id}-list`} ref={scrollElement} role="listbox" tabindex="0" {...focusMemory(rememberFocus)}
      aria-label={`${sourceLabel()} ${props.noun}`} aria-multiselectable="true" aria-busy={props.catalogue.pending ? "true" : undefined}>
      <div class="vz-input-window" style={{ height: `${Math.max(0, virtualizer.getTotalSize() - GAP)}px` }}>
        <For each={placement() ? thumbnailRows() : []}>{virtual =>
          <div class="vz-input-row" role="presentation" style={{ transform: `translateY(${virtual.start}px)` }}>
            <For each={rows()[virtual.index]}>{(name, offset) => {
              const index = () => virtual.index * columns() + offset();
              const memory = focusMemory(rememberFocus);
              const markers = () => props.catalogue.markers?.get(name) ?? [];
              const byteAddress = () => props.thumbnail(name);
              const badge = useSizeBadge({ address: byteAddress, byteCounts: props.byteCounts });
              const peek = props.peekTarget?.(() => ({ src: byteAddress(), full: props.full(name), name: props.itemLabel(name) })) ?? {};
               // Queued demand follows visibility without replacing its keyed
               // native lifetime or aborting an already-started preload.
                const priority = () => {
                  const range = virtualizer.range;
                  return range && virtual.index >= range.startIndex && virtual.index <= range.endIndex ? "foreground" : "background";
                };
               return <Thumbnail class="vz-input-tile" name={name} src={byteAddress()} register={props.registerThumbnail}
                 order={() => demandRank(virtual.index, virtualizer.range, band().direction)}
                 pending={props.selection ? false : props.state(name).pending} error={props.selection ? "" : props.state(name).error} onRetry={() => props.onToggle(name)}
                 priority={priority} rememberFocus={rememberFocus} onNatural={props.byteCounts ? badge.setNatural : undefined}
                 onInvalidate={props.byteCounts?.invalidate} surface={picture => <button type="button" role="option" tabindex={active() === index() ? "0" : "-1"} id={`${props.id}-option-${index()}`}
                aria-label={[props.itemLabel(name), ...markers().map(marker => marker.label), props.byteCounts ? badge.size()?.text : null].filter(Boolean).join(", ")} title={props.itemLabel(name)} aria-selected={selected(name)} data-input-name={name}
                class={"vz-input-option" + (active() === index() ? " vz-input-active" : "")}
                {...memory} {...peek} onFocus={event => { setActive(index()); memory.onFocus(event); if (props.byteCounts) badge.probe(); }}
                 onClick={() => { setActive(index()); props.onToggle(name); }}>
                 {picture}
                 <span class="vz-input-overlay">
                   <ThumbnailJudgments markers={markers()} />
                   <Show when={props.byteCounts}><SizeBadge badge={badge} /></Show>
                   <Show when={name === props.current}><span class="vz-image-same" aria-hidden="true" /></Show>
                   <Show when={selected(name)}><span class="vz-input-selected" aria-hidden="true" innerHTML={iconSvg("check")} /></Show>
                 </span>
              </button>} />;
            }}</For>
          </div>
        }</For>
      </div>
      <Show when={props.catalogue.pending && !props.catalogue.error && (!files().length || props.catalogue.appending)}>
        <div class="vz-input-placeholders" classList={{ "is-appending": !!files().length }} aria-hidden="true">
          <For each={Array.from({ length: columns() * (props.catalogue.appending ? 1 : placeholderRows()) }, (_, index) => index)}>{() =>
            <div class="vz-input-placeholder" aria-hidden="true" />
          }</For>
        </div>
      </Show>
      <div class="vz-input-notices"><ProblemFeedback problems={props.catalogue.notices ?? []} /></div>
      <Show when={!filtered().length && !props.catalogue.pending && !props.catalogue.error}><SingleLineText class="vz-image-empty" value={
        props.resourceRoot === "output" && pickerJudgments.some(filter => props.judgments[filter.name]) ? "No images match the selected filters"
        : props.catalogue.searchOnly ? `Search to find ${props.noun} on ${sourceLabel()}.`
        : (props.remoteSearch ? props.query().trim() : files().length) ? `No ${props.noun} match "${props.query().trim()}".` : `No ${props.noun} available.`} /></Show>
    </div>
    </div>
    <div ref={summary} class="vz-input-summary">
      <SingleLineText class="vz-input-count" role="status" value={countText()} />
      <Show when={props.roots}><div class="vz-input-feeds"><Tabs label="Image feed" options={props.roots.map(root => ({ ...root, id: `${props.id}-feed-${root.value}` }))}
        value={props.resourceRoot} panelId={`${props.id}-source-panel`} onChange={props.onRoot}
         registerKeys={capability => props.registerTabKeys(capability, "feed")} rememberFocus={rememberFocus} /></div></Show>
      <div class="vz-input-status control-size-md">
        <Show when={props.catalogue.pending}><SingleLineText class="vz-input-activity" role="status" value={activity()} /></Show>
        <div class="vz-input-failure" hidden={!props.catalogue.error}>
          <SingleLineText role="status" value={props.catalogue.error ?? ""} />
          <button type="button" class="vz-thumbnail-retry" onClick={props.onRetrySource}>Retry</button>
        </div>
      </div>
    </div>
  </div>;
}
