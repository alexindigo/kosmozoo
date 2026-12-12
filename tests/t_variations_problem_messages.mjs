import assert from "node:assert/strict";
import * as problems from "../src/features/variations/problems.mjs";
const { problemText, variationProblem } = problems;

const formatter = new URL("../src/features/variations/problems.mjs", import.meta.url);
const snapshot = new URL("./helpers/variation-problem-messages-430e128.json", import.meta.url);
const basic = { names: ["synthetic-name"] };
const populated = {
  ...basic, target: { name: "synthetic-source.png", source: "synthetic-origin" },
  parameter: { id: "synthetic.input", label: "Synthetic parameter" },
  field: "limit", detail: "synthetic cause", source: "synthetic-origin", destination: "synthetic-destination",
  value: "synthetic-value", path: "/synthetic/path", failed: "/synthetic/failed", resource: "synthetic-resource",
  operation: "synthetic operation", stage: "before", phase: "validation", what: "synthetic item",
  expected: "INT", actual: "string", root: "output", runId: "synthetic-run", state: "synthetic state",
  directory: "synthetic-directory", node: "42", slot: 3, current: "synthetic-current", side: "min",
  photo: "synthetic-photo", detected: "synthetic-type", child: "synthetic-child", separator: "/",
  token: "synthetic-token", query: "synthetic query", hasKey: true, timeout: true, declared: true,
  more: true, newer: true, composed: true, relative: true, uploaded: { name: "synthetic-upload.png" },
  effects: { sent: 3, confirmed: 1, partial: 1, unknown: 1, unsent: 2 },
  numbers: { admitted: 1, candidate: 2, count: 3, minimum: 1, from: 2, to: 4, step: 1, limit: 20,
    min: 1, max: 5, bound: 1, current: 3, lo: 2, hi: 5, index: 1, outputs: 4, options: 2,
    selected: 3, total: 5, status: 422, retryAfter: 3, remaining: 0, jobs: 3 },
};

// Enumerate the existing registry rather than duplicating a list that could omit a format.
export function messageSamples() {
  const registry = Deno.readTextFileSync(formatter).split("const formats = {\n")[1].split("\n};")[0];
  const codes = Array.from(registry.matchAll(/^  (?:"([\w-]+)"|(\w+)):/gm), match => match[1] ?? match[2]);
  return Object.fromEntries(codes.map(code => [code, [basic, populated].map(context => variationProblem(code, context).message)]));
}

Deno.test("every Variations problem format preserves the full message from 430e128", function preservesFullMessages() {
  const expected = JSON.parse(Deno.readTextFileSync(snapshot));
  // New formats extend the census without changing the historical snapshot.
  expected["destination-recorded"] = [
    "undefined settings kept from the original workflow aren't in undefined's current declarations (synthetic-name). ComfyUI will validate them at submission.",
    "3 settings kept from the original workflow aren't in synthetic-destination's current declarations (synthetic-name). ComfyUI will validate them at submission.",
  ];
  expected["compatibility-exclusions"] = ["Excluding undefined combinations: undefined", "Excluding 3 combinations: synthetic cause"];
  expected["run-settled"] = ["Run ended", "synthetic cause"];
  const actual = messageSamples();
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  for (const [code, messages] of Object.entries(expected)) {
    assert.deepEqual(actual[code], messages, `${code} message`);
    for (const [i, context] of [basic, populated].entries()) {
      const problem = variationProblem(code, context);
      assert.equal(problemText(problem), messages[i] + (problem.action ? ` ${problem.action}` : ""), `${code} full text`);
    }
  }
});

Deno.test("destination conflicts store their statement separately from target and field", function destinationStatement() {
  const problem = variationProblem("destination-value", populated);
  assert.equal(problem.statement, 'value "synthetic-value" is not available on synthetic-destination; 2 available values are declared there.');
  assert.deepEqual(problem.target, populated.target);
  assert.deepEqual(problem.parameter, populated.parameter);
  assert.equal(problem.field, populated.field);
});

Deno.test("a single image field row only shows the statement and action", function singleImageScope() {
  const problem = variationProblem("destination-value", populated);
  const statement = 'value "synthetic-value" is not available on synthetic-destination; 2 available values are declared there.';
  const { text, hint } = problems.problemTextWithin(problem, { parameter: populated.parameter, targets: [populated.target] });
  assert.equal(text, `${statement} ${problem.action}`);
  assert.equal(hint, problemText(problem));
});

Deno.test("full problem text is preserved without a matching row scope or a statement", function globalScope() {
  const problem = variationProblem("destination-value", populated);
  const full = { text: problemText(problem), hint: problemText(problem) };
  assert.deepEqual(problems.problemTextWithin(problem), full);
  assert.deepEqual(problems.problemTextWithin(problem, { parameter: { id: "other" }, targets: [populated.target] }), full);
  const { statement, ...legacy } = problem;
  assert.deepEqual(problems.problemTextWithin(legacy, { parameter: populated.parameter, targets: [populated.target] }), full);
});

Deno.test("a multi-image row counts only distinct images with the displayed statement", function multiImageScope() {
  const target = { id: "one", name: "one.png" };
  const second = { id: "two", name: "two.png" };
  const third = { id: "three", name: "three.png" };
  const parameter = populated.parameter, targets = [target, second, third];
  const issue = variationProblem("destination-value", { ...populated, target });
  const same = variationProblem("destination-value", { ...populated, target: second });
  const different = variationProblem("destination-value", { ...populated, target: third, value: "different model" });
  const single = problems.problemTextWithin(issue, { parameter, targets });
  assert.equal(single.text, `1 of 3 images: ${issue.statement} ${issue.action}`);
  assert.equal(single.hint, problemText(issue));
  const grouped = problems.problemTextWithin(issue, { parameter, targets, problems: [issue, same, same, different] });
  assert.equal(grouped.text, `2 of 3 images: ${issue.statement} ${issue.action}`);
  assert.equal(grouped.hint, `${problemText(issue)}\n${problemText(same)}`);
});

Deno.test("field scope keeps the candidate qualifier, which the row does not show", function qualifierScope() {
  const problem = variationProblem("value-type", populated);
  const { text } = problems.problemTextWithin(problem, { parameter: populated.parameter, targets: [populated.target] });
  assert.equal(text, `candidate 2: ${problem.statement} ${problem.action}`);
});

Deno.test("scoped rows detach optional headings but retain diagnostic facts", function additionalHeadings() {
  for (const [code, prefix] of [["operation", `${populated.phase ?? "preflight"} failed:`],
    ["relative-absent", "Synthetic parameter is absent"], ["deduplicated", `${populated.numbers.selected} selections`],
    ["comparison-reply", `${populated.resource}: comparison reply`]]) {
    const problem = variationProblem(code, populated);
    const { text, hint } = problems.problemTextWithin(problem, { parameter: populated.parameter, targets: [populated.target] });
    assert(text.startsWith(prefix), `${code}: ${text}`);
    assert.equal(hint, problemText(problem));
  }
});

Deno.test("planner and editor identities count once and removed targets do not count", function cohortMembership() {
  const targets = [{ id: "a", host: "fake", filename: "a.png" }, { id: "b", host: "fake", filename: "b.png" }];
  const issue = target => variationProblem("destination-value", { ...populated, target });
  const current = issue({ id: "a", name: "a.png" });
  const planner = issue({ index: 0, source: "fake", name: "a.png" });
  const removed = issue({ id: "gone", index: 1, source: "fake", name: "gone.png" });
  const scope = { parameter: populated.parameter, targets, problems: [current, planner, removed] };
  assert.deepEqual(problems.problemTextWithin(current, scope), { text: `1 of 2 images: ${current.statement} ${current.action}`, hint: problemText(current) });
  assert.deepEqual(problems.problemTextWithin(removed, scope), { text: `${removed.statement} ${removed.action}`, hint: problemText(removed) });
});
