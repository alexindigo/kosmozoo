import { createMemo, For, Show } from "solid-js";
import { SingleLineText } from "../../components/SingleLineText.js";
import { runStatus } from "./run-status.js";

export function RunStatus(props) {
  const status = createMemo(() => runStatus(props));
  return <div class="vz-status-group">
    <Show when={props.destinationConflict?.canAutoResolve}>
      <button type="button" class="vz-thumbnail-retry vz-auto-resolve" onClick={props.onAutoResolve}><SingleLineText value="Auto resolve" /></button>
    </Show>
    <div class="vz-messages" role="status" aria-live="polite" aria-atomic="true" title={status().fullText}>
      <div class="vz-message-content">
        <For each={status().items}>{(item, index) => <>{index() ? "\n" : ""}<p class={item.class}>{item.text}</p></>}</For>
      </div>
      <Show when={status().retry}>
        <button type="button" class="vz-thumbnail-retry vz-catalogue-retry" onClick={props.onRetry}>Retry</button>
      </Show>
      <Show when={status().warnings.length}>
        <div class="vz-job-warnings">
          <For each={status().warnings}>{warning =>
            <p class="vz-burn-summary" classList={{ "is-red": warning.red }}>{warning.text}</p>
          }</For>
        </div>
      </Show>
    </div>
  </div>;
}
