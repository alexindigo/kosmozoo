// One readonly projection for summaries, targets, parameters and saved evidence.
// Producers retain scoped problems; views render these records, not catch strings.
import { isVariationProblem, problemFrom, problemText, problemTextWithin, variationProblem, backendProblem, remainingRunError } from "/shared/features/variations/problems.mjs";
import { historyOption, historyFull } from "./history-presentation.js";
import { INPUT_SCALING_LABELS, inputScalingSkipLabel } from "./input-scaling.js";
// The one summary precedence: blocking problems and conflicts, then zero-work and
// over-limit explanations, then progress, then warnings, then ready guidance.
// A lower tier never displaces a higher one; order within a tier is retained.
export const STATUS_TIERS = Object.freeze(["blocking", "explanation", "progress", "warning", "ready"]);
const EXPLANATIONS = new Set(["no-work", "too-many"]);
export const problemTier = problem => problem.severity && problem.severity !== "error" ? "warning" : EXPLANATIONS.has(problem.code) ? "explanation" : "blocking";
export const byPrecedence = (items, tierOf) => items.map((item, index) => ({ item, index, rank: STATUS_TIERS.indexOf(tierOf(item)) }))
  .sort((a, b) => a.rank - b.rank || a.index - b.index).map(({ item }) => item);
export function problemPresentation(problems = []) {
  const targets = new Map(), fields = new Map(), unique = new Map();
  for (const value of problems.filter(Boolean)) {
    const problem = isVariationProblem(value) ? value : problemFrom(value);
    const key = JSON.stringify([problem.code, problem.target, problem.parameter, problem.message]);
    if (unique.has(key)) continue;
    unique.set(key, problem);
    for (const [map, id] of [[targets, problem.target?.index ?? problem.target?.id], [fields, problem.parameter?.id]]) {
      if (id === undefined) continue;
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(problem);
    }
  }
  const ordered = byPrecedence([...unique.values()], problemTier);
  return { problems: ordered, targets, fields, text: ordered.map(problemText).join("\n"), blocking: ordered.some(p => p.severity === "error") };
}
export function problemFeedbackRows(values, scope) {
  const { problems } = problemPresentation(values);
  if (!scope) return problems.map(problem => ({ problem, text: problemText(problem) }));
  const seen = new Set(), rows = [];
  for (const problem of problems) {
    const { text, hint } = problemTextWithin(problem, { ...scope, problems });
    const key = JSON.stringify([problem.severity, problem.code, text, hint]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ problem, text, hint });
  }
  return rows;
}
export function makeProblemOwner(changed = () => {}) {
  const problems = new Map();
  return {
    report(key, problem) { problems.set(key, problem); changed(); return problem; },
    clear(key) { if (problems.delete(key)) changed(); },
    clearPrefix(prefix) {
      let removed = false;
      for (const key of problems.keys()) if (key.startsWith(prefix)) { problems.delete(key); removed = true; }
      if (removed) changed();
    },
    read: () => [...problems.values()],
    project: (extra = []) => problemPresentation([...problems.values(), ...extra]),
  };
}
function savedInputScaling(scaling) {
  return Object.entries(INPUT_SCALING_LABELS).map(([direction, label]) => `${label}: ${scaling[direction] ? "On" : "Off"}`).join("; ");
}
function savedInputScalingEffects(scaling) {
  const input = ({ image, nodeId }) => image ? `${image} (node ${nodeId})` : `Node ${nodeId}`;
  const size = ({ width, height }) => `${width} × ${height}`;
  return [
    ...(scaling.scaled ?? []).map(fact => `${input(fact)}: ${size(fact.original)} → ${size(fact.target)}`),
    ...(scaling.skips ?? []).map(fact => `${input(fact)} not scaled: ${inputScalingSkipLabel(fact.reason)}`),
  ];
}
export function historyPresentation(entry, context) {
  const summary = entry.summary ?? {}, effects = summary.effects;
  // The engine's problems projection already contains the structured leftovers.
  // Joining the two representations can repeat an enriched target cause.
  const recorded = summary.problems ?? (summary.leftovers ?? []).map(leftover => leftover.problem);
  // Older saved records may already contain the aggregate that the engine no
  // longer writes. Prefer its structured causes without rewriting the archive.
  const failure = remainingRunError(summary.error, recorded.filter(problem => !summary.error || problem.detail !== summary.error));
  const issues = recorded.filter(problem => !summary.error || problem.detail !== summary.error || failure === summary.error);
  if (failure && !issues.some(problem => problem.message === failure || problem.detail === failure)) issues.push(problemFrom(new Error(failure), { phase: "saved Run" }));
  return { option: historyOption(entry, context), full: historyFull(entry), counts: effects ? Object.entries({ queued: effects.confirmed, partial: effects.partial, unconfirmed: effects.unknown, unsent: effects.unsent, sent: effects.sent })
      .filter(([, count]) => count > 0).map(([label, count]) => `${count} ${label}`).join(", ") || "No jobs queued." : "Confirmed effect counts unavailable for this saved Run.",
    state: `Archive: ${entry.captureState ?? "unknown"}; Run: ${entry.outcome ?? "unknown"}; ${(summary.leftovers ?? []).length} ${(summary.leftovers ?? []).length === 1 ? "image" : "images"} left.`,
    ...(entry.randomSeed === undefined ? {} : { randomSeed: entry.randomSeed }),
    ...(entry.inputScaling ? { inputScaling: savedInputScaling(entry.inputScaling) } : {}),
    details: (entry.effects ?? []).map(effect => ({ id: effect.id, caption: `${effect.kind} ${effect.id}: ${effect.state}${effect.result?.name ? ` (${effect.result.name})` : ""}${effect.randomSeed === undefined ? "" : ` (seed ${effect.randomSeed})`}`,
      ...(effect.inputScaling ? { inputScaling: savedInputScalingEffects(effect.inputScaling) } : {}),
      problems: effect.result?.error || Object.keys(effect.result?.nodeErrors ?? {}).length ? [effect.result.problem ?? (effect.result.failure || effect.result.acceptance ? backendProblem(effect.result, { phase: effect.kind === "upload" ? "upload" : "submission", runId: entry.id, target: { name: summary.targets?.[Number(/^job-(\d+)-/.exec(effect.id)?.[1])] ?? effect.id }, destination: entry.destination?.source ?? "the saved destination", numbers: { index: Number(/^job-\d+-(\d+)/.exec(effect.id)?.[1] ?? 0) + 1, total: summary.total ?? "unknown" } }) : problemFrom(new Error(effect.result.error ?? JSON.stringify(effect.result.nodeErrors)), { phase: effect.kind,
        target: { name: summary.targets?.[Number(/^job-(\d+)-/.exec(effect.id)?.[1])] ?? effect.id } }))] : [] })),
    ...problemPresentation(issues) };
}
export const acquisitionProblems = ({ sources = [], pexels, chooserError } = {}) => [
  ...(!sources.length ? [variationProblem("no-listing-source", { severity: "warning", phase: "acquisition" })] : []),
  ...(pexels?.error ? [variationProblem("pexels-unavailable", { severity: "warning", phase: "acquisition", detail: pexels.error })]
    : pexels?.loaded && !pexels.services.length ? [variationProblem("no-pexels", { severity: "warning", phase: "acquisition" })] : []),
  ...(chooserError ? [variationProblem("chooser-unavailable", { severity: "warning", phase: "acquisition", detail: chooserError.message ?? String(chooserError) })] : []),
];
