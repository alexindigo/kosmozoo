import { areModelCounterparts, modelVariant } from "/shared/features/variations/model-identity.mjs";

const validSteps = steps => Number.isSafeInteger(steps) && steps > 0;

function stepMessage(source, job) {
  if (source?.model !== job.model && areModelCounterparts(source?.model, job.model) &&
      (!validSteps(source.steps) || source.steps === job.steps)) return null;
  const variant = modelVariant(job.model), intended = variant.intendedSteps;
  if (intended !== null && job.steps > 1.5 * intended) {
    return `${job.model} is intended for ${intended} steps; this job runs ${job.steps} steps.`;
  }
  if (!variant.fast && source?.model) {
    const sourceSteps = modelVariant(source.model).intendedSteps;
    if (sourceSteps !== null && job.steps <= 1.5 * sourceSteps) {
      return `${job.model} replaces the ${sourceSteps}-step checkpoint ${source.model}; this job still runs ${job.steps} steps.`;
    }
  }
  return null;
}

export function stepWarning(plan) {
  let count = 0;
  const messages = new Map();
  for (const result of plan) {
    const evidence = result.burn?.steps, jobs = evidence?.jobs;
    if (result.problem || !Array.isArray(jobs) || jobs.length > result.count) continue;
    let known = 0;
    if (!jobs.every(job => job && typeof job.model === "string" && job.model && validSteps(job.steps) &&
      Number.isSafeInteger(job.count) && job.count > 0 && (known += job.count) <= result.count)) continue;
    for (const job of jobs) {
      const text = stepMessage(evidence.source, job);
      if (!text) continue;
      count += job.count;
      messages.set(text, (messages.get(text) ?? 0) + job.count);
    }
  }
  return count ? { count, text: [...messages].map(([text, n]) => n === 1 ? text : `${text} (${n} jobs)`).join(" ") } : null;
}
