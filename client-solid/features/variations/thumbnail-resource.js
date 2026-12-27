// Resource equality is independent of a caller's projection object identity.
export function sameThumbnailResource(previous, next) {
  if (previous == null || next == null) return previous == null && next == null;
  return previous.src === next.src && previous.local === next.local && previous.attempt === next.attempt;
}
