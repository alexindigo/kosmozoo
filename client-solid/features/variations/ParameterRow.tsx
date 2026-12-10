import { createMemo, createUniqueId, Show, For, onMount, onCleanup } from "solid-js";
import { SingleLineText } from "../../components/SingleLineText.js";
import { IconButton } from "../../components/IconButton.js";
import { iconSvg } from "/js/icons.mjs";
import { parameterName, conflictReason, conflictValue, rowProblemScope } from "./field-filter.js";
import { ProblemFeedback } from "./ProblemFeedback.js";

// Presentation only: identity, current context, enable intent and editor slot.
// Catalogue IDs remain opaque; a readable name never becomes a token ID.
export { parameterName };

export function ParameterRow(props) {
  const id = `vz-param-${createUniqueId()}`;
  const scope = () => rowProblemScope(props.row(), props.cohort);
  const reason = createMemo(() => props.row().conflict && conflictReason(props.row().conflict, scope()));
  let heading;
  onMount(() => { const dispose = props.registerFocus?.(() => heading.focus()); if (dispose) onCleanup(dispose); });
  return <div class={`vz-parameter ${props.class ?? ""}${props.enabled() ? " on" : " vz-off"}`}
    classList={{ "vz-filter-hidden": !!props.filteredOut, "vz-conflict": !!props.row().conflict }} {...props.attributes}
    onClick={() => { if (!props.enabled()) props.onEnable(true); }}>
    <div class="vz-parameter-heading vz-imgrow-head">
      <button ref={heading} type="button" id={`${id}-name`} class="vz-parameter-name" aria-describedby={`${id}-identity`}
        title={`${props.row().label}. ${props.row().contract?.knowledge !== "known" ? "Input declaration unavailable. " : ""}Custom validation is backend-owned.`}
        onClick={() => { if (props.enabled()) props.onInsert(props.row().id); }}>
        <SingleLineText class="vz-label vz-imgrow-label" value={parameterName(props.row())} hint={props.row().label} />
      </button>
      <span id={`${id}-identity`} hidden>{props.row().label}</span>
      <SingleLineText class="vz-parameter-current vz-imgrow-cur" value={props.enabled() ? props.summary : props.current ?? props.row().current}
        hint={props.row().label} />
      <div class="vz-parameter-actions">
        <IconButton chrome size="sm" variant="plain vz-parameter-reset" title={`Reset ${props.row().label}`}
          disabled={!props.row().canReset} onAction={() => props.onReset(props.row().id)} icon={iconSvg("refresh")} />
        <IconButton chrome size="sm" variant="plain vz-parameter-remove" title={`Remove ${props.row().label}`}
          onAction={() => props.onEnable(false)} icon={iconSvg("x")} />
      </div>
    </div>
    <Show when={props.enabled() && props.row().conflict}>{conflict => <div class="vz-conflict-note" role="status">
      <SingleLineText class="vz-conflict-reason" value={reason()?.text} hint={reason()?.hint} />
      <Show when={props.onResolve && conflict().suggestions?.length}>
        <div class="vz-conflict-suggestions">
          <SingleLineText class="vz-conflict-label" value={`Closest on ${conflict().host}:`} />
          <For each={conflict().suggestions}>{suggestion => <button type="button" class="vz-conflict-pick"
            onClick={() => props.onResolve(props.row().id, suggestion.value)}><SingleLineText value={conflictValue(suggestion.value)} /></button>}</For>
        </div>
      </Show>
    </div>}</Show>
    <Show when={props.enabled()}>{props.children}</Show>
    {props.status}
    <ProblemFeedback problems={props.row().problems ?? []} scope={scope()} />
  </div>;
}
