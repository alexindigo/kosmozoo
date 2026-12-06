// Readonly presentation: ordinary messages share the bounded slot; job warnings have their own row.
import { problemPresentation, problemTier, byPrecedence } from "./problem-presentation.js";
import { problemText, effectMessage } from "/shared/features/variations/problems.mjs";
const previewTier = preview => ["invalid", "conflict", "failed"].includes(preview.status) ? "blocking"
  : preview.problemMessage || preview.status === "blocked" ? [...(preview.problems?.values() ?? [])].some(problem => problemTier(problem) === "blocking") ? "blocking" : "explanation"
  : ["checking", "reading"].includes(preview.status) ? "progress" : preview.n === 0 ? "explanation" : "ready";
const tone = tier => ["blocking", "explanation"].includes(tier) ? "vz-readiness-error" : "vz-field-help";
export function runStatus({ preview, result, unavailable, problems = [], destinationConflict }) {
  const current = [];
  if (destinationConflict?.message) current.push({ text: destinationConflict.message, tier: "blocking" });
  if (unavailable) current.push({ text: unavailable, tier: "blocking" });
  const active = preview.problemMessage || ["invalid", "conflict", "failed", "blocked", "checking", "reading"].includes(preview.status);
  if (!result || active) {
    if (preview.message && preview.message !== destinationConflict?.message) current.push({ text: preview.message, tier: previewTier(preview) });
    if (!result && preview.uncheckedMessage) current.push({ text: preview.uncheckedMessage, tier: "warning" });
  }
  for (const problem of problemPresentation(problems).problems) current.push({ text: problemText(problem), tier: problemTier(problem) });
  const inputScalingNotice = result?.inputScalingNotice ?? preview.inputScalingNotice;
  if (inputScalingNotice) current.push({ text: inputScalingNotice, tier: "warning" });
  const items = byPrecedence(current, item => item.tier).map(({ text, tier }) => ({ text, class: tone(tier) }));
  if (result) {
    if (result.effectCounts) items.push({ text: effectMessage(result.effectCounts), class: result.ok ? "vz-queued vz-ok" : "vz-queued" });
    else if (Number.isSafeInteger(result.submitted) && result.total > 0) items.push({
      text: result.adopted || result.ok ? `Queued ${result.submitted} of ${result.total} jobs` : `${result.submitted} reported of ${result.total} jobs; complete acceptance is not confirmed.`, class: result.ok ? "vz-queued vz-ok" : "vz-queued" });
    items.push({ text: `${active ? "Previous Run: " : ""}${result.reason ?? result.text ?? ""}`, class: result.ok ? "vz-error vz-neutral" : "vz-error" });
  }
  const warnings = [];
  if (preview.burn) warnings.push({ text: preview.burn.text, red: preview.burn.red > 0 });
  if (preview.stepWarning) warnings.push({ text: preview.stepWarning.text, red: false });
  return { items, warnings, retry: preview.status === "failed", fullText: [...items, ...warnings].map(item => item.text).filter(Boolean).join("\n") };
}
