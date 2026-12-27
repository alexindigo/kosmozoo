import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { makeHistoryClient } from "../client-solid/features/variations/history-client.js";
import { editorRig } from "./helpers/variation-editor.mjs";
import { preparedRun, singleJobHistory } from "./helpers/variation-history-stream.mjs";
import { createRunId } from "../client-solid/features/variations/draft.js";
import { makeVariationRecipe } from "../client-solid/features/variations/recipe.js";
import { makeVariationSession } from "../client-solid/features/variations/session.js";
import { problemText, variationProblem } from "../src/features/variations/problems.mjs";

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

Deno.test("history detail: independent owners reopen mutable receipts, partial errors and recovery", async () => {
  const recipe = { exact: 9007199254740993n };
  let current = { id: "a", recipe, effects: [{ state: "started" }] }, reads = 0;
  const api = { historyDetail: async () => { reads++; return current; },
    historyList: async () => ({ format: 1, items: [{ id: "a" }], nextCursor: null }),
    historyFinish: async () => { current = { ...current, effects: [
      { state: "confirmed", result: { promptId: "accepted-a" } },
      { state: "partial", result: { promptId: "partial-b", nodeErrors: { n: "invalid" } } },
    ] }; } };
  const a = makeHistoryClient({ api }), b = makeHistoryClient({ api });
  const uninterested = b.interest(); await b.refresh();
  assertEquals((await b.detail("a")).effects, [{ state: "started" }]);
  await a.finish("a"); await b.activate();
  const row = b.state().items[0];
  for (let i = 0; i < 3; i++) {
    const result = await b.detail("a"); assertEquals(result, current); assert(result.recipe === recipe);
  }
  current = { ...current, effects: [{ state: "uncertain", reason: "interrupted at restart" }] };
  await b.activate(); assert(b.state().items[0] === row);
  assertEquals(await b.detail("a"), current); assertEquals(reads, 5);
  uninterested(); await Promise.all([a.dispose(), b.dispose()]);
});

for (const rejectOld of [false, true]) for (const changedSummary of [false, true]) {
  Deno.test(`history detail: obsolete ${rejectOld ? "error" : "success"} joins current flight (summary changed=${changedSummary})`, async () => {
    const old = deferred(), fresh = deferred(), entered = deferred(); let reads = 0, revision = 0;
    const owner = makeHistoryClient({ api: {
      historyList: async () => ({ format: 1, items: [{ id: "a", revision }], nextCursor: null }),
      historyDetail: () => { reads++; if (reads === 1) return old.promise; entered.resolve(); return fresh.promise; },
    } });
    await owner.refresh(); const row = owner.state().items[0];
    const first = owner.detail("a"), joined = owner.detail("a"); await Promise.resolve(); assertEquals(reads, 1);
    if (changedSummary) revision++;
    await owner.refresh(); if (!changedSummary) assert(owner.state().items[0] === row);
    const next = owner.detail("a"); await entered.promise;
    if (rejectOld) old.reject(new Error("obsolete error")); else old.resolve({ id: "a", effects: ["started"] });
    // Let obsolete acceptance redirect before another caller joins the held read.
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const alsoNext = owner.detail("a"); assertEquals(reads, 2);
    const current = { id: "a", effects: ["receipt", "node error"], exact: 9007199254740993n };
    fresh.resolve(current);
    for (const result of await Promise.all([first, joined, next, alsoNext])) assert(result === current);
    await owner.detail("a"); assertEquals(reads, 3, "settled detail is never cached");
    await owner.dispose();
  });
}

Deno.test("history detail: stale waiter starts a fresh read after refresh without a second inspector", async () => {
  const old = deferred(); let reads = 0;
  const current = { id: "a", effects: ["unknown"] };
  const owner = makeHistoryClient({ api: { historyDetail: () => ++reads === 1 ? old.promise : current,
    historyList: async () => ({ format: 1, items: [{ id: "a" }], nextCursor: null }) } });
  const pending = owner.detail("a"); await owner.refresh(); old.resolve({ id: "a", effects: ["started"] });
  assertEquals(await pending, current); assertEquals(reads, 2); await owner.dispose();
});

for (const rejected of [false, true]) Deno.test(`history detail: obsolete reply after newer settlement reacquires (${rejected})`, async () => {
  const old = deferred(); let reads = 0;
  const current = { id: "a", effects: [{ state: "uncertain" }] };
  const owner = makeHistoryClient({ api: { historyDetail: () => ++reads === 1 ? old.promise : current,
    historyList: async () => ({ format: 1, items: [{ id: "a" }], nextCursor: null }) } });
  const pending = owner.detail("a"); await owner.refresh();
  assertEquals(await owner.detail("a"), current);
  if (rejected) old.reject(new Error("old error")); else old.resolve({ id: "a", effects: ["started"] });
  assertEquals(await pending, current); assertEquals(reads, 3); await owner.dispose();
});

Deno.test("history detail: rejected list observation leaves the current flight valid", async () => {
  const gate = deferred(); let reads = 0;
  const owner = makeHistoryClient({ api: { historyDetail: () => { reads++; return gate.promise; },
    historyList: async () => ({ format: 2, items: [], nextCursor: null }) } });
  const first = owner.detail("a"); await owner.refresh(); const second = owner.detail("a");
  const current = { id: "a", effects: ["receipt"] }; gate.resolve(current);
  assertEquals(await first, current); assertEquals(await second, current); assertEquals(reads, 1);
  assert(owner.state().error.includes("Unsupported history response")); await owner.dispose();
});

for (const retire of ["remove", "dispose"]) for (const rejected of [false, true]) {
  Deno.test(`history detail: ${retire} fences pending ${rejected ? "error" : "success"}`, async () => {
    const gate = deferred(); let reads = 0;
    const owner = makeHistoryClient({ api: { historyDetail: () => { reads++; return gate.promise; }, historyRemove: async () => {} } });
    const pending = owner.detail("a"), observed = assertRejects(() => pending, Error, "History entry unavailable");
    await owner[retire]("a");
    if (rejected) gate.reject(new Error("obsolete transport")); else gate.resolve({ id: "a" });
    await observed; await assertRejects(() => owner.detail("a"), Error, "History entry unavailable");
    assertEquals(reads, 1); await owner.dispose();
  });
}

Deno.test("history detail: own finish invalidates even if list refresh fails; pagination does not", async () => {
  const gate = deferred(); let reads = 0, failList = false;
  const owner = makeHistoryClient({ api: {
    historyList: async before => { if (failList) throw new Error("offline"); return { format: 1, items: [{ id: before ? "b" : "a" }], nextCursor: before ? null : "next" }; },
    historyDetail: () => ++reads === 1 ? gate.promise : { id: "a", effects: ["finished"] }, historyFinish: async () => ({}),
  } });
  await owner.refresh(); const first = owner.detail("a"); await owner.more(); const joined = owner.detail("a");
  assertEquals(reads, 1); failList = true; await owner.finish("a"); gate.resolve({ id: "a", effects: ["started"] });
  assertEquals(await first, { id: "a", effects: ["finished"] }); assertEquals(await joined, await first);
  assertEquals(reads, 2); await owner.dispose();
});

Deno.test("history detail: current errors retain inspect context and the next read retries", async () => {
  let reads = 0;
  const owner = makeHistoryClient({ api: { historyDetail: () => { if (++reads === 1) throw new Error("offline"); return { id: "a" }; } } });
  const error = await assertRejects(() => owner.detail("a"));
  assertEquals(error.problem.code, "history-open"); assertEquals(error.problem.operation, "inspect");
  assertEquals(await owner.detail("a"), { id: "a" }); assertEquals(reads, 2); await owner.dispose();
});

for (const permanent of [false, true]) Deno.test(`history disposal: admitted late opens drain bounded serial cleanup (${permanent})`, async () => {
  const gate = deferred(), entered = deferred(), finish = deferred(); let calls = 0, settled = false;
  const record = { id: "a", leaseId: "late" };
  const owner = makeHistoryClient({ api: { historyOpen: () => gate.promise, historyRelease: async () => {
    calls++; if (calls === 1) { entered.resolve(); await finish.promise; throw new Error("offline"); }
    if (permanent) throw new Error("still offline");
  } } });
  const opened = owner.open("a"), rejected = assertRejects(() => opened, Error, "unavailable");
  const drain = owner.dispose(); assert(drain === owner.dispose()); drain.then(() => { settled = true; });
  await Promise.resolve(); assertEquals(settled, false);
  gate.resolve(record); await entered.promise; assertEquals(settled, false); finish.resolve();
  const results = await drain; await rejected;
  assertEquals(calls, 2); assertEquals(results.map(r => r.status), [permanent ? "rejected" : "fulfilled"]);
  assertEquals(!!owner.retained("a", "late"), permanent);
  if (permanent) assertEquals(owner.state().cleanupProblem?.code, "history-cleanup");
  else { await owner.release(record); assertEquals(calls, 2, "acknowledged lease cannot be re-enrolled"); }
});
Deno.test("history disposal: multiple acquisitions, POST rejection, joined release and a later retry pass", async () => {
  const gates = [deferred(), deferred(), deferred()], deleting = deferred(); let next = 0, calls = 0, fail = true;
  const owner = makeHistoryClient({ api: { historyOpen: () => gates[next++].promise,
    historyRelease: async () => { calls++; await deleting.promise; if (fail) throw new Error("offline"); } } });
  const opens = gates.map(() => owner.open("a")), observed = opens.map(p => assertRejects(() => p));
  const drain = owner.dispose(); assert(drain === owner.dispose());
  gates[1].resolve({ id: "a", leaseId: "second" }); gates[2].reject(new Error("POST failed"));
  gates[0].resolve({ id: "a", leaseId: "first" }); deleting.resolve();
  assertEquals((await drain).map(r => r.status), ["rejected", "rejected"]); await Promise.all(observed);
  assertEquals(calls, 4); fail = false;
  const retry = owner.dispose(); assert(retry === owner.dispose()); await retry; assertEquals(calls, 6);
  assertEquals(owner.retained("a", "first"), null); assertEquals(owner.retained("a", "second"), null);
});
Deno.test("history disposal: a failed admitted POST preserves its public transport error", async () => {
  const gate = deferred(); const owner = makeHistoryClient({ api: { historyOpen: () => gate.promise } });
  const opened = owner.open("a"), rejected = assertRejects(() => opened, Error, "POST transport");
  const drain = owner.dispose(); gate.reject(new Error("POST transport")); await rejected;
  assertEquals(await drain, []);
});
Deno.test("history disposal: release, activation and disposal join one in-flight DELETE", async () => {
  const gate = deferred(), entered = deferred(), record = { id: "a", leaseId: "joined" }; let calls = 0;
  const owner = makeHistoryClient({ api: { historyOpen: () => record, historyRelease: async () => {
    calls++; if (calls === 1) { entered.resolve(); await gate.promise; throw new Error("retry"); }
  } } });
  await owner.open("a"); const released = owner.release(record), observed = assertRejects(() => released);
  await entered.promise; const activation = owner.activate(), drain = owner.dispose(); assert(drain === owner.dispose());
  assertEquals(calls, 1); gate.resolve(); await Promise.all([observed, activation, drain]);
  assertEquals(calls, 2); await owner.release(record); assertEquals(calls, 2);
});
Deno.test("history disposal: each retired open owns only its own cleanup error", async () => {
  const gates = [deferred(), deferred()]; let next = 0;
  const problem = new Error("bad lease");
  const owner = makeHistoryClient({ api: { historyOpen: () => gates[next++].promise,
    historyRelease: (_id, key) => key === "bad" ? Promise.reject(problem) : Promise.resolve() } });
  const opens = [owner.open("a"), owner.open("a")];
  const errors = opens.map(p => p.catch(error => error)); const drain = owner.dispose();
  gates[0].resolve({ id: "a", leaseId: "bad" }); gates[1].resolve({ id: "a", leaseId: "good" });
  await drain; const [bad, good] = await Promise.all(errors);
  assert(bad.cause === problem); assertEquals(good.cause, undefined);
});
Deno.test("history deletion: late detail is fenced and the late opened lease joins disposal retry", async () => {
  const open = deferred(), detail = deferred(); let calls = 0;
  const owner = makeHistoryClient({ api: { historyOpen: () => open.promise, historyDetail: () => detail.promise,
    historyRemove: async () => {}, historyRelease: async () => { if (++calls === 1) throw new Error("offline"); } } });
  const opening = owner.open("a"), reading = owner.detail("a");
  const rejectedOpen = assertRejects(() => opening, Error, "unavailable"), rejectedDetail = assertRejects(() => reading, Error, "unavailable");
  await owner.remove("a"); open.resolve({ id: "a", leaseId: "deleted" }); detail.resolve({ id: "a" });
  await Promise.all([rejectedOpen, rejectedDetail]); assert(owner.retained("a", "deleted"));
  await owner.dispose(); assertEquals(calls, 2); assertEquals(owner.retained("a", "deleted"), null);
});

Deno.test("history client: failed releases remain owned, coalesce and retry at disposal", async () => {
  const record = { id: "a", leaseId: "owned" }; let fail = true, calls = 0;
  const owner = makeHistoryClient({ api: { historyOpen: async () => record,
    historyRelease: async () => { calls++; if (fail) throw new Error("offline"); } } });
  await owner.open("a");
  await assertRejects(() => owner.release(record), Error, "offline");
  assert(owner.retained("a", "owned"), "failed release cannot forget the lease");
  fail = false; await owner.dispose();
  assertEquals(calls, 2); assertEquals(owner.retained("a", "owned"), null);
});

Deno.test("history cleanup: one warning from the first failure until the last affected lease is acknowledged", async () => {
  const gates = [deferred(), deferred()], fail = new Set(["lease-a", "lease-b"]), attempts = [], transitions = [], otherNotices = [];
  const cleanup = variationProblem("history-cleanup", { severity: "warning", phase: "cleanup" });
  const owner = makeHistoryClient({ api: {
    historyOpen: async id => ({ id, leaseId: `lease-${id}` }),
    async historyRelease(_id, leaseId) {
      attempts.push(leaseId);
      if (attempts.length <= 2) await gates[attempts.length - 1].promise;
      if (fail.has(leaseId)) throw new Error(`HTTP 503 ${leaseId}`);
    },
  }, notifyProblem: problem => otherNotices.push(problem), notifyCleanup: problem => transitions.push(problem) });
  const [a, b, active] = await Promise.all([owner.open("a"), owner.open("b"), owner.open("active")]);
  const releasing = [owner.release(a), owner.release(b)].map(p => assertRejects(() => p, Error, "HTTP 503"));
  assertEquals(owner.state().cleanupProblem, null, "in-flight first attempts do not warn");
  assertEquals(transitions, []);
  gates[0].resolve(); await releasing[0];
  assertEquals(problemText(owner.state().cleanupProblem), "Cleanup couldn't be confirmed. Kosmozoo will retry automatically. Your jobs are unaffected.");
  assertEquals(transitions, [cleanup]);
  gates[1].resolve(); await releasing[1];
  const unrelated = variationProblem("run-retired"); owner.notice("other", unrelated);
  assertEquals(owner.state().problems, [unrelated]); assertEquals(otherNotices, [unrelated]);
  fail.delete("lease-a"); await owner.activate();
  assertEquals(owner.retained(a.id, a.leaseId), null);
  assertEquals(owner.state().cleanupProblem, cleanup); assertEquals(transitions, [cleanup]);
  fail.clear(); await owner.retryCleanup();
  assertEquals(owner.state().cleanupProblem, null); assertEquals(transitions, [cleanup, null]);
  assertEquals(attempts, [a.leaseId, b.leaseId, a.leaseId, b.leaseId, b.leaseId]);
  assertEquals(owner.state().problems, [unrelated]); assertEquals(owner.retained(active.id, active.leaseId), active);
  await owner.dispose();
});

Deno.test("history cleanup: each Run captures once without waiting for a failed or held retry", async () => {
  const failed = deferred(), failureSettled = deferred(), confirmed = deferred();
  const leases = [], begun = [], prepared = [], notices = [];
  let observingFailure = false;
  const owner = makeHistoryClient({ api: {
    historyOpen: id => ({ id, leaseId: `lease-${id}` }),
    historyRelease(_id, leaseId) {
      leases.push(leaseId);
      if (leases.length === 1) throw new Error("offline");
      return leases.length === 2 ? failed.promise : confirmed.promise;
    },
    historyBegin: ({ runId }) => { begun.push(runId); },
    historyPrepare: runId => { prepared.push(runId); return preparedRun(runId, 1, 1); },
  }, changed() { if (observingFailure) failureSettled.resolve(); }, notifyCleanup(problem) { notices.push(problem?.code ?? null); } });
  const pending = await owner.open("pending"), active = await owner.open("active");
  await assertRejects(() => owner.release(pending), Error, "offline");
  const snapshot = makeVariationRecipe().capture(), targets = [{ id: "fake:image.png", host: "fake", filename: "image.png" }];
  const capture = () => {
    const runId = createRunId();
    return [runId, owner.capture({ runId, snapshot, targets }, new Map(), () => {})];
  };
  const [firstId, first] = capture();
  await Promise.resolve();
  assertEquals(leases, [pending.leaseId, pending.leaseId], "capture starts the background retry");
  assertEquals(await first, preparedRun(firstId, 1, 1), "capture finishes while cleanup is still held");
  observingFailure = true;
  failed.reject(new Error("still offline"));
  await failureSettled.promise;
  assertEquals(notices, ["history-cleanup"], "failed retry keeps the same warning");

  const [nextId, next] = capture();
  assertEquals(await next, preparedRun(nextId, 1, 1));
  assertEquals(leases, Array(3).fill(pending.leaseId), "no duplicate retries or active lease release");
  assertEquals(owner.state().cleanupProblem?.code, "history-cleanup");
  const joined = owner.activate();
  confirmed.resolve(); assertEquals((await joined).map(result => result.status), ["fulfilled"]);
  assertEquals(leases, Array(3).fill(pending.leaseId), "focus joins the pending Run retry");
  assertEquals(notices, ["history-cleanup", null]);
  assertEquals(owner.retained(pending.id, pending.leaseId), null);
  assertEquals(owner.retained(active.id, active.leaseId), active);
  assertEquals(begun, [firstId, nextId]); assertEquals(prepared, begun);
  await owner.dispose();
});

Deno.test("history opening: Store composition containers never alias the exact-JSON leased read model", async () => {
  const record = { id: createRunId(), leaseId: createRunId(), targets: [{ id: "fake:a.png", host: "fake", filename: "a.png", origin: { source: "fake" }, context: { graphHash: "a".repeat(64) }, historyRef: { runId: "saved" }, unavailable: null }] };
  let opening = { open: false };
  const broker = makeVariationSession({ read: () => opening, write(value) { opening = value; value.images[0].context[Symbol("proxy")] = true; } });
  assertEquals((await broker.openHistory(record)).status, "applied");
  assertEquals(Object.getOwnPropertySymbols(record.targets[0].context), []);
  assert(opening.images[0].context !== record.targets[0].context);
});
Deno.test("history opening: a completed read cannot replace a newer opening or closed A-B-A lifetime", async () => {
  let opening = { open: false, session: null };
  const broker = makeVariationSession({ read: () => opening, write: value => { opening = value; } });
  const ticket = broker.captureOpening();
  const record = { id: createRunId(), leaseId: createRunId(), targets: [{ id: "fake:saved.png", host: "fake", filename: "saved.png" }] };
  await broker.open([{ id: "fake:newer.png", host: "fake", filename: "newer.png" }]);
  broker.register(opening.session, { requestLeave: request => Promise.resolve(request.permit()) });
  assertEquals((await broker.openHistory(record, ticket)).status, "stale");
  assertEquals(opening.images[0].filename, "newer.png");
  await broker.close();
  assertEquals((await broker.openHistory(record, ticket)).status, "stale");
  assertEquals(opening.open, false);
});

Deno.test("history client: reads coalesce, deletion fences late list results and failed deletion preserves row", async () => {
  let resolve, reads = 0, rejected = false;
  const api = { historyList: () => { reads++; return new Promise(r => { resolve = r; }); }, historyRemove: () => rejected ? Promise.reject(new Error("disk failed")) : Promise.resolve() };
  const owner = makeHistoryClient({ api });
  const first = owner.refresh(), second = owner.refresh(); assert(first === second);
  await Promise.resolve(); resolve({ format: 1, items: [{ id: "a" }, { id: "b" }], nextCursor: null }); await first;
  assertEquals(reads, 1);
  const retained = owner.state().items[1];
  const fresh = owner.refresh(); await Promise.resolve(); resolve({ format: 1, items: [{ id: "a" }, { id: "b" }], nextCursor: null }); await fresh;
  assert(owner.state().items[1] === retained, "unchanged rows retain native action and preview owners across refresh");
  const late = owner.refresh(); await Promise.resolve(); await owner.remove("a");
  resolve({ format: 1, items: [{ id: "a" }, { id: "b" }], nextCursor: null }); await late;
  assertEquals(owner.state().items, [{ id: "b" }]);
  rejected = true; const failure = await assertRejects(() => owner.remove("b")); assertEquals(failure.problem.code, "history-delete");
  assertEquals(owner.state().items, [{ id: "b" }]); assert(owner.state().error.includes("Could not delete saved Run b: disk failed"));
  owner.dispose();
});
Deno.test("history Run: initial immutable capture precedes waits and invalid input remains captured without dispatch", async () => {
  let captured, saved = 0, planned = 0;
  const rig = editorRig({ history: { capture(ticket) { captured = ticket; saved++; throw new Error("invalid saved raw value"); }, plans() { planned++; }, finish() {} } });
  rig.editor.setEnabled("n.denoise", true); rig.editor.edit("numeric", "n.denoise", "value", "1e");
  const file = new File(["identity"], "identity.png"); rig.editor.addImages("image.image", [{ kind: "upload", name: file.name, file }]);
  const running = rig.editor.run(); rig.editor.edit("numeric", "n.denoise", "value", "newer");
  await running;
  assertEquals(saved, 1); assertEquals(planned, 0); assertEquals(rig.requests.length, 0);
  assertEquals(captured.snapshot.numeric["n.denoise"].values.value, "1e");
  assert(captured.snapshot.images["image.image"].values.items[1].file === file);
  assertEquals(rig.editor.rows("numeric")["n.denoise"].value, "newer"); rig.editor.dispose();
});
Deno.test("history client: pagination/error recovery and retired late-open leases are owned", async () => {
  let failure = true, resolveOpen, released = [];
  const api = { historyList: before => failure ? Promise.reject(new Error("offline")) : Promise.resolve({ format: 1,
    items: before ? [{ id: "b" }] : [{ id: "a" }], nextCursor: before ? null : "next" }),
    historyOpen: () => new Promise(resolve => { resolveOpen = resolve; }), historyRelease: async (id, leaseId) => { released.push([id, leaseId]); } };
  const owner = makeHistoryClient({ api });
  await owner.refresh(); assertEquals(owner.state().error, "Could not load first-page saved Runs: offline. Previously loaded entries remain. Retry loading history; this does not rerun jobs."); assertEquals(owner.state().pending, false);
  failure = false; await owner.refresh(); await owner.more();
  assertEquals(owner.state().items, [{ id: "a" }, { id: "b" }]); assertEquals(owner.state().more, false);
  const pending = owner.open("a"); owner.dispose(); resolveOpen({ id: "a", leaseId: "late" });
  await assertRejects(() => pending, Error, "unavailable"); assertEquals(released, [["a", "late"]]);
});
Deno.test("history proof: the unchanged v2 acknowledgement is insufficient without the engine manifest binding", async () => {
  for (const bound of [true, false]) {
    const history = singleJobHistory({ proofHeader: header => bound ? header : { ...header, manifestDigest: undefined } });
    const rig = editorRig({ history });
    rig.editor.setEnabled("n.denoise", true);
    const result = await rig.editor.run();
    assertEquals(result.submitted, 1, "the journal confirms effects regardless of proof verification");
    assertEquals(result.adopted, bound); assertEquals(rig.editor.dirty(), !bound);
    rig.editor.dispose(); await history.dispose();
  }
});
Deno.test("run end: the outcome appears together with the end of running, after the saved run is finished", async () => {
  for (const failing of [false, true]) {
    const entered = deferred(), gate = deferred();
    const history = singleJobHistory({ beforeFinish() { entered.resolve(); return gate.promise; } });
    const rig = editorRig({ history });
    rig.editor.setEnabled("n.denoise", true);
    const running = rig.editor.run();
    await entered.promise;
    assertEquals([rig.editor.result(), rig.editor.running()], [null, true], "no outcome while the run is still finishing");
    assertEquals(rig.timers.filter(timer => timer.active && timer.ms === 3000).length, 0, "no automatic close before the run has ended");
    if (failing) gate.reject(new Error("offline")); else gate.resolve();
    await running;
    assertEquals(rig.editor.running(), false);
    assert(rig.editor.result().text.startsWith("submitted 1/1"), rig.editor.result().text);
    assertEquals(rig.editor.result().text.includes("Could not save the final history status"), failing);
    // The result line shows `reason` when present; a history failure must be visible there too.
    assertEquals((rig.editor.result().reason || "").includes("Could not save the final history status"), failing);
    assertEquals(rig.timers.filter(timer => timer.active).length, failing ? 0 : 1, "the automatic close starts once the run has fully ended, never over a history error");
    rig.editor.dispose(); await history.dispose();
  }
});
Deno.test("run end: a run with failures never starts the automatic close, even with no edits since an accepted run", async () => {
  let fail = false;
  const history = singleJobHistory({ beforeRun: () => fail ? variationProblem("enqueue-rejected", { detail: "ComfyUI 404: not found" }) : null });
  const rig = editorRig({ history });
  rig.editor.setEnabled("n.denoise", true);
  assertEquals((await rig.editor.run()).adopted, true);
  assertEquals(rig.timers.filter(timer => timer.active).length, 1);
  // An adopted saved Run removes its targets. An explicit Run-on choice
  // restores that cohort without changing the accepted recipe revision.
  assert(rig.editor.setDestination(rig.context.origin));
  rig.editor.installCatalogue({ ...rig.catalogue, destination: { origin: rig.context.origin, missing: [], conflicts: {} } });
  assertEquals(rig.editor.dirty(), false);
  fail = true;
  assertEquals((await rig.editor.run()).status, "failed");
  assert(rig.editor.result().text.includes("ComfyUI 404"), rig.editor.result().text);
  assertEquals(rig.timers.filter(timer => timer.active).length, 0, "the failure stays on screen");
  rig.editor.dispose(); await history.dispose();
});
