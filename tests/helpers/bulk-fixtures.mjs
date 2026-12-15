// Bulk names retain the original minimum-five-digit padding at every consumer.
export function bulkFixtureName(index) {
  if (!Number.isSafeInteger(index) || index < 0) throw new RangeError("bulk fixture index must be a nonnegative safe integer");
  return `bulk-${String(index).padStart(5, "0")}.png`;
}

export function bulkFixtureIndex(name) {
  if (typeof name !== "string") return null;
  const match = /^bulk-(\d+)\.png$/.exec(name);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index >= 0 && bulkFixtureName(index) === name ? index : null;
}
