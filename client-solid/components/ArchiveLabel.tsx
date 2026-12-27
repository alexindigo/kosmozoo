import { Show } from "solid-js";
import { iconSvg } from "/js/icons.mjs";
import { singleLineText } from "../lib/single-line-text.js";

export function ArchiveLabel(props) {
  return <span class="archive-label">
    <span class="archive-label-icon" aria-hidden="true" innerHTML={iconSvg("archive", 24)} />
    <span class="archive-label-copy">
      <span class="archive-label-name" title={props.name}>{singleLineText(props.name)}</span>
      <Show when={props.summary}><span class="archive-label-summary">{props.summary}</span></Show>
    </span>
  </span>;
}
