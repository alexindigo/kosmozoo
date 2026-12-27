import { exactBurnSeed } from "/shared/features/variations/burn-graph.mjs";

const jobNoun = count => count === 1 ? "job" : "jobs";
const reuseVerb = count => count === 1 ? "reuses" : "reuse";

export function burnTooltip(input, job, level, sameSeed) {
  const made = `Made by ${input.model} on ${input.host ?? "an unknown host"}${input.seed === null ? "" : ` with seed ${input.seed}`}`;
  const risk = level === "red" ? "this run uses the same model and host" : `running it on ${job.host} may burn if ${job.host} made it`;
  return `${made}; ${risk}${sameSeed ? ` (same seed on ${sameSeed} ${jobNoun(sameSeed)})` : ""}.`;
}

export function compareBurnRisk(input, job) {
  if (!input?.model || input.model !== job.model || !job.host || input.host != null && input.host !== job.host) return null;
  const level = input.host == null ? "yellow" : "red", seed = exactBurnSeed(input.seed);
  const sameSeed = seed !== null && seed === exactBurnSeed(job.seed);
  return { level, sameSeed, text: burnTooltip({ ...input, seed }, job, level, Number(sameSeed)) };
}

// Optional wire evidence can never make a plan invalid. Ignore a malformed
// target projection instead of guessing whether its counts or bindings match.
export function burnGroups(result, bindings) {
  const groups = result?.burn?.groups;
  if (result?.problem || !Array.isArray(groups) || groups.length > result.count) return [];
  let total = 0;
  for (const group of groups) {
    if (!Array.isArray(group?.bindings) || new Set(group.bindings).size !== group.bindings.length ||
      group.bindings.some(binding => binding !== "target" && !bindings.has(binding)) || !Number.isSafeInteger(group.count) || group.count < 1 ||
      group.model !== null && typeof group.model !== "string" || group.seed !== null && typeof group.seed !== "string") return [];
    total += group.count;
  }
  return total === result.count ? groups : [];
}

export function burnSummary(red, yellow, total) {
  if (!red && !yellow) return null;
  const ofTotal = `of ${total} ${jobNoun(total)}`;
  const reused = red ? `${red} ${ofTotal} ${reuseVerb(red)} the model and host that made ${red === 1 ? "its" : "their"} input` : "";
  const unknown = yellow ? `${red ? `, ${yellow} more` : `${yellow} ${ofTotal}`} ${reuseVerb(yellow)} the model of an input from an unknown host` : "";
  return { red, yellow, total, text: `${reused}${unknown}. Results may come out burnt.` };
}
