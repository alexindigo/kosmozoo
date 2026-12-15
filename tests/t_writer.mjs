// tests/t_writer.mjs — the serialized JSON writer: per-path ordering,
// coalescing under a write storm (last value wins, renames bounded),
// chain survives a failed write.

import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { SerializedWriter } from "../src/writer.mjs";
import { Settings } from "../src/settings.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const enc = (s) => new TextEncoder().encode(s);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

Deno.test("writer: coalesced callers and repeated flush retain the physical failure", async () => {
  const gate = deferred(), started = deferred();
  const payloads = [];
  const w = new SerializedWriter("/mem/failure", async (_path, bytes) => {
    payloads.push(new TextDecoder().decode(bytes));
    started.resolve();
    await gate.promise;
  });
  const a = w.write(enc("a")), b = w.write(enc("b"));
  assert(a === b, "one pending batch owns one receipt");
  const results = Promise.allSettled([a, b, w.flush()]);
  await started.promise;
  gate.reject(new Error("disk full"));
  assertEquals((await results).map(r => r.status), ["rejected", "rejected", "rejected"]);
  assertEquals(payloads, ["b"]);
  await assertRejects(() => w.flush(), Error, "disk full");
});

Deno.test("writer: queued batches have independent receipts and latest-frontier flush", async () => {
  const firstGate = deferred(), secondGate = deferred(), firstStarted = deferred(), secondStarted = deferred();
  const payloads = [];
  const w = new SerializedWriter("/mem/frontier", async (_path, bytes) => {
    payloads.push(new TextDecoder().decode(bytes));
    if (payloads.length === 1) { firstStarted.resolve(); await firstGate.promise; }
    else { secondStarted.resolve(); await secondGate.promise; }
  });
  await w.flush();
  const first = w.write(enc("first"));
  const failed = assertRejects(() => first, Error, "first failed");
  await firstStarted.promise;
  const second = w.write(enc("second")), third = w.write(enc("third"));
  assert(second === third);
  let acknowledged = false;
  const receipt = second.then(() => { acknowledged = true; });
  let settled = false;
  const frontier = w.flush().then(() => { settled = true; });
  firstGate.reject(new Error("first failed"));
  await secondStarted.promise;
  assertEquals(settled, false);
  assertEquals(acknowledged, false);
  secondGate.resolve();
  await Promise.all([failed, receipt, third, frontier]);
  await w.flush();
  await assertRejects(() => first, Error, "first failed");
  assertEquals(payloads, ["first", "third"]);
});

Deno.test("writer: 50 concurrent writes coalesce — last value wins, ≤2 renames", async () => {
  const path = "/mem/settings.json";
  let renames = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const contents = new Map();
  const slowWrite = async (p, bytes) => {
    if (renames === 0) await gate; // hold the in-flight write open
    renames++;
    contents.set(p, new TextDecoder().decode(bytes));
  };

  const w = new SerializedWriter(path, slowWrite);
  const first = w.write(enc(JSON.stringify({ v: 1 })));
  await Promise.resolve(); // let the first write take its payload and block
  const rest = [];
  for (let i = 2; i <= 50; i++) rest.push(w.write(enc(JSON.stringify({ v: i }))));
  release();
  await Promise.all([first, ...rest]);

  assert(renames <= 2, `expected ≤2 renames for 50 queued writes, got ${renames}`);
  assertEquals(JSON.parse(contents.get(path)), { v: 50 });
});

Deno.test("writer: sequential awaited writes land in order", async () => {
  const order = [];
  const w = new SerializedWriter("/mem/x", async (_p, bytes) => {
    order.push(new TextDecoder().decode(bytes));
  });
  for (let i = 1; i <= 5; i++) await w.write(enc(String(i)));
  assertEquals(order, ["1", "2", "3", "4", "5"]);
});

Deno.test("writer: a failed write rejects its caller, the chain survives", async () => {
  let fail = true;
  const landed = [];
  const w = new SerializedWriter("/mem/y", async (_p, bytes) => {
    if (fail) throw new Error("disk full");
    landed.push(new TextDecoder().decode(bytes));
  });
  await assertRejects(() => w.write(enc("doomed")), Error, "disk full");
  fail = false;
  await w.write(enc("fine"));
  assertEquals(landed, ["fine"]);
});

Deno.test("settings: 50 concurrent set() — file parses, last value wins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-writer-"));
  const s = await Settings.open(dir);
  await Promise.all(
    Array.from({ length: 50 }, (_, i) => s.set("core.race", "k", i)),
  );
  const doc = JSON.parse(await readFile(join(dir, "settings.json"), "utf-8"));
  assertEquals(doc.data["core.race"].k, 49);
  // and a reopened Settings sees the same (nothing half-written)
  const s2 = await Settings.open(dir);
  assertEquals(s2.get("core.race", "k"), 49);
  await rm(dir, { recursive: true });
});
