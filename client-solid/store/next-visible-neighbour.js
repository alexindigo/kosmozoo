// Inventory positions in newest-first order, before eviction shifts indices.
// Visibility is independent of size readiness; the landing waits for geometry.
export function nextVisibleNeighbour(list, fromId, direction) {
  if (list.includes(fromId)) return fromId;
  const older = list.find(id => id > fromId), newer = list.findLast(id => id < fromId);
  return (direction > 0 ? older ?? newer : newer ?? older) ?? null;
}
