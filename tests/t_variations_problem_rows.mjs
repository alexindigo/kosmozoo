import assert from "node:assert/strict";
import { conflictReason, rowProblemScope } from "../client-solid/features/variations/field-filter.js";
import { problemFeedbackRows } from "../client-solid/features/variations/problem-presentation.js";
import { problemText, variationProblem } from "../src/features/variations/problems.mjs";

const target = { id: "one", name: "one.png" }, other = { id: "two", name: "two.png" };
const parameter = { id: "field", label: "Load CLIP: clip_name" };
const conflict = { kind: "value", current: "old.safetensors", host: "other", choices: ["new.safetensors"], parameter, target };

Deno.test("rowProblemScope passes the field and its current selection to both presenters", function scopedRowSelection() {
  const captured = [target, other];
  const scope = rowProblemScope(parameter, captured);
  assert.equal(scope.parameter, parameter);
  assert.equal(scope.targets, captured);
  const remaining = [other];
  assert.equal(rowProblemScope(parameter, remaining).targets, remaining);
});

Deno.test("conflict reason uses the field row scope and preserves its full hint", function scopedConflictReason() {
  const single = rowProblemScope(parameter, [target]);
  const multi = rowProblemScope(parameter, [target, other]);
  const { text } = conflictReason(conflict, single);
  assert.match(text, /^value "old\.safetensors" is not available on other;/);
  assert.equal(conflictReason(conflict, multi).text, `1 of 2 images: ${text}`);
  assert.equal(conflictReason(conflict, multi).hint, conflictReason(conflict).text);
  assert.match(conflictReason(conflict, multi).hint, /^one\.png, Load CLIP: clip_name:/);
  const unmatched = { ...conflict, model: true, suggestions: [{ counterpart: false }] };
  assert.equal(conflictReason(unmatched, single).text, "No equivalent model on other, choose one");
  assert.equal(conflictReason(unmatched, multi).text, "1 of 2 images: No equivalent model on other, choose one");
});

Deno.test("only row feedback groups problems, keeping distinct causes and full global text", function scopedFeedbackRows() {
  const issue = target => variationProblem("destination-value", { destination: "other", parameter, target, value: "old.safetensors", numbers: { options: 1 } });
  const a = issue(target), b = issue(other);
  assert.deepEqual(problemFeedbackRows([a, b]).map(row => row.text), [problemText(a), problemText(b)]);
  const rows = problemFeedbackRows([a, b], rowProblemScope(parameter, [target, other]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, `2 of 2 images: ${a.statement} ${a.action}`);
  assert.equal(rows[0].hint, `${problemText(a)}\n${problemText(b)}`);
});
