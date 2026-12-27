import { For } from "solid-js";
import { problemFeedbackRows } from "./problem-presentation.js";
// All field/tile/history consumers share this contract presentation.
export function ProblemFeedback(props) {
  return <For each={problemFeedbackRows(props.problems, props.scope)}>{({ problem, text, hint }) =>
    <p class={problem.severity === "error" ? "vz-readiness-error" : "vz-field-help"} role="status" data-problem-code={problem.code} title={hint}>{text}</p>
  }</For>;
}
