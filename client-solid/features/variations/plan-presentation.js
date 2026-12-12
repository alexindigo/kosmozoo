// Readonly workload and admission are distinct: rejected work still has a size.
// The summary and target tiles consume the same engine-owned problems.
import { variationProblem, problemText } from "/shared/features/variations/problems.mjs";
export function planPresentation(plan, targets, { pending = false, error = "" } = {}) {
  const checking = pending || !plan && !error;
  const problems = plan?.filter(target => target.problem) ?? [];
  const admitted = plan?.filter(target => !target.problem && target.count > 0) ?? [];
  const n = checking || error ? null : plan.reduce((sum, target) => sum + target.count, 0);
  const overCount = problems.filter(target => target.problem.code === "too-many").length;
  const overLimit = overCount > 0;
  const problemMessage = problems.map(target => `${targets.length > 1 && !target.problem.target?.name ? `${targets[target.index].filename}: ` : ""}${problemText(target.problem)}`).join("\n");
  const scope = !checking && !error && targets.length > 1 ? problemText(variationProblem("plan-scope", { phase: "plan", numbers: { jobs: admitted.reduce((sum, target) => sum + target.count, 0), admitted: admitted.length, images: targets.length, blocked: problems.length } })) : "";
  const message = error || (checking ? problemText(variationProblem("plan-pending", { phase: "plan", numbers: { images: targets.length } })) : [scope, problemMessage].filter(Boolean).join("\n"));
  const notices = (plan ?? []).flatMap(target => target.notices ?? []);
  if (n > 100 && !overLimit) notices.push(variationProblem("large-sweep", { severity: "warning", phase: "plan", numbers: { jobs: admitted.reduce((sum, target) => sum + target.count, 0), images: admitted.length, maximum: Math.max(...admitted.map(target => target.count)) } }));
  const chain = (plan ?? []).filter(target => target.counts).map(target => {
    const c = target.counts;
    const compatibility = c.compatibilityExcluded ?? 0;
    return `${targets[target.index].filename}: ${c.requested} requested parameters -> ${c.applicable} applicable -> ${c.distinct} distinct combinations -> ${c.excluded - compatibility} unchanged excluded${compatibility ? ` -> ${compatibility} incompatible excluded` : ""} -> ${c.admitted} admitted jobs`;
  }).join("\n");
  return { n, overLimit, problemMessage, message, admitted, notices, countChain: chain, pending: checking,
    problems: new Map(problems.map(target => [targets[target.index].id, target.problem])),
    status: error ? "failed" : checking ? "checking" : problems.length && !admitted.length ? "blocked" : "ready",
    display: n === null ? "--" : n.toLocaleString("en-US"),
    fullCount: n === null ? message : `${n} variations${overLimit ? "; over the per-image limit" : ""}`,
    breakdown: n === null ? "" : overLimit ? `${n} jobs; over the limit for ${overCount} image${overCount === 1 ? "" : "s"}`
      : `${n} jobs for ${admitted.length} of ${targets.length} image${targets.length === 1 ? "" : "s"}`,
  };
}
