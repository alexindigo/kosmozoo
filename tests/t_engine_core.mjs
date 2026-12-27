// tests/t_engine_core.mjs — Phase 4 contract tests: state, settings, store,
// host proxy, API surface. Runs the engine in-process against the fake host.

import { assert, assertEquals } from "jsr:@std/assert";
import { ensureStateDir, resolveStateDir, loadVersioned, atomicWrite } from "../src/state.mjs";
import { Settings } from "../src/settings.mjs";
import { Store } from "../src/store.mjs";
import { mkStateRig, sourceContext } from "./helpers/rig.mjs";
import { parseHosts, splitHostKey } from "../src/collections.mjs";
import { makeRouter } from "../src/routes.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --- state ---------------------------------------------------------------

Deno.test("state: versioned doc round-trips and migrates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-state-"));
  const path = join(dir, "doc.json");
  await atomicWrite(path, new TextEncoder().encode(JSON.stringify({ version: 0, data: { a: 1 } })));
  const doc = await loadVersioned(path, {
    current: 1,
    empty: () => ({}),
    migrations: { 0: (d) => ({ ...d, b: 2 }) },
  });
  assertEquals(doc.version, 1);
  assertEquals(doc.data, { a: 1, b: 2 });
  await rm(dir, { recursive: true });
});

Deno.test("state: XDG by default, KOZMOZOO_STATE wins, ensureStateDir probes writability", async () => {
  // XDG state dir by default — never the repo working tree
  assert(resolveStateDir({ HOME: "/home/u" }).endsWith(".local/state/kosmozoo"));
  assertEquals(resolveStateDir({ XDG_STATE_HOME: "/xdg" }), "/xdg/kosmozoo");
  assertEquals(resolveStateDir({ KOZMOZOO_STATE: "/elsewhere" }), "/elsewhere");
  // ensureStateDir creates + probes; an unwritable dir is an error, no fallback
  const dir = await mkdtemp(join(tmpdir(), "kz-statedir-"));
  assertEquals(await ensureStateDir(dir), dir);
  let failed = false;
  try { await ensureStateDir("/proc/definitely-not-writable"); } catch { failed = true; }
  assert(failed, "unwritable state dir must fail the boot, not silently reroute");
});

// --- hosts ---------------------------------------------------------------

Deno.test("hosts: parse KOZMOZOO_HOSTS, hostKey split", () => {
  const hosts = parseHosts({ KOZMOZOO_HOSTS: "a=1.2.3.4:8188, b=host2:8188" });
  assertEquals(hosts, { a: "1.2.3.4:8188", b: "host2:8188" });
  assertEquals(splitHostKey("a:img.png"), ["a", "img.png"]);
});

// --- settings ------------------------------------------------------------

Deno.test("settings: namespaced set/get, null deletes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-settings-"));
  const s = await Settings.open(dir);
  await s.set("core.judgment", "downvoteHides", true);
  await s.set("plugins.export", "bucket", "alisa_good");
  assertEquals(s.get("core.judgment", "downvoteHides"), true);
  assertEquals(s.get("plugins.export", "bucket"), "alisa_good");
  await s.set("plugins.export", "bucket", null);
  assertEquals(s.get("plugins.export", "bucket"), null);
  // persisted
  const s2 = await Settings.open(dir);
  assertEquals(s2.get("core.judgment", "downvoteHides"), true);
  await rm(dir, { recursive: true });
});

// --- store ---------------------------------------------------------------

Deno.test("store: judgment defaults stored absent, entry prunes when empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-store-"));
  const fb = join(dir, "feedback.json");
  const st = await Store.open(dir, { feedbackPath: fb });
  await st.judgmentSet("h", "f.png", "vote", "down");
  assertEquals(st.judgmentGet("h", "f.png"), { vote: "down" });
  await st.judgmentSet("h", "f.png", "vote", null);
  assertEquals(st.judgmentGet("h", "f.png"), null); // fully empty -> pruned
  // plugin fields namespaced
  await st.judgmentSet("h", "g.png", "plugins.export.bucket", "alisa_good");
  assertEquals(st.judgmentGet("h", "g.png"), { plugins: { export: { bucket: "alisa_good" } } });
  await st.judgmentSet("h", "g.png", "plugins.export.bucket", null);
  assertEquals(st.judgmentGet("h", "g.png"), null); // plugin ns pruned too
  await rm(dir, { recursive: true });
});

// --- API surface ---------------------------------------------------------

Deno.test("api: /api/collections reads cold state without a probe; unknown routes 404", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-api-"));
  const rig = await mkStateRig("core", { dir });
  const { settings, store } = rig;
  const ctx = sourceContext({ hosts: { local: "127.0.0.1:1" }, store, settings, plugins: null });
  const router = makeRouter(ctx);
  const fetch = globalThis.fetch, probes = [];
  globalThis.fetch = url => { probes.push(String(url)); return Promise.resolve(Response.json({})); };
  try {
    const res = await router.handle(new Request("http://x/api/collections"));
    assertEquals(res.status, 200);
    const { local } = await res.json();
    assertEquals([local.online, local.capabilities, local.stale], [null, null, false]);
    assertEquals(probes, []);
    const nf = await router.handle(new Request("http://x/api/nope"));
    assertEquals(nf.status, 404);
  } finally {
    globalThis.fetch = fetch;
    ctx.sourceActivity.stop();
    await ctx.jobs.stop();
    await ctx.inventory.stop();
    await rig.close();
  }
});

Deno.test("api: settings namespace round-trip via HTTP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-api2-"));
  const rig = await mkStateRig("core", { dir });
  const { settings, store } = rig;
  const router = makeRouter({ hosts: {}, store, settings, plugins: null });
  const r = await router.handle(new Request("http://x/api/settings/core.judgment", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ downvoteHides: true }),
  }));
  assertEquals(r.status, 200);
  const ns = await (await router.handle(new Request("http://x/api/settings/core.judgment"))).json();
  assertEquals(ns.downvoteHides, true);
  await rm(dir, { recursive: true });
});
