import { createSignal, createEffect, createMemo, createUniqueId, onCleanup, For, Show } from "solid-js";
import { useClickOutside } from "../../lib/click-outside.js";
import { popoverPlacement } from "../../lib/popover-placement.js";
import { Chevron } from "../../components/Select.js";
import { SingleLineText } from "../../components/SingleLineText.js";
import { HistoryList, HistoryStatus, HistoryMore } from "./HistoryPanel.js";
import { historyPresentation } from "./problem-presentation.js";
import { makeHistoryPicker } from "./history-picker.js";
import { focusMemory } from "./draft.js";
import { problemText } from "/shared/features/variations/problems.mjs";

export function HistoryDropdown(props) {
  const [open, setOpen] = createSignal(false), [suspended, setSuspended] = createSignal(false), [placed, setPlaced] = createSignal(null);
  const [version, setVersion] = createSignal(0);
  const id = createUniqueId(), listId = `${id}-runs`, titleId = `${id}-title`;
  const presentations = createMemo(() => props.state().items.map(entry => historyPresentation(entry, { entries: props.state().items })));
  const caption = () => props.selected ? historyPresentation(props.selected, { entries: props.state().items }).option.caption : "Recall a run...";
  let root, trigger, panel, list;
  const close = (restore = true) => { setOpen(false); if (restore) trigger.focus(); };
  const reveal = index => document.getElementById(`${listId}-option-${index}`)?.scrollIntoView({ block: "nearest" });
  const picker = makeHistoryPicker({ entries: () => props.state().items, selected: () => props.selected, recall: id => props.onRecall(id), close, reveal,
    changed: () => setVersion(v => v + 1) });
  const selection = () => { version(); return picker.state(); };
  onCleanup(picker.dispose);
  const show = () => { picker.open(); setPlaced(null); setOpen(true); };
  const move = event => {
    if (event.target !== list) return;
    const action = picker.key(event.key);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
  };
  useClickOutside(() => root, () => { if (!suspended()) setOpen(false); });
  onCleanup(props.registerEditor({ suspend() { setSuspended(true); panel?.hidePopover(); }, resume() { setSuspended(false); } }));
  createEffect(() => { if (open()) onCleanup(props.history.interest()); });
  createEffect(() => { if (open() && !suspended()) onCleanup(props.registerPopup(close)); });
  createEffect(() => {
    if (!open() || suspended()) { panel?.hidePopover(); return; }
    let frame = null, alive = true;
    const update = () => {
      frame = null; if (!alive || !panel || !trigger.isConnected) return;
      const box = trigger.getBoundingClientRect(), geometry = popoverPlacement(box, { width: innerWidth, height: innerHeight },
        { width: Math.max(420, box.width), height: 720, minHeight: 80 });
      setPlaced(geometry); if (geometry && !panel.matches(":popover-open")) { panel.showPopover(); list.focus({ preventScroll: true }); reveal(selection().active); }
    };
    const schedule = () => { if (frame === null) frame = requestAnimationFrame(update); };
    const scroll = event => { if (event.target === window || event.target === document || event.target?.contains?.(trigger)) schedule(); };
    const observer = new ResizeObserver(schedule); observer.observe(trigger);
    window.addEventListener("resize", schedule); window.addEventListener("scroll", scroll, true); schedule();
    onCleanup(() => { alive = false; if (frame !== null) cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener("resize", schedule); window.removeEventListener("scroll", scroll, true); });
  });
  return <div class="vh-tools" ref={root}>
    <button ref={trigger} type="button" class="select-trigger control-size-md vh-trigger" aria-expanded={open()} aria-haspopup="listbox" aria-controls={listId} {...focusMemory(props.rememberFocus)}
      onPointerDown={event => event.preventDefault()}
      onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); show(); } }}
      onClick={() => open() ? close() : show()}><Show when={props.selected}><span class="vh-sr-only">Saved run: </span></Show><SingleLineText value={caption()} /><Chevron /></button>
    <Show when={open()}><div ref={panel} popover="manual" class="vh-menu" inert={suspended() || !placed()}
      onFocusOut={event => { if (!suspended()) picker.focusWithin(event.relatedTarget ? event.currentTarget.contains(event.relatedTarget) : null); }}
      style={{ left: `${placed()?.left ?? 0}px`, top: `${placed()?.top ?? 0}px`, width: `${placed()?.width ?? 320}px`, "max-height": `${placed()?.maxHeight ?? 320}px` }}>
      <div class="vh-menu-label"><div class="vh-menu-heading"><strong id={titleId}>Saved runs</strong><span>{props.state().items.length}{props.state().more ? "+" : ""} {props.state().items.length === 1 && !props.state().more ? "run" : "runs"}</span></div>
        <SingleLineText class="vh-scope" value={`Recall applies to ${props.bulk ? `these ${props.targetCount} images` : "this image"}`} /></div>
      <div class="vh-menu-status" role="status" aria-live="polite" aria-atomic="true">
        <Show when={props.notice}><p class="vh-status">{props.notice}</p></Show>
        <Show when={selection().error}><p class="vh-error">{selection().error}</p></Show>
        <HistoryStatus history={props.history} state={props.state} />
      </div>
      <div ref={list} id={listId} class="vh-menu-list" role="listbox" aria-labelledby={titleId} tabindex="0"
        aria-activedescendant={props.state().items.length ? `${listId}-option-${selection().active}` : undefined} onKeyDown={move}>
        <HistoryList compact history={props.history} state={props.state} thumbnail={props.thumbnail} registerThumbnail={props.registerThumbnail}
        listId={listId} active={selection().active} selectedId={props.selected?.id} recalling={selection().recalling} presentations={presentations}
        registerPopup={props.registerPopup} registerEditor={props.registerEditor}
        onRecall={picker.choose} /></div>
      <Show when={props.state().more && !props.state().pending}><HistoryMore history={props.history} /></Show>
    </div></Show>
    <Show when={props.recallStatus}><div class="vh-warning" role="status"><strong>{props.recallStatus}</strong>
      <For each={props.warnings}>{warning => <span>{warning.problem ? problemText(warning.problem) : `${warning.label}: ${warning.reason}`}</span>}</For>
    </div></Show>
  </div>;
}
