import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { useImageDisplay, imageRequestUrl } from "../../lib/img-measure.js";
import { focusMemory } from "./draft.js";
import { SingleLineText } from "../../components/SingleLineText.js";
import { variationProblem, problemText } from "/shared/features/variations/problems.mjs";
import { ProblemFeedback } from "./ProblemFeedback.js";
import { startsNewThumbnailAttempt } from "./size-badge.js";
import { sameThumbnailResource } from "./thumbnail-resource.js";

// One thumbnail presentation/native lifetime for both contact sheets. The
// optional surface slot lets a consumer wrap the picture in its own action;
// Retry remains a sibling action, never a button nested in a selection button.
export function Thumbnail(props) {
  const [attempt, setAttempt] = createSignal(0);
  const [phase, setPhase] = createSignal("pending");
  const resource = createMemo(() => props.src ? { src: props.src, local: !!props.local, attempt: attempt() } : null,
    undefined, { equals: sameThumbnailResource });
  createEffect(function resetAttempt(previous) {
    const next = resource();
    setPhase("pending");
    untrack(() => {
      props.onNatural?.(null);
      if (startsNewThumbnailAttempt(previous, next)) props.onInvalidate?.(next.src);
    });
    return next ?? previous;
  });
  return <div class={`vz-thumbnail ${props.class ?? ""}`}>
    <Show when={resource()} keyed fallback={<Show when={!props.pending && !props.decorative}><ProblemFeedback problems={[variationProblem("preview-unavailable", { severity: "warning", phase: "preview", resource: props.name ?? "image" })]} /></Show>}>
      {resource => <ThumbnailAttempt src={resource.local ? resource.src : imageRequestUrl(resource.src, "foreground", resource.attempt || null)}
        local={resource.local} priority={props.priority} order={props.order} lazy={props.lazy} register={props.register}
        surface={props.surface} phase={phase} onPhase={setPhase} onNatural={props.onNatural} />}
    </Show>
    {/* Keep the clicked action connected through document outside-click
        routing; only the native attempt is replaced on Retry. */}
    <Show when={props.pending}><span class="vz-thumbnail-pending vz-thumbnail-acquiring" role="status" aria-label={`Loading ${props.name}`}><span class="vz-submit-spinner" aria-hidden="true" /></span></Show>
    <Show when={props.decorative && (!resource() || phase() === "failed")}><span class="vz-thumbnail-placeholder" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8" cy="8" r="1.5" /><path d="m3 17 5-5 4 4 4-7 5 8" />
      </svg></span></Show>
    <Show when={!props.decorative}><div class="vz-thumbnail-failure" hidden={!props.error && (phase() !== "failed" || props.pending)}>
      <div class="vz-thumbnail-failed"><SingleLineText role="status" value={props.error || problemText(variationProblem("preview-failed", { severity: "warning", phase: "preview", resource: props.name ?? "image", source: props.source ?? "its image address" }))} hint={props.error} /></div>
      <button type="button" class="vz-thumbnail-retry" aria-label={`Retry ${props.error ? "image" : "preview"} for ${props.name}`}
        title={`Retry ${props.error ? "image" : "preview"} for ${props.name}`} {...focusMemory(props.rememberFocus)}
        onClick={() => props.error ? props.onRetry() : setAttempt(n => n + 1)}>Retry</button>
    </div></Show>
  </div>;
}

export function ThumbnailJudgments(props) {
  return <Show when={props.markers.length}>
    <span class="vz-input-judgments" aria-hidden="true">
      <For each={props.markers}>{marker => <span class={`vz-input-judgment is-${marker.name}`} data-judgment={marker.name} />}</For>
    </span>
  </Show>;
}

function ThumbnailAttempt(props) {
  let image;
  const display = useImageDisplay(props.register, () => ({ id: props.local ? null : props.src, src: props.src, priority: props.priority, order: props.order }),
    () => image, { lazy: !!props.lazy });
  const settle = state => {
    if (display.read().src == null) return;
    display.loaded(); props.onPhase(state);
    props.onNatural?.(state === "loaded" ? { width: image.naturalWidth, height: image.naturalHeight } : null);
  };
  const picture = <>
    <img ref={image} src={display.read().src ?? undefined} alt="" decoding="async"
      classList={{ "vz-thumbnail-loaded": props.phase() === "loaded" }}
      fetchpriority={display.read().priority === "background" ? "low" : "auto"}
      draggable={false} onLoad={() => settle("loaded")} onError={() => settle("failed")} />
    <Show when={props.phase() === "pending"}><span class="vz-thumbnail-pending" aria-hidden="true" /></Show>
  </>;
  return props.surface ? props.surface(picture) : <div class="vz-thumbnail-surface">{picture}</div>;
}
