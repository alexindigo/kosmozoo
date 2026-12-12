import { assertEquals } from "jsr:@std/assert";
import { closedRunNotice, recordedRunNotice, runStatus, settledRunStatus } from "../client-solid/features/variations/run-status.js";
import { problemText, variationProblem } from "../src/features/variations/problems.mjs";

Deno.test("Run status keeps complete readiness and unchecked guidance in one projection", () => {
  const message = "A long conflict description. ".repeat(40);
  const preview = { status: "conflict", message, uncheckedMessage: "3 recorded inputs are unchecked." };
  const status = runStatus({ preview, result: null, unavailable: "Source is unavailable." });
  assertEquals(status.items.map(item => item.text), ["Source is unavailable.", message, preview.uncheckedMessage]);
  assertEquals(status.fullText, status.items.map(item => item.text).join("\n"));
  assertEquals(status.items.map(item => item.class), ["vz-readiness-error", "vz-readiness-error", "vz-field-help"]);
  assertEquals(status.retry, false);
});

Deno.test("Current failed preview precedes the labelled previous Run without claiming unconfirmed jobs queued", () => {
  const preview = { status: "failed", message: "Old preview", uncheckedMessage: "Old guidance" };
  const result = { submitted: 2, total: 3, ok: false, reason: "One image remains.\nNothing was retried." };
  const status = runStatus({ preview, result });
  assertEquals(status.items, [{ text: "Old preview", class: "vz-readiness-error" }, { text: "2 reported of 3 jobs; complete acceptance is not confirmed.", class: "vz-queued" }, { text: "Previous Run: " + result.reason, class: "vz-error" }]);
  assertEquals(status.fullText, status.items.map(item => item.text).join("\n"));
  assertEquals(status.retry, true, "catalogue Retry remains available even after a blocked Run");
});

Deno.test("Empty and successful Run status preserve their presentation semantics", () => {
  assertEquals(runStatus({ preview: { status: "ready" } }), { items: [], warnings: [], retry: false, fullText: "" });
  const status = runStatus({ preview: { status: "ready" }, result: { ok: true, submitted: 1, total: 1, text: "Closing shortly." } });
  assertEquals(status.items, [{ text: "Queued 1 of 1 jobs", class: "vz-queued vz-ok" }, { text: "Closing shortly.", class: "vz-error vz-neutral" }]);
});

Deno.test("Rejected outcome and its field-scoped cause lead; title retains the full problem", () => {
  const problem = variationProblem("output-budget", { phase: "naming", target: { name: "long-source-name-".repeat(10) + ".png" },
    parameter: { id: "5.filename_prefix", label: "Output name" }, numbers: { limit: 200, bytes: 257 } });
  const scope = "Captured Run result: 0 jobs confirmed.";
  const status = runStatus({ preview: { status: "failed", message: "Current blocker" }, unavailable: "Source unavailable",
    result: { ok: false, outcome: "rejected", submitted: 0, total: 413, problem, reason: `${scope}\n${problemText(problem)}`,
      effectCounts: { sent: 0, confirmed: 0, partial: 0, unknown: 0, unsent: 413 } } });
  assertEquals(status.items.slice(0, 3).map(({ text }) => text), ["Run rejected: 0 of 413 jobs sent",
    `${problem.statement} ${problem.action}`, "Source unavailable"]);
  assertEquals(status.fullText.startsWith(`Run rejected: 0 of 413 jobs sent\n${problemText(problem)}\n`), true);
  assertEquals(status.fullText.includes(scope), true);
  assertEquals(status.retry, true);
});

Deno.test("A partial Run heads with durable sent count, not the fully confirmed count", () => {
  const status = runStatus({ preview: { status: "ready" }, result: { ok: false, outcome: "partial-effects",
    submitted: 1, total: 4, reason: "The backend refused one job.", effectCounts: { sent: 2, confirmed: 1, partial: 0, unknown: 0, unsent: 2 } } });
  assertEquals(status.items[0].text, "Run partially sent: 2 of 4 jobs sent");
});

Deno.test("Recorded settings are one deduplicated ordinary notice ahead of other warnings", () => {
  const make = (destination, names) => variationProblem("destination-recorded", { destination, names,
    severity: "warning", phase: "plan", numbers: { count: names.length } });
  const recorded = [make("fake", ['11 device "cuda"']), make("fake", ['11 device "cuda"', '19 device "cuda"'])];
  const time = variationProblem("time-unavailable", { severity: "warning", numbers: { missing: 1, total: 1 }, names: ["image.png"] });
  const preview = { status: "ready", n: 2 };
  const aggregate = recordedRunNotice(recorded);
  assertEquals(aggregate, problemText(recorded[1]));
  assertEquals(recordedRunNotice([]), "");
  assertEquals(runStatus({ preview, problems: [time, ...recorded] }).items, [
    { text: aggregate, class: "vz-field-help" }, { text: problemText(time), class: "vz-field-help" },
  ]);
});

Deno.test("Durable rejection, acceptance and uncertainty are not inferred from sent count", () => {
  const problem = variationProblem("enqueue-rejected", { target: { name: "long-filename.png" },
    detail: "Backend refused the value", destination: "fake", numbers: { index: 1, total: 1, status: 400 } });
  const effectCounts = { sent: 1, confirmed: 0, partial: 0, unknown: 0, unsent: 0 };
  const result = { savedOutcome: "rejected", total: 1, effectCounts, problem };
  assertEquals(settledRunStatus(result), { heading: "Run rejected: 1 of 1 jobs sent", reason: problem.detail,
    fullReason: problemText(problem), accepted: false });
  assertEquals(settledRunStatus({ ...result, savedOutcome: "submitted", effectCounts: { ...effectCounts, confirmed: 1 } }).heading, "Run accepted: 1 of 1 jobs sent");
  assertEquals(settledRunStatus({ ...result, savedOutcome: "uncertain", effectCounts: { ...effectCounts, unknown: 1 } }).heading,
    "Run acceptance not confirmed: 1 of 1 jobs sent");
  assertEquals(settledRunStatus({ ...result, savedOutcome: "preparing" }), null);
  assertEquals(closedRunNotice("saved-a", null).code, "run-retired");
  assertEquals(closedRunNotice("saved-a", result).message, "Run rejected: 1 of 1 jobs sent. Backend refused the value");
});

Deno.test("Run status precedence: warnings such as no Pexels services never displace the zero-work explanation", async () => {
  const { planPresentation } = await import("../client-solid/features/variations/plan-presentation.js");
  const { variationProblem, problemText } = await import("../src/features/variations/problems.mjs");
  const zero = variationProblem("no-work", { phase: "plan", target: { index: 0, name: "feeds-target.png" }, detail: "No work for this image; choose a different value, image or destination." });
  const preview = planPresentation([{ index: 0, count: 0, problem: zero }], [{ id: "fake:feeds-target.png", filename: "feeds-target.png" }]);
  const warnings = [variationProblem("no-pexels", { severity: "warning", phase: "acquisition" }),
    variationProblem("time-unavailable", { severity: "warning", phase: "metadata", numbers: { missing: 1, total: 1 }, names: ["feeds-target.png"] })];
  const status = runStatus({ preview, result: null, problems: warnings });
  assertEquals(status.items.map(item => item.text), [problemText(zero), ...warnings.map(problemText)]);
  assertEquals(status.items.map(item => item.class), ["vz-readiness-error", "vz-field-help", "vz-field-help"]);
});

Deno.test("Run status precedence: blocking > explanation > progress > warning > ready, in one owner", async () => {
  const { variationProblem, problemText } = await import("../src/features/variations/problems.mjs");
  const blocking = variationProblem("acquisition-retired", { phase: "acquisition", parameter: { id: "11.image", label: "Image" }, resource: "photo.png" });
  const warning = variationProblem("no-pexels", { severity: "warning", phase: "acquisition" });
  const checking = runStatus({ preview: { status: "checking", message: "Checking every image...", uncheckedMessage: "1 recorded input is unchecked." }, result: null, problems: [warning, blocking] });
  assertEquals(checking.items.map(item => item.text), [problemText(blocking), "Checking every image...", "1 recorded input is unchecked.", problemText(warning)]);
  const ready = runStatus({ preview: { status: "ready", n: 4, message: "Estimated from the opening workflow." }, result: null, problems: [warning] });
  assertEquals(ready.items.map(item => item.text), [problemText(warning), "Estimated from the opening workflow."]);
  const tooMany = variationProblem("too-many", { phase: "plan", numbers: { count: 1020 } });
  const mixed = runStatus({ preview: { status: "ready", n: 3 }, result: null, problems: [warning, tooMany, blocking] });
  assertEquals(mixed.items.map(item => item.text), [problemText(blocking), problemText(tooMany), problemText(warning)]);
});
