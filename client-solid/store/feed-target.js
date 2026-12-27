// A virtualizer's obsolete keys must not select a different entry after reordering.
export function selectFeedTarget(items, viewportTop, clientHeight, { entryAt, scrollHeight = null, totalCount = null } = {}) {
  if (!Array.isArray(items) || !Number.isFinite(viewportTop) || viewportTop < 0 ||
      !Number.isFinite(clientHeight) || clientHeight <= 0 || typeof entryAt !== "function") return null;

  const midpoint = viewportTop + clientHeight / 2;
  const lastIndex = Number.isInteger(totalCount) ? totalCount - 1 : null;
  let first = null, last = null, target = null, previousStart = -Infinity;
  for (const item of items) {
    if (!item || !Number.isFinite(item.start) || item.start < previousStart) return null;
    previousStart = item.start;
    const entry = Number.isInteger(item.index) && item.index >= 0 ? entryAt(item.index) : null;
    if (!entry || (item.key !== undefined && item.key !== entry.id)) return null;
    if (item.index === 0) first = entry.id;
    if (item.index === lastIndex) last = entry.id;
    if (item.start <= midpoint) target = entry.id;
  }

  if (viewportTop <= 1 && first !== null) return first;
  if (viewportTop > 1 && Number.isFinite(scrollHeight) && scrollHeight > clientHeight &&
      viewportTop + clientHeight >= scrollHeight - 1 && last !== null) return last;
  return target;
}
