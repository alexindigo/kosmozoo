import { createSignal, createMemo } from "solid-js";
import { fmtBytes } from "../../store/fields.js";

export const SIZE_EDGE = 1024, OVERSIZED_EDGE = 2048;

// The Current image tile has no single size; Pexels displays a preview.
export function canBadgeImageSetItem(kind) {
  return kind !== "target" && kind !== "pexels";
}

// Compare native resource lifetimes within a mounted thumbnail. An initial
// mount (including virtual remount) must not invalidate an address's count.
export function startsNewThumbnailAttempt(previous, next) {
  return !!previous && !!next && !next.local &&
    (previous.src !== next.src || previous.local !== next.local || previous.attempt !== next.attempt);
}

// Size badge: shape by the 1024 px edge, red over 2048 px on any side.
export function sizeBadge(dims, bytes = null) {
  const width = dims?.width, height = dims?.height;
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0)) return null;
  const shape = width === SIZE_EDGE || height === SIZE_EDGE ? "square"
    : width < SIZE_EDGE && height < SIZE_EDGE ? "small"
    : width > SIZE_EDGE && height > SIZE_EDGE ? "large" : "mixed";
  return { shape, oversized: Math.max(width, height) > OVERSIZED_EDGE,
    text: [`${width}×${height}px`, Number.isSafeInteger(bytes) && bytes > 0 ? fmtBytes(bytes) : null].filter(Boolean).join(" · ") };
}

// The tile owns native dimensions only. Counts are shared session data or an
// exact local File size. Hover/focus demand requires a decoded original.
export function useSizeBadge({ address, byteCounts, localBytes = () => null }) {
  const [natural, setNatural] = createSignal(null);
  function bytes() { return localBytes() ?? byteCounts?.bytes(address()); }
  const size = createMemo(function badgeSize() { return natural() ? sizeBadge(natural(), bytes()) : null; });
  function probe() {
    if (size() && localBytes() == null) return byteCounts?.request(address());
  }
  return { setNatural, size, probe };
}
