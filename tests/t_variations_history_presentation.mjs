import { assert, assertEquals } from "jsr:@std/assert";
import { historyPresentation } from "../client-solid/features/variations/problem-presentation.js";
import { historyDay, historyKey, fitHistoryChanges } from "../client-solid/features/variations/history-presentation.js";
import { makeHistoryPicker } from "../client-solid/features/variations/history-picker.js";

const now = new Date(2026, 10, 20, 19, 30).getTime();
const entry = (seconds = 20) => ({ id: "saved", createdAt: new Date(2026, 10, 20, 19, 15, seconds).getTime(),
  captureState: "complete", outcome: "submitted", summary: { targets: ["portrait.png", "other.png"], total: 12,
    effects: { confirmed: 12, sent: 12, partial: 0, unknown: 0, unsent: 0 }, parameters: [
      { id: "9.denoise", label: "BasicScheduler #9 · denoise", kind: "numeric", value: "-0.1 to 0.1, step 0.1" },
      { id: "43.image", label: "LoadImage #43 · image", kind: "images", count: 2 },
      { id: "6.text", label: "CLIPTextEncode #6 · text", kind: "texts", value: "a portrait" },
    ] } });
Deno.test("history option and caption share target, changes and unambiguous local time", () => {
  const a = entry(), b = entry(31), option = historyPresentation(a, { now, entries: [a, b] }).option;
  assertEquals(option.day, "Today"); assertEquals(option.target, "portrait.png"); assertEquals(option.extraTargets, 1);
  assert(option.time.includes(":20"), option.time); assertEquals(option.outcome, "12 queued"); assertEquals(option.tone, "quiet");
  assertEquals(option.changes.map(p => [p.label, p.value]), [["denoise", "-0.1 to 0.1 step 0.1"], ["image", "2 images"], ["text", '"a portrait"']]);
  assert(option.caption.includes(option.time)); assert(option.caption.includes("portrait.png"));
  assert(option.name.includes(option.fullTime)); assert(option.name.includes("2 images"));
  assert(!historyPresentation(a, { now, entries: [a] }).option.time.includes(":20"));
});
Deno.test("history date headers retain older years and calendar-day boundaries", () => {
  assertEquals(historyDay(new Date(2025, 9, 11).getTime(), now), "Oct 11, 2025");
  assertEquals(historyDay(new Date(2026, 10, 19, 23, 59).getTime(), now), "Yesterday");
  assertEquals(historyDay(new Date(2026, 10, 18).getTime(), now), "Wed");
});
Deno.test("history option exposes the full saved source label without changing the recall caption", () => {
  const a = entry(), unknown = historyPresentation(a).option;
  assertEquals(unknown.sourceLabel, "Host unknown");
  assert(unknown.name.includes("Host unknown"));
  a.summary.destinationSources = [];
  assertEquals(historyPresentation(a).option.sourceLabel, "Host unknown");
  a.summary.destinationSources = ["acropolis", "historical-render-box-with-a-long-name"];
  const option = historyPresentation(a).option;
  assertEquals(option.sourceLabel, "acropolis, historical-render-box-with-a-long-name");
  assert(option.name.includes(option.sourceLabel));
  assertEquals(option.caption, unknown.caption);
});
Deno.test("history outcomes never present planned work as queued", () => {
  const a = entry();
  for (const [state, effects, text, tone] of [
    ["partial", { confirmed: 6, unknown: 0 }, "6 of 12 queued", "warning"],
    ["rejected", { confirmed: 0, unknown: 0 }, "Not queued", "error"],
    ["uncertain", { confirmed: 0, unknown: 1 }, "Unconfirmed", "warning"],
    ["interrupted", null, "Interrupted", "warning"],
  ]) {
    a.outcome = state; a.summary.effects = effects;
    const p = historyPresentation(a, { now }).option; assertEquals(p.outcome, text); assertEquals(p.tone, tone);
  }
});
Deno.test("duplicate field names gain node identity; other labels remain short", () => {
  const a = entry(); a.summary.parameters.push({ id: "7.text", label: "CLIPTextEncode #7 · text", kind: "texts", value: "other" });
  const changes = historyPresentation(a).option.changes;
  assertEquals(changes[0].label, "denoise"); assertEquals(changes[2].label, "CLIPTextEncode #6 text");
  assertEquals(changes[3].label, "CLIPTextEncode #7 text");
});
Deno.test("history fit reserves whole labels and overflow count; navigation has one active option", () => {
  assertEquals(fitHistoryChanges(130, [80, 30], 45), 2);
  assertEquals(fitHistoryChanges(122, [80, 30], 45), 2);
  assertEquals(fitHistoryChanges(121, [80, 30], 45), 0);
  assertEquals(fitHistoryChanges(180, [65, 65, 65], 50), 1);
  assertEquals(fitHistoryChanges(300, [65, 65, 65], 50), 3);
  assertEquals(historyKey("ArrowDown", 0, 3), { active: 1 });
  assertEquals(historyKey("End", 0, 3), { active: 2 });
  assertEquals(historyKey("Home", 2, 3), { active: 0 });
  assertEquals(historyKey("Enter", 2, 3), { recall: 2 });
  assertEquals(historyKey("Tab", 2, 3), { close: true, tab: true });
});
Deno.test("picker navigation and pending/error presentation retire without writing editor state", async () => {
  let finish, closes = 0, reveals = [], notifications = 0;
  const a = entry(), b = { ...entry(31), id: "second" };
  const picker = makeHistoryPicker({ entries: () => [a, b], selected: () => b,
    recall: () => new Promise(resolve => { finish = resolve; }), close: () => closes++, reveal: index => reveals.push(index), changed: () => notifications++ });
  picker.open(); assertEquals(picker.state().active, 1);
  picker.key("Home"); assertEquals(picker.state().active, 0); assertEquals(reveals, [0]);
  const pending = picker.choose(a.id); assertEquals(picker.state().recalling, a.id);
  finish({ status: "applied" }); await pending; assertEquals(closes, 1); assertEquals(picker.state().recalling, null);
  const late = picker.choose(b.id), before = notifications; picker.dispose(); finish({ status: "applied" }); await late;
  assertEquals(closes, 1); assertEquals(notifications, before);
  const failure = makeHistoryPicker({ entries: () => [a], selected: () => null, recall: () => { throw new Error("unavailable archive"); }, close() {}, reveal() {} });
  await failure.choose(a.id); assertEquals(failure.state().error, "unavailable archive"); assertEquals(failure.state().recalling, null);
});
