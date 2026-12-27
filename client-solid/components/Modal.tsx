// client-solid/components/Modal.tsx — one modal shell for every overlay.
//
// ONE contract : the parent controls visibility with a <Show>; Modal
// renders the backdrop + panel (.modal-backdrop / .modal-panel) and always
// portals to document.body — the overlay is a page-level element by
// construction, never a child of the surface that opened it. Clicking the
// backdrop closes it only when the gesture also began there. The shared
// outside-click owner protects presses inside even if the layout moves.
//
// Escape is NOT listened for here : a mounted modal is a key layer and
// the app's ONE key dispatcher hands Escape to the top layer only — exactly
// one modal closes per press. `escapeLayer={false}` opts out (the keys
// panel's Esc-close is its own keymap binding). The caller supplies the
// overlay/panel ids and children; the close affordance is a child too, so
// each panel keeps its own layout.

import { onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { useAppStore } from "../store/app-store.js";
import { useBackdropClick } from "../lib/click-outside.js";

export function Modal(props) {
  const store = useAppStore();
  // mounted == open (the parent's <Show> gates it): the key layer's
  // lifecycle is exactly the modal's lifecycle
  const layerId = props.overlayId ?? props.class ?? "modal";
  const close = () => store.handles.invoke(props.closeCommand, props.closeArgs);
  let backdrop;
  useBackdropClick(() => backdrop, close);
  if (props.escapeLayer !== false) {
    onCleanup(store.actions.keys.pushLayer({ id: layerId, command: props.closeCommand, args: props.closeArgs }));
  }

  return (
    <Portal mount={document.body}>
      <div
        id={props.overlayId}
        ref={element => { backdrop = element; onCleanup(store.actions.feed.occluder(element)); }}
        class={"modal-backdrop" + (props.class ? " " + props.class : "")}
      >
        <div id={props.panelId} class="modal-panel">
          {props.children}
        </div>
      </div>
    </Portal>
  );
}
