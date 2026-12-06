export const INPUT_SCALING_KEY = "kosmozoo.variations.inputScaling.v1";
export const INPUT_SCALING_LABELS = Object.freeze({ down: "Downscale to 1024", up: "Upscale to 1024" });

function record(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function parsePreferences(raw) {
  try { const value = JSON.parse(raw); if (record(value)) return value; } catch { /* Unreadable preferences start off. */ }
  return {};
}
function toggles(value) {
  return Object.freeze({ down: record(value) && value.down === true, up: record(value) && value.up === true });
}
export function readInputScaling(raw, sourceId) {
  const preferences = parsePreferences(raw);
  return toggles(typeof sourceId === "string" && Object.hasOwn(preferences, sourceId) ? preferences[sourceId] : null);
}
export function writeInputScaling(raw, sourceId, value) {
  if (typeof sourceId !== "string" || !sourceId) return raw;
  return JSON.stringify({ ...parsePreferences(raw), [sourceId]: toggles(value) });
}

const skipLabels = Object.freeze({ "dimensions-unknown": "dimensions unknown", "mask-consumed": "mask in use", "node-unavailable": "scaling node unavailable on this host" });
export function inputScalingSkipLabel(reason) {
  return Object.hasOwn(skipLabels, reason) ? skipLabels[reason] : "reason unavailable";
}
export function summarizeInputScalingSkips(groups) {
  const counts = {};
  for (const reason of Object.keys(skipLabels)) for (const group of groups) {
    const n = group?.[reason];
    if (Number.isSafeInteger(n) && n > 0) counts[reason] = (counts[reason] ?? 0) + n;
  }
  const details = Object.entries(counts), count = details.reduce((sum, [, n]) => sum + n, 0);
  if (!count) return "";
  return `${count} ${count === 1 ? "input" : "inputs"} not scaled: ${details.map(([reason, n]) => `${details.length > 1 ? `${n} ` : ""}${inputScalingSkipLabel(reason)}`).join("; ")}`;
}
