import { assertEquals } from "jsr:@std/assert";
import { makeHistoryClient } from "../client-solid/features/variations/history-client.js";
import { VARIATION_TARGET_SLOTS as K } from "../src/features/variations/limits.mjs";
import { makeTargetPool } from "../src/features/variations/target-pool.mjs";
import { makeTargetStream } from "../src/features/variations/target-stream.mjs";

const ticket = { runId: "ordered", targets: Array.from({ length: K + 1 }, (_, index) => ({
  id: `image-${index}`, filename: `${index}.png`, host: "Source", origin: { source: "Source" },
})) };
const prepared = { manifestDigest: "a".repeat(64), targetCount: ticket.targets.length };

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
