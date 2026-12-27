import { For, Show, createSignal, createMemo, onCleanup, onMount } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { iconSvg } from "/js/icons.mjs";
import { SingleLineText } from "../../components/SingleLineText.js";
import { ValuePreview } from "../../components/ValuePreview.js";
import { IconButton } from "../../components/IconButton.js";
import { Thumbnail } from "./Thumbnail.js";
import { historyPresentation } from "./problem-presentation.js";
import { ProblemFeedback } from "./ProblemFeedback.js";
import { fitHistoryChanges, historyFilename } from "./history-presentation.js";
import { variationProblem, problemFrom, problemText } from "/shared/features/variations/problems.mjs";

export function HistoryEntry(props) {
  const [expanded, setExpanded] = createSignal(null), [pending, setPending] = createSignal(null), [message, setMessage] = createSignal("");
  const [effects, setEffects] = createSignal(null);
  let alive = true; onCleanup(() => { alive = false; });
   const invoke = async action => { setMessage(""); try {
     const result = await action();
     if (alive && result?.status === "stale") setMessage(problemText(variationProblem("session-changed", { phase: "recall", runId: props.entry.id })));
   } catch (error) { if (alive) setMessage(problemText(problemFrom(error, { phase: "history", runId: props.entry.id }))); } };
   const presentation = () => props.presentation ?? historyPresentation(props.entry);
  const inspect = async parameter => {
    if (expanded()?.id === parameter.id) { setExpanded(null); return; }
    setPending(parameter.id);
    await invoke(async () => {
      const record = await props.onInspect();
      if (!alive) return;
      const images = record.recipe.images[parameter.id].values.items.map(item => item.kind === "target"
        ? { ...item, runId: record.id, resourceId: "target-0", name: "Current image" } : item);
      setExpanded({ id: parameter.id, images });
    });
    if (alive) setPending(null);
  };
  return <Show when={props.compact} fallback={<article class="vh-entry" data-history-id={props.entry.id}>
    <div class="vh-content">
      <button type="button" class="vh-recall" onClick={() => invoke(props.onRecall)} title="Recall saved run">
        <span class="vh-head"><strong>{presentation().full.count}</strong><time dateTime={presentation().full.datetime}>{presentation().full.date}</time></span>
        <Show when={props.targets}><SingleLineText class="vh-target" value={props.entry.summary.targets.join(", ")} /></Show>
      </button>
      <Show when={props.entry.outcome !== "submitted"}><span class="vh-outcome">{props.entry.outcome}</span></Show>
      <div class="vh-evidence" role="status">
        <p>{presentation().counts}</p><p>{presentation().state}</p>
        <ProblemFeedback problems={presentation().problems} />
        <Show when={props.onInspect}><button type="button" class="vh-inspect" aria-expanded={!!effects()} onClick={() => effects() ? setEffects(null) : invoke(async () => {
          const record = await props.onInspect(); if (alive) setEffects(historyPresentation(record));
        })}><span>Inspect saved effects</span><span class="vh-chevron" innerHTML={iconSvg("chevron-down", 16)} /></button></Show>
        <Show when={effects()}><Show when={effects().randomSeed}><p>Run seed: {effects().randomSeed}</p></Show>
        <Show when={effects().inputScaling}><p>{effects().inputScaling}</p></Show>
        <For each={effects().details}>{effect => <div class="vh-effect" data-effect-id={effect.id}>
          <SingleLineText value={effect.caption} /><ProblemFeedback problems={effect.problems} />
          <For each={effect.inputScaling}>{fact => <p>{fact}</p>}</For>
        </div>}</For></Show>
      </div>
      <div class="vh-parameters"><For each={props.entry.summary.parameters.filter(p => p.kind !== "images")}>{parameter =>
        <span class="vh-parameter"><span class="vh-label" title={parameter.label}>{parameter.label.replace(/^.*\u00b7\s*/, "").split(".").at(-1)}:</span>
          <ValuePreview value={parameter.value} available registerPopup={props.registerPopup ?? (() => () => {})}
            registerEditor={props.registerEditor ?? (() => () => {})} /></span>
      }</For></div>
      <For each={props.entry.summary.parameters.filter(p => p.kind === "images")}>{parameter => <div class="vh-images">
        <SingleLineText class="vh-label" value={parameter.label} />
        <div class="vh-image-summary">
          <span class="vh-thumbs"><For each={(parameter.images ?? []).slice(0, props.compact ? 4 : 3)}>{image =>
            <Thumbnail src={props.thumbnail({ runId: props.entry.id, resourceId: image.kind === "target" ? "target-0" : image.resourceId })}
              name={image.name} lazy register={props.registerThumbnail} />
          }</For></span>
          <Show when={parameter.count > 1 && !props.compact} fallback={<SingleLineText class="vh-image-name" value={parameter.count === 1 ? parameter.images[0]?.name : `${parameter.count} images`} />}>
            <Show when={pending() !== parameter.id} fallback={<span role="status">Reading images...</span>}>
              <button class="vh-inspect" aria-expanded={expanded()?.id === parameter.id} onClick={() => inspect(parameter)}>
                <span>{parameter.count} images</span><span class="vh-chevron" innerHTML={iconSvg("chevron-down", 16)} /></button>
            </Show>
          </Show>
        </div>
        <Show when={expanded()?.id === parameter.id}><HistoryImages images={expanded().images} thumbnail={props.thumbnail} registerThumbnail={props.registerThumbnail} /></Show>
      </div>}</For>
      <Show when={message()}><p class="vh-error" role="status">{message()}</p></Show>
    </div>
    <Show when={props.onDelete}><Show when={!props.deleting} fallback={<span class="vh-delete-pending" role="status">Deleting...</span>}>
      <IconButton chrome size="sm" variant="plain vh-delete" icon={iconSvg("trash")} title="Delete saved run" onAction={() => invoke(props.onDelete)} />
    </Show></Show>
  </article>}><div id={props.optionId} role="option" aria-selected={!!props.selected} aria-label={presentation().option.name}
    class="vh-entry vh-compact vh-recall" classList={{ "vh-active": props.active, "vh-tone-warning": presentation().option.tone === "warning", "vh-tone-error": presentation().option.tone === "error" }}
    data-history-id={props.entry.id} onClick={props.onRecall}>
    <span class="vh-check" aria-hidden="true"><Show when={props.selected}><span innerHTML={iconSvg("check", 16)} /></Show></span>
    <Thumbnail src={props.thumbnail({ runId: props.entry.id, resourceId: "target-0" })} name={presentation().option.target}
      decorative lazy register={props.registerThumbnail} />
    <div class="vh-option-text">
      <div class="vh-option-head"><span class="vh-option-target"><span class="vh-option-filenames" title={presentation().option.target}><MiddleFilename value={presentation().option.target} />
        <Show when={presentation().option.extraTargets}><span class="vh-target-count">+{presentation().option.extraTargets}</span></Show></span>
        <SingleLineText class="vh-option-source" value={presentation().option.sourceLabel} /></span>
        <time dateTime={presentation().option.datetime} title={presentation().option.fullTime}>{presentation().option.time}</time></div>
      <div class="vh-option-detail"><HistoryChanges changes={presentation().option.changes} />
        <span class="vh-option-outcome"><Show when={!props.recalling} fallback={<span class="vz-submit-spinner" aria-label="Recalling saved run" />}>
          {presentation().option.outcome}<Show when={presentation().option.count}><span class="vh-option-count">{presentation().option.count}</span></Show>
        </Show></span></div>
    </div>
  </div></Show>;
}

// A shared single-line filename, with the distinctive tail/extension retained.
function MiddleFilename(props) {
  return <span class="vh-filename"><span>{historyFilename(props.value)[0]}</span><span>{historyFilename(props.value)[1]}</span></span>;
}

// This component measures only its own summary allocation and text. The pure
// projection chooses whole pairs; labels never shrink, values yield first.
function HistoryChanges(props) {
  let root, probe, more;
  const [count, setCount] = createSignal(0);
  const [widths, setWidths] = createSignal([], { equals: (a, b) => a.length === b.length && a.every((value, i) => value === b[i]) });
  onMount(() => {
    const measure = () => {
      const minimums = [...probe.children].map(pair => pair.children[0].getBoundingClientRect().width + 4 + Math.min(48, pair.children[1].getBoundingClientRect().width));
      setWidths(minimums);
      setCount(fitHistoryChanges(root.clientWidth, minimums, more.getBoundingClientRect().width));
    };
    const observer = new ResizeObserver(measure); observer.observe(root); observer.observe(probe); measure();
    onCleanup(() => observer.disconnect());
  });
  const pair = (p, index) => <span class="vh-change" style={{ "min-width": `${widths()[index()] ?? 0}px` }}><span class="vh-change-label">{p.label}</span><span class="vh-change-value">{p.value}</span></span>;
  return <div class="vh-changes" ref={root}>
    <For each={props.changes.slice(0, count())}>{pair}</For>
    <Show when={count() < props.changes.length}><span class="vh-changes-more">+{props.changes.length - count()} more</span></Show>
    <span class="vh-changes-probe" ref={probe} aria-hidden="true"><For each={props.changes}>{pair}</For></span>
    <span class="vh-more-probe" ref={more} aria-hidden="true">+{props.changes.length} more</span>
  </div>;
}

// Only the visible rows plus a small lookahead mount native consumers. The shared
// display owner retains transfer budgets; the contact sheet owns no fetch policy.
function HistoryImages(props) {
  let viewport;
  const [scroll, setScroll] = createSignal(null), [columns, setColumns] = createSignal(3);
  const rows = createMemo(() => Array.from({ length: Math.ceil(props.images.length / columns()) }, (_, i) => props.images.slice(i * columns(), (i + 1) * columns())));
  const virtual = createVirtualizer({ get count() { return rows().length; }, getScrollElement: scroll,
    estimateSize: () => 64, overscan: 1 });
  onMount(() => {
    const measure = () => setColumns(Math.max(1, Math.floor((viewport.clientWidth + 4) / 56)));
    measure(); setScroll(viewport);
    const observer = new ResizeObserver(measure); observer.observe(viewport); onCleanup(() => observer.disconnect());
  });
  return <div class="vh-contact" ref={viewport} tabindex="0" aria-label="Saved images in order">
    <div class="vh-contact-window" style={{ height: `${virtual.getTotalSize()}px` }}>
      <For each={virtual.getVirtualItems()}>{row => <div class="vh-contact-row" style={{ transform: `translateY(${row.start}px)`, "grid-template-columns": `repeat(${columns()}, minmax(0,1fr))` }}>
        <For each={rows()[row.index]}>{(item, offset) => <div class="vh-contact-tile" title={`${row.index * columns() + offset() + 1}: ${item.name}`} data-image-index={row.index * columns() + offset() + 1}>
          <Thumbnail src={props.thumbnail(item)} name={item.name} register={props.registerThumbnail} />
          <SingleLineText value={item.name} />
        </div>}</For>
      </div>}</For>
    </div>
  </div>;
}
