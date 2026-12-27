// client-solid/lib/click-outside.js — ONE click-outside primitive :
// a document-level click with structural containment for the whole interaction.
// Moving/unmounting content between press and release cannot turn an inside
// gesture into an outside click. Keyboard/programmatic clicks use their target
// as it was when the click was dispatched: a handler that replaces its own
// button (Remove, Keep, Cancel) cannot turn that click into an outside one.

import { onCleanup } from "solid-js";

export function useClickOutside(getEl, onOutside, {
  contains = (element, target) => element.contains(target), protectRelease = false,
} = {}) {
  let press = null, release = null, dispatched = null;
  const isInside = target => { const element = getEl(); return !!element && contains(element, target); };
  const onClickCapture = (e) => { dispatched = { event: e, inside: isInside(e.target) }; };
  const onPointerDown = (e) => { press = { id: e.pointerId, inside: isInside(e.target) }; release = null; };
  const onPointerUp = (e) => { release = { id: e.pointerId, inside: isInside(e.target) }; };
  const onPointerCancel = (e) => {
    if (press?.id === e.pointerId) press = null;
    if (release?.id === e.pointerId) release = null;
  };
  const onDocClick = (e) => {
    const startedInside = !!press && e.detail !== 0 && press.id === e.pointerId && press.inside;
    const endedInside = protectRelease && !!release && e.detail !== 0 && release.id === e.pointerId && release.inside;
    const dispatchedInside = dispatched?.event === e && dispatched.inside;
    press = null; release = null; dispatched = null;
    if (e.cancelBubble) return; // Solid delegates handlers to this same document.
    const el = getEl();
    if (el && !startedInside && !endedInside && !dispatchedInside && !contains(el, e.target)) onOutside(e);
  };
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);
  document.addEventListener("click", onClickCapture, true);
  document.addEventListener("click", onDocClick);
  onCleanup(() => {
    document.removeEventListener("click", onClickCapture, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("pointercancel", onPointerCancel, true);
    document.removeEventListener("click", onDocClick);
  });
}

// Only this backdrop is a dismissal surface. Its children and other overlays
// are protected by the same press/cancel/click ownership as ordinary popups.
export function useBackdropClick(getEl, onBackdrop) {
  useClickOutside(getEl, onBackdrop, { contains: (element, target) => target !== element, protectRelease: true });
}
