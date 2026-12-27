import { assertEquals, assertStrictEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { validateSourceSnapshot } from "../client/js/source-events.mjs";
const { createCapabilityFrameGate } = createRequire(import.meta.url)("./e2e/capability-frame-gate.cjs");

function frame(revision, capabilities, epoch = "engine") {
  return { data: JSON.stringify({ epoch, revision, sources: { fake: { capabilities } } }), lastEventId: `${epoch}:${revision}` };
}

Deno.test("capability gate preserves unknown then releases unchanged newer knowledge", () => {
  const gate = createCapabilityFrameGate(), unknown = frame(0, null), known = frame(1, { delete: "trash" });
  assertEquals(JSON.parse(gate.accept(unknown, true).data), { epoch: "engine", revision: 0, sources: { fake: {} } });
  assertEquals(gate.accept(known, true), null);
  assertEquals(gate.release(), known);
  assertEquals(gate.release(), null);
  const next = frame(2, { delete: "hide" });
  assertStrictEquals(gate.accept(next, false), next);
});

Deno.test("capability gate never lets later frames overtake held knowledge", () => {
  const gate = createCapabilityFrameGate();
  gate.accept(frame(2, null), true);
  assertEquals(gate.accept(frame(3, { delete: "trash" }), true), null);
  const latest = frame(4, null);
  assertEquals(gate.accept(latest, true), null);
  assertEquals(gate.release(), latest);
  const restarted = frame(0, null, "restart");
  assertEquals(JSON.parse(gate.accept(restarted, true).data), { epoch: "restart", revision: 0, sources: { fake: {} } });
  const recovered = frame(1, { delete: "trash" }, "restart");
  assertEquals(gate.accept(recovered, true), null);
  assertEquals(gate.release(), recovered);
});

Deno.test("warmed epoch gets an unknown predecessor without consuming the release revision", () => {
  const gate = createCapabilityFrameGate(), known = frame(10, { delete: "trash" });
  const unknown = gate.accept(known, true);
  assertEquals(JSON.parse(unknown.data), { epoch: "engine", revision: 9,
    sources: { fake: {} } });
  assertEquals(unknown.lastEventId, "engine:9");
  assertEquals(gate.accept(frame(11, { delete: "trash" }), true), null);
  assertEquals(gate.release(), frame(11, { delete: "trash" }));
  const restarted = gate.accept(frame(4, { delete: "hide" }, "restart"), true);
  assertEquals(JSON.parse(restarted.data).revision, 3);
  assertEquals(restarted.lastEventId, "restart:3");
  assertEquals(gate.release(), frame(4, { delete: "hide" }, "restart"));
  assertThrows(() => createCapabilityFrameGate().accept(frame(0, {}), true), Error, "predecessor");
});

Deno.test("held membership and newer release both satisfy the production frame protocol", () => {
  const source = { address: "folder:/fixtures", kind: "folder", incarnation: "one", pinned: false, autoRefresh: false,
    sourceVersion: { epoch: "engine", incarnation: "one", attributesRevision: 0 },
    activity: { supported: false, reason: "Local folder" }, arrivals: null, online: true, stale: false,
    capabilities: { list: true, read: true, add: false, rename: false, delete: "unlink",
      subfolders: { supported: false, reason: "Local folder" } } };
  const known = { data: JSON.stringify({ version: 1, epoch: "engine", revision: 10, sources: { folder: source } }), lastEventId: "engine:10" };
  const gate = createCapabilityFrameGate(), unknown = gate.accept(known, true), released = gate.release();
  for (const event of [unknown, released]) {
    const snapshot = validateSourceSnapshot(JSON.parse(event.data), { items: true });
    assertEquals(event.lastEventId, `${snapshot.epoch}:${snapshot.revision}`);
  }
  assertEquals(JSON.parse(unknown.data).revision, 9);
  assertEquals(released, known);
});
