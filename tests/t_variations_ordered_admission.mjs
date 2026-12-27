import { assertEquals, assertThrows } from "jsr:@std/assert";
import { makeHistoryClient } from "../client-solid/features/variations/history-client.js";
import { VARIATION_TARGET_SLOTS as K } from "../src/features/variations/limits.mjs";
import { makeTargetPool } from "../src/features/variations/target-pool.mjs";
import { makeTargetStream } from "../src/features/variations/target-stream.mjs";

const ticket = { runId: "ordered", targets: Array.from({ length: K + 1 }, (_, index) => ({
  id: `image-${index}`, filename: `${index}.png`, host: "Source", origin: { source: "Source" },
})) };
const prepared = { manifestDigest: "a".repeat(64), targetCount: ticket.targets.length };

async function beforeDeadline(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 500);
    })]);
  } finally { clearTimeout(timer); }
}

Deno.test("ordered admission deadline: a prepared stream with no requests expires without replay", async () => {
  const expired = Promise.withResolvers(), released = Promise.withResolvers();
  const reason = new Error("stream deadline expired");
  const stream = makeTargetStream([0, 1], makeTargetPool(), undefined, () => new Error("closed"), released.resolve, {
    idleMs: 20,
    onExpire(next, indices) { expired.resolve([next, indices]); return reason; },
  });
  try {
    assertEquals(await beforeDeadline(expired.promise, "prepared stream did not expire"), [0, [0, 1]]);
    await beforeDeadline(released.promise, "expired stream was retained");
    assertThrows(() => stream.run(0, () => { throw new Error("replayed"); }), Error, reason.message);
  } finally { await stream.drain(); }
});

Deno.test("ordered admission deadline: a gap releases the parked request while the admitted target completes", async () => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers(), released = Promise.withResolvers();
  const evidence = [], ran = [], reason = new Error("predecessor absent at deadline");
  const stream = makeTargetStream([0, 1, 2], makeTargetPool(), undefined, () => new Error("closed"), released.resolve, {
    idleMs: 20,
    onExpire(next, indices) { evidence.push([next, indices]); return reason; },
  });
  const active = stream.run(0, async (beforeSends, sent) => {
    await beforeSends;
    ran.push(0);
    entered.resolve();
    await complete.promise;
    sent();
    return "confirmed";
  });
  const parked = stream.run(2, () => ran.push(2)).then(value => ({ value }), error => ({ error }));
  try {
    await beforeDeadline(entered.promise, "target did not reach send lane");
    const result = await beforeDeadline(parked, "later target was still parked after missing predecessor deadline");
    assertEquals(result.error, reason);
    assertEquals(evidence, [[1, [1, 2]]]);
    assertThrows(() => stream.run(1, () => ran.push(1)), Error, reason.message);
    complete.resolve();
    assertEquals(await beforeDeadline(active, "admitted target did not settle"), "confirmed");
    await beforeDeadline(released.promise, "expired stream was retained after settlement");
    assertEquals(ran, [0]);
  } finally { complete.resolve(); await stream.drain(); await parked; }
});

for (const first of ["transport lost", "malformed success", "known zero"]) Deno.test(`ordered admission: ${first}`, async () => {
  const excluded = first === "known zero", indices = ticket.targets.map((_, index) => index).slice(excluded ? 1 : 0);
  const server = makeTargetStream(indices, makeTargetPool(), undefined, () => new Error("run fenced"), () => {});
  const requests = [], admitted = [], finishes = [];
  const owner = makeHistoryClient({ api: { async historyRun(id, index, { manifestDigest }) {
    requests.push(index);
    if (!index) {
      if (excluded) throw Object.assign(new Error("zero jobs"), { status: 409, problem: { code: "history-admission", state: "not-admitted" } });
      if (first === "transport lost") throw new TypeError("connection dropped before admission");
      return { id }; // A nominal HTTP success without a bound target receipt.
    }
    return await server.run(index, (_beforeSends, sent) => {
      admitted.push(index); sent();
      return { id, targetIndex: index, manifestDigest, requestId: `request-${index}`, state: "rejected",
        effectCounts: { sent: 0, confirmed: 0, partial: 0, unknown: 0, unsent: 1 }, planHash: null };
    });
  } } });
  let deadline;
  const run = owner.stream(ticket, prepared, new Map(), () => false, async message => {
    finishes.push(message); await server.drain();
  });
  try {
    const outcomes = await Promise.race([run, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("ordered requests still parked; finish was not called")), 250);
    })]);
    assertEquals(requests, excluded ? [0, ...indices] : indices.slice(0, K));
    assertEquals(admitted, excluded ? indices : []);
    assertEquals(finishes.length, excluded ? 0 : 1);
    assertEquals(outcomes[0].uncertain, !excluded);
    assertEquals(outcomes.length, excluded ? K + 1 : K);
  } finally { clearTimeout(deadline); await server.drain(); await run; }
});
