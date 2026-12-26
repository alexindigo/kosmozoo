// Readonly saved-run recognition and keyboard projection. No editor/IO ownership.
const validDate = value => Number.isFinite(new Date(value).getTime());
const date = (value, options) => validDate(value) ? new Intl.DateTimeFormat(undefined, options).format(new Date(value)) : "Unknown time";
const datetime = value => validDate(value) ? new Date(value).toISOString() : undefined;
const dayKey = value => { const d = new Date(value); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
const minuteKey = value => { const d = new Date(value); return `${dayKey(value)}-${d.getHours()}-${d.getMinutes()}`; };
export function historyDay(value, now = Date.now()) {
  if (!validDate(value)) return "Unknown date";
  const current = new Date(now), then = new Date(value);
  const days = Math.round((Date.UTC(current.getFullYear(), current.getMonth(), current.getDate()) - Date.UTC(then.getFullYear(), then.getMonth(), then.getDate())) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days > 1 && days < 7) return date(value, { weekday: "short" });
  return date(value, { month: "short", day: "numeric", ...(then.getFullYear() !== current.getFullYear() ? { year: "numeric" } : {}) });
}
const shortLabel = parameter => parameter.label?.replace(/^.*\u00b7\s*/, "").split(".").at(-1).toLowerCase() || parameter.id.split(".").at(-1);
function changedValues(parameters) {
  const names = parameters.map(shortLabel);
  return parameters.map((p, i) => ({ id: p.id,
    label: names.filter(name => name === names[i]).length > 1 ? p.label.replace(/\s*\u00b7\s*/, " ") : names[i],
    value: p.kind === "images" ? `${p.count} ${p.count === 1 ? "image" : "images"}`
      : p.kind === "texts" ? JSON.stringify(String(p.value ?? "")) : String(p.value ?? "").replace(/, step /g, " step ") }));
}
function outcomeOf(entry) {
  const s = entry.summary ?? {}, e = s.effects, total = s.total ?? s.plannedCount;
  if (entry.outcome === "interrupted" || entry.captureState === "interrupted") return { outcome: "Interrupted", tone: "warning" };
  if (entry.outcome === "uncertain" || e?.unknown > 0) return { outcome: "Unconfirmed", tone: "warning" };
  if (entry.outcome === "preparing") return { outcome: "Preparing", tone: "warning" };
  if (!e) return { outcome: "Unconfirmed", tone: "warning" };
  const queued = e.confirmed ?? 0;
  if (queued > 0 && queued === total && entry.outcome === "submitted" && !(s.leftovers?.length)) return { outcome: `${queued} queued`, tone: "quiet" };
  if (queued > 0) return { outcome: total == null ? `${queued} queued` : `${queued} of ${total} queued`, tone: "warning" };
  return { outcome: "Not queued", count: total == null ? "" : `0 of ${total}`, tone: "error" };
}
export function historyOption(entry, { now = Date.now(), entries = [] } = {}) {
  const summary = entry.summary ?? {}, targets = summary.targets ?? [], changes = changedValues(summary.parameters ?? []);
  const sourceLabel = summary.destinationSources?.join(", ") || "Host unknown";
  const peers = entries.filter(other => minuteKey(other.createdAt) === minuteKey(entry.createdAt));
  const seconds = peers.length > 1;
  const fractional = seconds && peers.some(other => other !== entry && other.createdAt !== entry.createdAt && Math.floor(other.createdAt / 1000) === Math.floor(entry.createdAt / 1000));
  const time = date(entry.createdAt, { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), ...(fractional ? { fractionalSecondDigits: 3 } : {}) });
  const day = historyDay(entry.createdAt, now), target = targets[0] ?? "Unknown image", extraTargets = Math.max(0, targets.length - 1);
  const fullTime = date(entry.createdAt, { year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", ...(fractional ? { fractionalSecondDigits: 3 } : {}) });
  const outcome = outcomeOf(entry), values = changes.map(p => `${p.label} ${p.value}`);
  return { target, extraTargets, sourceLabel, day, dayKey: dayKey(entry.createdAt), time, fullTime, datetime: datetime(entry.createdAt), changes, ...outcome,
    // Exact filenames remain in the accessible name; only the visual name truncates.
    name: [targets.join(", ") || target, sourceLabel, fullTime, ...values, outcome.outcome, outcome.count].filter(Boolean).join(", "),
    caption: [`${day} ${time}`, `${target}${extraTargets ? ` +${extraTargets}` : ""}`, values[0]].filter(Boolean).join("  ") };
}
export function historyFull(entry) {
  const n = entry.summary?.total ?? entry.summary?.plannedCount;
  return { count: n == null ? "Count unavailable" : `${n} ${String(n) === "1" ? "variation" : "variations"}`,
    date: date(entry.createdAt, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
    datetime: datetime(entry.createdAt) };
}
export function fitHistoryChanges(width, minimums, moreWidth, gap = 12) {
  const completeWidth = minimums.reduce((sum, value) => sum + value, 0) + Math.max(0, minimums.length - 1) * gap;
  if (completeWidth <= width) return minimums.length;
  let used = 0;
  for (let i = 0; i < minimums.length; i++) {
    used += minimums[i] + (i ? gap : 0);
    if (used + (i < minimums.length - 1 ? gap + moreWidth : 0) > width) return i;
  }
  return minimums.length;
}
export function historyKey(key, active, length) {
  if (key === "Escape" || key === "Tab") return { close: true, ...(key === "Tab" ? { tab: true } : {}) };
  if (!length) return null;
  if (key === "Enter" || key === " ") return { recall: active };
  const next = { ArrowDown: Math.min(length - 1, active + 1), ArrowUp: Math.max(0, active - 1), Home: 0, End: length - 1 }[key];
  return next === undefined ? null : { active: next };
}
export function historyFilename(value) {
  const split = Math.max(0, value.length - Math.min(24, Math.ceil(value.length / 2)));
  return [value.slice(0, split), value.slice(split)];
}
