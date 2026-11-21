import { onMount, onCleanup, For, Show } from "solid-js";
import { HistoryEntry } from "./HistoryEntry.js";
import { historyPresentation } from "./problem-presentation.js";
import { problemText } from "/shared/features/variations/problems.mjs";

export function HistoryList(props) {
  return <>
    <For each={props.state().items}>{(entry, index) => <>
      <Show when={props.compact && (index() === 0 || props.presentations()[index() - 1].option.dayKey !== props.presentations()[index()].option.dayKey)}>
        <div class="vh-day" role="presentation">{props.presentations()[index()].option.day}</div>
      </Show>
      <HistoryEntry entry={entry} compact={props.compact} targets={props.targets}
      presentation={props.compact ? props.presentations()[index()] : historyPresentation(entry)}
      optionId={`${props.listId}-option-${index()}`} active={props.active === index()} selected={props.selectedId === entry.id} recalling={props.recalling === entry.id}
      thumbnail={props.thumbnail} registerThumbnail={props.registerThumbnail} registerPopup={props.registerPopup} registerEditor={props.registerEditor}
      onRecall={() => props.onRecall(entry.id)} onInspect={() => props.history.detail(entry.id)}
      onDelete={props.deletable ? () => props.history.remove(entry.id) : null} deleting={props.state().deleting.has(entry.id)} /></>}</For>
    <Show when={!props.compact}><div role="status"><HistoryStatus history={props.history} state={props.state} /></div></Show>
    <Show when={props.state().loaded && !props.state().items.length && !props.state().pending}><p class="vh-status">No saved runs yet. Each Run is saved when you run it.</p></Show>
    <Show when={!props.compact && props.state().more && !props.state().pending}><HistoryMore history={props.history} /></Show>
  </>;
}
export function HistoryStatus(props) {
  return <>
    <Show when={props.state().pending}><p class="vh-status">Reading saved runs...</p></Show>
    <Show when={props.state().error}><div class="vh-error"><span>{props.state().error}</span><Show when={props.state().listError}>
      <button type="button" class="btn" onClick={() => props.history.refresh()}>Retry</button></Show></div></Show>
    <For each={(props.state().problems ?? []).filter(problem => problem.code !== "history-cleanup")}>{problem => <p class="vh-error">{problemText(problem)}</p>}</For>
    <Show when={props.state().pendingCleanup}><button type="button" class="btn" onClick={() => props.history.retryCleanup()}>Retry resource cleanup</button></Show>
  </>;
}
export function HistoryMore(props) {
  return <button type="button" class="btn vh-more" onClick={() => props.history.more()}>Load older runs</button>;
}
export function HistoryPanel(props) {
  onMount(() => onCleanup(props.ports.history.interest()));
  return <section class="vh-panel"><h2>Variations history</h2>
    <HistoryList history={props.ports.history} state={props.ports.state} targets deletable
      thumbnail={props.ports.thumbnail} registerThumbnail={props.ports.registerThumbnail} onRecall={props.ports.recall} />
  </section>;
}
