import { Show } from "solid-js";

// One size badge for every image tile. The tile owns the state (useSizeBadge);
// the badge shows it and asks for a missing byte count on hover. `labelled`
// exposes the text where the tile's own label does not already carry it.
export function SizeBadge(props) {
  return <Show when={props.badge.size()}>{size =>
    <span class={`vz-size-badge is-${size().shape}${size().oversized ? " is-oversized" : ""}`} data-size={size().shape}
      title={size().text} role={props.labelled ? "img" : undefined} aria-label={props.labelled ? size().text : undefined}
      aria-hidden={props.labelled ? undefined : "true"} onPointerEnter={props.badge.probe}><i /></span>
  }</Show>;
}
