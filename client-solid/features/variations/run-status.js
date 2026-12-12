// Readonly presentation: ordinary messages share the bounded slot; job warnings have their own row.
import { problemPresentation, problemTier, byPrecedence } from "./problem-presentation.js";
import { problemText, problemTextWithin, effectMessage, variationProblem } from "/shared/features/variations/problems.mjs";
const previewTier = preview => ["invalid", "conflict", "failed"].includes(preview.status) ? "blocking"
  : preview.problemMessage || preview.status === "blocked" ? [...(preview.problems?.values() ?? [])].some(problem => problemTier(problem) === "blocking") ? "blocking" : "explanation"
  : ["checking", "reading"].includes(preview.status) ? "progress" : preview.n === 0 ? "explanation" : "ready";
const tone = tier => ["blocking", "explanation"].includes(tier) ? "vz-readiness-error" : "vz-field-help";

export function recordedRunNotice(problems) {
  const settings = new Map();
  for (const { destination, names } of problems) {
    const unique = settings.get(destination) ?? new Set();
    for (const name of names) unique.add(name);
    settings.set(destination, unique);
  }
  return [...settings].map(([destination, names]) => problemText(variationProblem("destination-recorded", {
    severity: "warning", phase: "plan", destination, names: [...names], numbers: { count: names.size },
  }))).join(" ");
}

export function settledRunStatus(result) {
  const { savedOutcome, outcome, effectCounts, total, submitted, problem } = result ?? {};
  const state = savedOutcome ?? outcome;
  const label = state === "preparing" ? null
    : effectCounts?.unknown > 0 || ["uncertain", "uncertain-effects"].includes(state) ? "Run acceptance not confirmed"
    : ["accepted-plan", "submitted"].includes(state) ? "Run accepted"
    : ["partial", "partial-effects"].includes(state) ? "Run partially sent"
    : state === "rejected" ? "Run rejected"
    : state === "interrupted" ? "Run interrupted" : null;
  if (!label) return null;
  // A refused request may have been sent, and a partially accepted job is not confirmed.
  const sent = effectCounts?.sent ?? (state === "accepted-plan" ? submitted : state === "rejected" && total > 0 && submitted === 0 ? 0 : null);
  const heading = Number.isSafeInteger(sent) && Number.isSafeInteger(total) && sent >= 0 && total >= sent
    ? `${label}: ${sent} of ${total} jobs sent` : label;
  const scoped = problemTextWithin(problem, { parameter: problem?.parameter });
  const reason = problem?.code === "enqueue-rejected" && !problem.parameter && problem.detail ? problem.detail : scoped.text;
  return { heading, reason, fullReason: scoped.hint, accepted: label === "Run accepted" };
}

export function closedRunNotice(runId, result) {
  const settled = settledRunStatus(result);
  return settled ? variationProblem("run-settled", { runId, phase: "submission", severity: settled.accepted ? "info" : "warning",
    detail: [settled.heading, settled.reason].filter(Boolean).join(". ") })
    : variationProblem("run-retired", { severity: "warning", phase: "submission", runId });
}

export function runStatus({ preview, result, unavailable, problems = [], destinationConflict }) {
  const current = [];
  const recorded = recordedRunNotice(problems.filter(problem => problem?.code === "destination-recorded"));
  if (recorded) current.push({ text: recorded, tier: "warning" });
  if (destinationConflict?.message) current.push({ text: destinationConflict.message, tier: "blocking" });
  if (unavailable) current.push({ text: unavailable, tier: "blocking" });
  const active = preview.problemMessage || ["invalid", "conflict", "failed", "blocked", "checking", "reading"].includes(preview.status);
  if (!result || active) {
    if (preview.message && preview.message !== destinationConflict?.message) current.push({ text: preview.message, tier: previewTier(preview) });
    if (!result && preview.uncheckedMessage) current.push({ text: preview.uncheckedMessage, tier: "warning" });
  }
  for (const problem of problemPresentation(problems.filter(problem => problem?.code !== "destination-recorded")).problems) current.push({ text: problemText(problem), tier: problemTier(problem) });
  const inputScalingNotice = result?.inputScalingNotice ?? preview.inputScalingNotice;
  if (inputScalingNotice) current.push({ text: inputScalingNotice, tier: "warning" });
  const settled = settledRunStatus(result);
  const items = [];
  if (settled) {
    items.push({ text: settled.heading, class: settled.accepted ? "vz-queued vz-ok" : "vz-queued" });
    if (settled.reason) items.push({ text: settled.reason, fullText: settled.fullReason, class: "vz-error" });
  }
  items.push(...byPrecedence(current, item => item.tier).map(({ text, tier }) => ({ text, class: tone(tier) })));
  if (result) {
    if (result.effectCounts) items.push({ text: effectMessage(result.effectCounts), class: result.ok ? "vz-queued vz-ok" : "vz-queued" });
    else if (!settled && Number.isSafeInteger(result.submitted) && result.total > 0) items.push({
      text: result.adopted || result.ok ? `Queued ${result.submitted} of ${result.total} jobs` : `${result.submitted} reported of ${result.total} jobs; complete acceptance is not confirmed.`, class: result.ok ? "vz-queued vz-ok" : "vz-queued" });
    items.push({ text: `${active ? "Previous Run: " : ""}${result.reason ?? result.text ?? ""}`, class: result.ok ? "vz-error vz-neutral" : "vz-error" });
  }
  const warnings = [];
  if (preview.burn) warnings.push({ text: preview.burn.text, red: preview.burn.red > 0 });
  if (preview.stepWarning) warnings.push({ text: preview.stepWarning.text, red: false });
  return { items, warnings, retry: preview.status === "failed", fullText: [...items, ...warnings].map(item => item.fullText ?? item.text).filter(Boolean).join("\n") };
}
