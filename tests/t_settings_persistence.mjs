import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "../src/settings.mjs";
import { SerializedWriter } from "../src/writer.mjs";
import { atomicWrite } from "../src/state.mjs";
import { makeRouter } from "../src/routes.mjs";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), "kz-settings-persistence-"));
  const writes = [], waiting = [];
  const writer = new SerializedWriter(join(dir, "settings.json"), async (path, bytes) => {
    const gate = deferred();
    writes.push({ doc: JSON.parse(new TextDecoder().decode(bytes)), gate });
    waiting.shift()?.resolve(writes.at(-1));
    await gate.promise;
    await atomicWrite(path, bytes);
  });
  function nextWrite() {
    const ready = deferred();
    waiting.push(ready);
    return ready.promise;
  }
  try {
    const settings = await Settings.open(dir, { writer });
    await run({ dir, settings, writes, nextWrite });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

Deno.test("settings: failed coalesced mutations never publish; queued recovery starts from durable state", async () => {
  await fixture(async ({ dir, settings: s, writes, nextWrite }) => {
    let started = nextWrite();
    const seed = s.set("core.keep", "value", 1);
    (await started).gate.resolve();
    await seed;
    started = nextWrite();
    const a = s.patch("core.keep", { value: 2, failed: true });
    const b = s.update(data => { data.other = { failed: true }; });
    const failedFlush = s.flush();
    const failures = Promise.allSettled([a, b, failedFlush]);
    const failedWrite = await started;
    assertEquals(s.getNs("core.keep"), { value: 1 });
    assertEquals(s.getNs("other"), {});
    started = nextWrite();
    const c = s.set("core.keep", "later", 3);
    const d = s.patch("other", { kept: 4 });
    const acknowledged = [];
    const receipts = [c.then(() => acknowledged.push("c")), d.then(() => acknowledged.push("d"))];
    let settled = false;
    const frontier = s.flush().then(() => { settled = true; });
    failedWrite.gate.reject(new Error("disk full"));
    const recovery = await started;
    assertEquals((await failures).map(r => r.status), ["rejected", "rejected", "rejected"]);
    assertEquals(settled, false);
    assertEquals(acknowledged, []);
    assertEquals(s.getNs("core.keep"), { value: 1 });
    assertEquals(recovery.doc.data, { "core.keep": { value: 1, later: 3 }, other: { kept: 4 } });
    recovery.gate.resolve();
    await Promise.all([...receipts, frontier]);
    assertEquals(acknowledged.sort(), ["c", "d"]);
    await s.flush();
    const reopened = await Settings.open(dir);
    assertEquals(reopened.getNs("core.keep"), { value: 1, later: 3 });
    assertEquals(reopened.getNs("other"), { kept: 4 });
    assertEquals(writes.length, 3);
  });
});

Deno.test("settings: isolated operations reject throwing/encoding failures and snapshot caller values", async () => {
  await fixture(async ({ dir, settings: s, nextWrite }) => {
    const started = nextWrite();
    const value = { nested: [1] };
    const good = s.set("core.test", "value", value);
    value.nested.push(2);
    const throwing = s.update(data => { data.leaked = { x: true }; throw new Error("mutator failed"); });
    const cyclic = s.update(data => { data.cycle = data; });
    const failures = Promise.allSettled([throwing, cyclic]);
    let retained;
    const update = s.update(data => { retained = data; data.updated = { x: 3 }; });
    const write = await started;
    retained.updated.x = 999;
    assertEquals(write.doc.data, { "core.test": { value: { nested: [1] } }, updated: { x: 3 } });
    assertEquals((await failures).map(r => r.status), ["rejected", "rejected"]);
    write.gate.resolve();
    await Promise.all([good, update, s.flush()]);
    retained.updated.x = 888;
    const read = s.getNs("core.test");
    read.value.nested.push(9);
    const field = s.get("core.test", "value");
    field.nested.push(10);
    assertEquals(s.get("updated", "x"), 3);
    assertEquals((await Settings.open(dir)).getNs("core.test"), { value: { nested: [1] } });
    assertEquals(s.getNs("core.test"), { value: { nested: [1] } });
  });
});

Deno.test("settings: flush includes unstarted work and retains latest failure until recovery", async () => {
  await fixture(async ({ settings: s, nextWrite }) => {
    await s.flush();
    const started = nextWrite();
    const save = s.set("core.test", "value", 1);
    const flush = s.flush();
    const failures = Promise.allSettled([save, flush]);
    (await started).gate.reject(new Error("save failed"));
    assertEquals((await failures).map(r => r.status), ["rejected", "rejected"]);
    await assertRejects(() => s.flush(), Error, "save failed");
    const recovery = nextWrite();
    const saved = s.set("core.test", "value", 2);
    (await recovery).gate.resolve();
    await saved;
    await s.flush();
  });
});

Deno.test("settings: invalid-only batch rejects flush without writing or leaking edits", async () => {
  await fixture(async ({ settings: s, writes, nextWrite }) => {
    await assertRejects(() => s.patch("core.test", []), TypeError);
    const invalid = s.update(data => { data.partial = { value: 1n }; });
    const failed = await Promise.allSettled([invalid, s.flush()]);
    assertEquals(failed.map(r => r.status), ["rejected", "rejected"]);
    await assertRejects(() => s.flush(), TypeError);
    assertEquals(writes.length, 0);
    assertEquals(s.getNs("partial"), {});
    const started = nextWrite();
    const good = s.update(data => { data["__proto__"] = { ["__proto__"]: "own" }; });
    (await started).gate.resolve();
    await good;
    await s.flush();
    assertEquals(s.get("__proto__", "__proto__"), "own");
  });
});

Deno.test("settings: prototype-like keys, deletion and 50 concurrent sets preserve one batch", async () => {
  await fixture(async ({ dir, settings: s, writes, nextWrite }) => {
    const started = nextWrite();
    const saves = Array.from({ length: 50 }, (_, i) => s.set("core.race", "k", i));
    saves.push(s.patch("__proto__", JSON.parse('{"__proto__":{"safe":true},"constructor":1}')));
    saves.push(s.set("toString", "valueOf", 2));
    (await started).gate.resolve();
    await Promise.all(saves);
    assertEquals(writes.length, 1);
    assertEquals(s.get("core.race", "k"), 49);
    assertEquals(s.get("__proto__", "__proto__"), { safe: true });
    assertEquals(s.get("missing", "toString", "fallback"), "fallback");
    const next = nextWrite();
    const deleted = s.patch("__proto__", { constructor: null, ["__proto__"]: undefined });
    (await next).gate.resolve();
    await deleted;
    const reopened = await Settings.open(dir);
    assertEquals(reopened.getNs("__proto__"), {});
    assertEquals(reopened.get("toString", "valueOf"), 2);
  });
});

Deno.test("settings route: delete policy and router acknowledgment follow durable publication only", async () => {
  await fixture(async ({ dir, settings, nextWrite }) => {
    const notifications = [];
    const policy = () => !!settings.get("core.delete", "useAssetsPlus", true);
    const router = makeRouter({ hosts: {}, settings, sourceActivity: {
      policyChanged() { notifications.push(policy()); },
    } });
    function patchPolicy(value) {
      return router.handle(new Request("http://x/api/settings/core.delete", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ useAssetsPlus: value }),
      }));
    }
    let started = nextWrite();
    const failed = patchPolicy(false);
    const rejected = assertRejects(() => failed, Error, "disk full");
    const write = await started;
    assertEquals(policy(), true);
    assertEquals(notifications, []);
    write.gate.reject(new Error("disk full"));
    await rejected;
    assertEquals(policy(), true);
    assertEquals(notifications, []);
    assertEquals((await Settings.open(dir)).get("core.delete", "useAssetsPlus", true), true);
    started = nextWrite();
    const success = patchPolicy(false);
    (await started).gate.resolve();
    const response = await success;
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { useAssetsPlus: false });
    assertEquals(policy(), false);
    assertEquals(notifications, [false]);
    assertEquals((await Settings.open(dir)).get("core.delete", "useAssetsPlus"), false);
    assertEquals(JSON.parse(await readFile(join(dir, "settings.json"), "utf8")).data["core.delete"], { useAssetsPlus: false });
  });
});
