import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { useAppStore } from "../store/app-store.js";
import { judgmentMarkers } from "../store/card-state.js";
import { entryKind } from "../store/media-geometry.js";
import { ArchiveLabel } from "./ArchiveLabel.js";
import { Thumbnail, ThumbnailJudgments } from "../features/variations/Thumbnail.js";

const GAP = 4;

export function FeedGrid() {
  const { state, actions, handles } = useAppStore();
  let scrollEl;
  const [viewport, setViewport] = createSignal({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = createSignal(0);
  const ready = () => viewport().width > 0 && viewport().height > 0;
  // Preserve the requested pixel size whenever it fits; below a single
  // tile's width, the one column fits the available space instead of clipping.
  const size = createMemo(() => Math.min(state.gridTileSize(), viewport().width));
  const columns = createMemo(() => Math.max(1, Math.floor((viewport().width + GAP) / (size() + GAP))));
  const count = () => state.entriesWithKnownSize().length;
  const rowCount = () => ready() ? Math.ceil(count() / columns()) : 0;
  const stride = createMemo(() => size() + GAP);
  const estimate = createMemo(() => { const value = stride(); return () => value; });
  const virtualizer = createVirtualizer({
    get count() { return rowCount(); },
    getScrollElement: () => scrollEl,
    get estimateSize() { return estimate(); },
    overscan: 1,
  });
  createEffect(() => { stride(); virtualizer.measure(); });

  // Use the rendered virtual items' reactive geometry. The core's plain
  // `range` field does not notify consumers (the tape or thumbnail priority).
  const range = createMemo(() => {
    const top = scrollTop(), bottom = top + viewport().height;
    let startIndex = null, endIndex = null;
    for (const row of virtualizer.getVirtualItems()) {
      if (row.end <= top || row.start >= bottom) continue;
      startIndex ??= row.index;
      endIndex = row.index;
    }
    return startIndex === null ? null : { startIndex, endIndex };
  });
  const visibleRange = () => {
    const visible = range();
    return visible && count() ? [visible.startIndex * columns(), Math.min(count() - 1, (visible.endIndex + 1) * columns() - 1)] : null;
  };
  onMount(() => {
    const measure = () => setViewport({ width: scrollEl.clientWidth, height: scrollEl.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scrollEl);
    onCleanup(() => observer.disconnect());
    onCleanup(actions.feed.registerGrid({ ready, visibleRange, scrollTop, reveal(position) {
      virtualizer.scrollToIndex(Math.floor(position / columns()), { align: "center" });
    } }));
  });

  const rows = createMemo(() => new Map(virtualizer.getVirtualItems().map(row => [row.index, row])));
  const rowIndices = createMemo(() => [...rows().keys()]);
  const rowIds = (rowIndex) => {
    const first = rowIndex * columns(), end = Math.min(first + columns(), count());
    const ids = [];
    for (let i = first; i < end; i++) ids.push(state.feedEntryAt(i).id);
    return ids;
  };

  return (
    <section id="candidatesCol" aria-label="Bird's-eye grid" ref={scrollEl} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}
      onWheel={e => { if (e.isTrusted && !e.ctrlKey) actions.feed.gridWheel(e.deltaY); }}>
      <Show when={state.noSources()}>
        <div class="feed-empty">
          <p>No sources yet - <button type="button" onClick={e => {
            e.stopPropagation(); handles.invoke("source.menu.open");
          }}>add a ComfyUI host or folder</button></p>
        </div>
      </Show>
      <div class="feed-grid" style={{
        "--feed-tile-size": `${size()}px`, "--feed-tile-gap": `${GAP}px`,
        "--feed-tile-columns": columns(), height: `${Math.max(0, virtualizer.getTotalSize() - GAP)}px`,
      }}>
        <For each={rowIndices()}>{rowIndex =>
          <div class="feed-grid-row" style={{ top: `${rows().get(rowIndex)?.start ?? 0}px` }}>
            <For each={rowIds(rowIndex)}>{id => {
              const entry = () => state.feedEntryAt(state.feedPositionOf(id));
              const name = () => entry()?.filename ?? "";
              const archive = () => entryKind(entry()) === "archive";
              const markers = createMemo(() => judgmentMarkers(entry()?.judgment));
              const current = () => state.currentEntry()?.entry.id === id;
              const priority = () => {
                const visible = range();
                return visible && rowIndex >= visible.startIndex && rowIndex <= visible.endIndex ? "foreground" : "background";
              };
              return <button type="button" class="vz-input-option feed-grid-tile" classList={{ on: current(), "feed-grid-archive": archive() }}
                data-entry-id={id} aria-current={current() ? "true" : undefined}
                aria-label={[name(), ...markers().map(marker => marker.label)].join(", ")} title={name()}
                onClick={() => handles.invoke("feed.selectTile", { id })}>
                <Show when={archive()} fallback={
                  <Thumbnail name={name()} src={state.gridThumbnail(id)} register={actions.images.surface} priority={priority} decorative />
                }>
                  <ArchiveLabel name={name()} />
                </Show>
                <ThumbnailJudgments markers={markers()} />
              </button>;
            }}</For>
          </div>
        }</For>
      </div>
    </section>
  );
}
