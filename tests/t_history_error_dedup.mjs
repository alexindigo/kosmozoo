import { assertEquals } from "jsr:@std/assert";
import * as history from "../src/features/variations/history.mjs";
import { historyPresentation } from "../client-solid/features/variations/problem-presentation.js";
import { variationProblem } from "../src/features/variations/problems.mjs";

Deno.test("saved Run errors remove only whole represented problems and preserve independent failures", () => {
  const recorded = [{ message: "A could not be read" }];
  assertEquals(history.remainingRunError("A could not be read", recorded), null);
  assertEquals(history.remainingRunError("A could not be read\nB reply was lost", recorded), "B reply was lost");
  assertEquals(history.remainingRunError("B reply was lost\nA could not be read\nB reply was lost", recorded), "B reply was lost");
  assertEquals(history.remainingRunError("A could not be read; B reply was lost", recorded), "A could not be read; B reply was lost");
  assertEquals(history.remainingRunError(null, recorded), null);
  assertEquals(history.remainingRunError("", recorded), null);
  assertEquals(history.remainingRunError("single failure", []), "single failure");
  assertEquals(history.remainingRunError("failure\nwith detail", [{ message: "failure\nwith detail" }]), null);
  const wrapped = text => `Captured Run result: 0 jobs confirmed. ${text} Keep editing and inspect saved effects.`;
  assertEquals(history.remainingRunError(wrapped(recorded[0].message), recorded), null);
  assertEquals(history.remainingRunError(wrapped(`${recorded[0].message}\nB reply was lost`), recorded), "B reply was lost");
});

Deno.test("saved presentation preserves independent aggregate failures beside structured causes", () => {
  const cause = variationProblem("history-resource", { phase: "preparation", resource: "picked.png", detail: "missing archive" });
  for (const error of [`${cause.message}\nB reply was lost`, `${cause.message}; B reply was lost`]) {
    const aggregate = variationProblem("operation", { phase: "saved Run", detail: error });
    for (const problems of [[cause], [cause, aggregate]]) {
      const rendered = historyPresentation({ id: "saved", createdAt: Date.now(), summary: { problems, error } });
      assertEquals(rendered.text.includes("B reply was lost"), true);
      assertEquals(rendered.problems.length, 2);
    }
  }
});

for (const fields of [{}, { error: null }, { error: "" }]) {
  Deno.test(`saved presentation retains all structured problems with error ${JSON.stringify(fields)}`, () => {
    for (const detail of [{}, { detail: null }, { detail: "" }]) {
      const problems = [
        variationProblem("operation", { phase: "saved Run", detail: "independent failure" }),
        { ...variationProblem("no-work", { phase: "preparation" }), ...detail },
      ];
      const rendered = historyPresentation({ id: "saved", createdAt: Date.now(), summary: { ...fields, problems } });
      assertEquals(rendered.problems, problems);
      for (const problem of problems) assertEquals(rendered.text.includes(problem.message), true);
      assertEquals(history.remainingRunError(fields.error, problems), null);
    }
  });
}
