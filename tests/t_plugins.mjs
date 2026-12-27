// tests/t_plugins.mjs — Phase 10 contract tests: a dropped-in no-op plugin
// is discovered, registered, and listed by the engine API.

import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { PluginHost, pluginDirs, selectPluginCandidates, makePluginRegistration } from "../src/plugins.mjs";
import { buildContext } from "../src/context.mjs";
import { makeRouter } from "../src/routes.mjs";
import { mkStateRig } from "./helpers/rig.mjs";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The plugin host is built before the router: its routes are collected and
// mounted once the router exists (the buildContext order).
async function pluginRig(dir) {
  const rig = await mkStateRig("plugins", { dir });
  const { settings, store, cache, ingest } = rig;
  const pluginRoutes = [];
  const host = new PluginHost({
    store, settings, hosts: {}, cache, ingest,
    route: (method, path, handler) => pluginRoutes.push({ method, path, handler }),
  });
  const router = makeRouter({ hosts: {}, store, settings, plugins: host, cache, ingest });
  return { settings, store, host, router, pluginRoutes, close: rig.close };
}

Deno.test("plugins: a 3-line no-op plugin loads, registers, lists, and routes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugins-"));
  const pdir = join(dir, "plugins", "hello2");
  await mkdir(pdir, { recursive: true });
  await writeFile(join(pdir, "plugin.mjs"),
    `export async function register(kz) {\n` +
    `  await kz.settings.set("loaded", true);\n` +
    `  kz.route("GET", "/hello", () => Response.json({ hello: "kosmozoo" }));\n` +
    `  kz.mode("difference", { label: "Difference" });\n` +
    `}\n`);

  const { settings, host, router, pluginRoutes, close } = await pluginRig(dir);
  try {
    // discovery is tier-driven; point it at our temp dir via the env seam
    const found = await host.discover({ HOME: dir, KOZMOZOO_PLUGINS: join(dir, "plugins") });
    // routes registered during discovery mount onto the router
    for (const { method, path, handler } of pluginRoutes) router.add(method, path, handler);

    const ours = found.find((p) => p.name === "hello2");
    assert(ours, "hello2 discovered");
    // the capability was declared
    assert(ours.capabilities.some((c) => c.kind === "mode" && c.id === "difference"));
    // plugin settings persisted in their own namespace
    assertEquals(settings.get("plugins.hello2", "loaded"), true);
    // its route answers through the router
    const res = await router.handle(new Request("http://x/api/plugins/hello2/hello"));
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { hello: "kosmozoo" });
  } finally { await close(); }
});

Deno.test("plugins: absent plugin tiers are fine (bundled plugins remain)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugins2-"));
  const { host, close } = await pluginRig(dir);
  try {
    const found = await host.discover({ HOME: dir, KOZMOZOO_PLUGINS: join(dir, "does-not-exist") });
    assert(found.some(plugin => plugin.name === "hello"));
  } finally { await close(); }
});

async function writePlugin(tier, name, source, client = false) {
  const dir = join(tier, name);
  await mkdir(dir, { recursive: true });
  if (source !== null) await writeFile(join(dir, "plugin.mjs"), source);
  if (client) await writeFile(join(dir, "client.js"), "export {};\n");
  return dir;
}

function identityPlugin(identity) {
  return `export function register(kz) {
    kz.mode(${JSON.stringify(identity)}, { label: ${JSON.stringify(identity)} });
    kz.route("GET", "/identity", () => Response.json(${JSON.stringify(identity)}));
  }`;
}

function mountPlugins(rig) {
  for (const { method, path, handler } of rig.pluginRoutes) rig.router.add(method, path, handler);
}

async function listedPlugin(router, name) {
  const response = await router.handle(new Request("http://x/api/plugins"));
  assertEquals(response.status, 200);
  return (await response.json()).find(plugin => plugin.name === name);
}

Deno.test("plugins: selection is first-directory, sorted and complete before registration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-selection-"));
  const rig = await pluginRig(dir);
  try {
    const env = { HOME: dir, KOZMOZOO_PLUGINS: join(dir, "first"), XDG_DATA_HOME: join(dir, "xdg") };
    const [first, second] = pluginDirs(env);
    await writePlugin(first, "z", "");
    await writePlugin(first, "a", "");
    await writePlugin(second, "a", "");
    await writePlugin(second, "b", "");
    await writeFile(join(first, "not-a-directory"), "");
    assertEquals([...await selectPluginCandidates([first, second, first, join(dir, "absent"), join(first, "not-a-directory")])], [
      ["a", join(first, "a")], ["z", join(first, "z")], ["b", join(second, "b")],
    ]);
    // Register mutates a lower tier after selection. New candidates must not
    // enter this discovery pass while existing selected candidates stay owned.
    await writePlugin(first, "a", `export async function register() {
      await Deno.mkdir(${JSON.stringify(join(second, "late"))});
    }`);
    const found = await rig.host.discover(env);
    assert(!found.some(plugin => plugin.name === "late"));
  } finally { await rig.close(); }
});

Deno.test("plugins: first tier owns routes and metadata across all tiers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-tiers-"));
  const rig = await pluginRig(dir);
  try {
    const env = { HOME: dir, KOZMOZOO_PLUGINS: join(dir, "first"), XDG_DATA_HOME: join(dir, "xdg") };
    const [first, second] = pluginDirs(env);
    await writePlugin(first, "hello", identityPlugin("first"), true);
    await writePlugin(second, "hello", identityPlugin("second"));
    await writePlugin(second, "unique", identityPlugin("unique"));
    await rig.host.discover(env);
    await rig.host.discover(env);
    mountPlugins(rig);
    assertEquals(rig.pluginRoutes.filter(route => route.path.startsWith("/api/plugins/hello/")).length, 1);
    const response = await rig.router.handle(new Request("http://x/api/plugins/hello/identity"));
    assertEquals(await response.json(), "first");
    const listed = await listedPlugin(rig.router, "hello");
    assertEquals(listed.hasClient, true);
    assertEquals(listed.capabilities.filter(cap => cap.kind === "mode").map(cap => cap.id), ["first"]);
    const unique = await rig.router.handle(new Request("http://x/api/plugins/unique/identity"));
    assertEquals(await unique.json(), "unique");
  } finally { await rig.close(); }
});

Deno.test("plugins: an environment tier equal to bundled publishes each route once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-bundled-"));
  const rig = await pluginRig(dir);
  try {
    const bundled = pluginDirs({ HOME: dir }).at(-1);
    await rig.host.discover({ HOME: dir, KOZMOZOO_PLUGINS: bundled });
    mountPlugins(rig);
    assertEquals(rig.pluginRoutes.filter(route => route.path === "/api/plugins/hello/hello").length, 1);
    const response = await rig.router.handle(new Request("http://x/api/plugins/hello/hello"));
    assertEquals(await response.json(), { hello: "kosmozoo" });
    const listed = await listedPlugin(rig.router, "hello");
    assertEquals(listed.capabilities.filter(cap => cap.kind === "route").length, 1);
    const detectorBefore = await listedPlugin(rig.router, "detector");
    assertEquals(detectorBefore.capabilities.find(cap => cap.kind === "alignment").needs[0].ok, false);
    await rig.settings.set("plugins.detector", "serviceUrl", "http://unused.invalid");
    const detectorAfter = await listedPlugin(rig.router, "detector");
    assertEquals(detectorAfter.capabilities.find(cap => cap.kind === "alignment").needs[0].ok, true);
  } finally { await rig.close(); }
});

Deno.test("plugins: failed selected registration discards contributions without lower fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-failed-"));
  const rig = await pluginRig(dir);
  try {
    const env = { HOME: dir, KOZMOZOO_PLUGINS: join(dir, "first"), XDG_DATA_HOME: join(dir, "xdg") };
    const [first, second] = pluginDirs(env);
    const chosen = await writePlugin(first, "hello", `export let retained;
      export async function register(kz) {
        retained = kz;
        kz.route("GET", "/identity", () => Response.json("failed"));
        kz.mode("failed", {}); kz.alignment("failed", {});
        await kz.settings.set("trustedEffect", true);
        throw new Error("chosen failed");
      }`, true);
    await writePlugin(second, "hello", identityPlugin("fallback"));
    await rig.host.discover(env);
    await rig.host.load("hello", chosen);
    await rig.host.load("hello", join(second, "hello"));
    mountPlugins(rig);
    assertEquals(await listedPlugin(rig.router, "hello"), {
      name: "hello", hasClient: false, error: "chosen failed", capabilities: [],
    });
    for (const path of ["identity", "hello"]) {
      const response = await rig.router.handle(new Request(`http://x/api/plugins/hello/${path}`));
      assertEquals(response.status, 404);
      await response.body?.cancel();
    }
    const mod = await import(pathToFileURL(join(chosen, "plugin.mjs")).href);
    assertThrows(() => mod.retained.mode("late", {}), Error, "closed");
    assertThrows(() => mod.retained.route("GET", "/late", () => new Response()), Error, "closed");
    assertEquals(rig.settings.get("plugins.hello", "trustedEffect"), true);
  } finally { await rig.close(); }
});

Deno.test("plugins: concurrent loads share one awaited attempt and reject late registration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-async-"));
  const rig = await pluginRig(dir);
  try {
    const pdir = await writePlugin(dir, "async", `export let calls = 0;
      export let retained;
      export let entered;
      export const started = new Promise(resolve => entered = resolve);
      export let finish;
      const gate = new Promise(resolve => finish = resolve);
      export async function register(kz) {
        calls++; retained = kz; entered();
        kz.mode("early", {});
        await gate;
        kz.route("GET", "/identity", () => Response.json("async"));
        kz.alignment("awaited", {});
      }`);
    const mod = await import(pathToFileURL(join(pdir, "plugin.mjs")).href);
    const first = rig.host.load("async", pdir);
    const second = rig.host.load("async", join(dir, "ignored"));
    assert(first === second);
    await mod.started;
    assertEquals(rig.pluginRoutes, []);
    assertEquals(rig.host.list(), []);
    mod.finish();
    await Promise.all([first, second]);
    await rig.host.load("async", pdir);
    assertEquals(mod.calls, 1);
    mountPlugins(rig);
    const response = await rig.router.handle(new Request("http://x/api/plugins/async/identity"));
    assertEquals(await response.json(), "async");
    const before = await listedPlugin(rig.router, "async");
    assertEquals(before.capabilities.map(cap => cap.kind), ["mode", "route", "alignment"]);
    assertThrows(() => mod.retained.route("GET", "/late", () => new Response("late")), Error, "closed");
    assertThrows(() => mod.retained.mode("late", {}), Error, "closed");
    assertThrows(() => mod.retained.alignment("late", {}), Error, "closed");
    assertEquals(await listedPlugin(rig.router, "async"), before);
    assertEquals(rig.pluginRoutes.length, 1);
  } finally { await rig.close(); }
});

Deno.test("plugins: registration buffer closes contributions and keeps live needs", () => {
  const buffer = makePluginRegistration("unit");
  let ready = false;
  buffer.mode("mode", { needs: [{ ok: () => ready }] });
  buffer.route("GET", "/test", () => new Response("unit"));
  const staged = buffer.close();
  assertEquals(staged.routes[0].path, "/api/plugins/unit/test");
  ready = true;
  assertEquals(staged.capabilities[0].needs[0].ok(), true);
  assertThrows(() => buffer.alignment("late", {}), Error, "closed");
});

Deno.test("plugins: client-only and extension priority retain their contract", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-shapes-"));
  const rig = await pluginRig(dir);
  try {
    await rig.host.load("client", await writePlugin(dir, "client", null, true));
    const preferred = await writePlugin(dir, "extensions", identityPlugin("mjs"));
    await writeFile(join(preferred, "plugin.ts"), identityPlugin("ts"));
    await writeFile(join(preferred, "plugin.js"), identityPlugin("js"));
    await rig.host.load("extensions", preferred);
    mountPlugins(rig);
    assertEquals(await listedPlugin(rig.router, "client"), { name: "client", hasClient: true, capabilities: [] });
    const response = await rig.router.handle(new Request("http://x/api/plugins/extensions/identity"));
    assertEquals(await response.json(), "ts");
  } finally { await rig.close(); }
});

Deno.test("plugins: buildContext passes its own environment through to HTTP consumers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-plugin-context-"));
  let engine;
  try {
    const tier = join(dir, "context-plugins");
    await writePlugin(tier, "hello", identityPlugin("context"));
    const env = { HOME: dir, KOZMOZOO_STATE: join(dir, "state"), KOZMOZOO_CACHE: join(dir, "cache"),
      XDG_DATA_HOME: join(dir, "xdg"), KOZMOZOO_PLUGINS: tier };
    await writePlugin(pluginDirs(env)[1], "xdg-only", identityPlugin("context-xdg"));
    assert(Deno.env.get("KOZMOZOO_PLUGINS") !== tier);
    engine = await buildContext({ env, start: false, fakes: { hosts: {}, features: [] } });
    const response = await engine.router.handle(new Request("http://x/api/plugins/hello/identity"));
    assertEquals(await response.json(), "context");
    const listed = await listedPlugin(engine.router, "hello");
    assertEquals(listed.capabilities.filter(cap => cap.kind === "mode").map(cap => cap.id), ["context"]);
    const xdg = await engine.router.handle(new Request("http://x/api/plugins/xdg-only/identity"));
    assertEquals(await xdg.json(), "context-xdg");
  } finally { await engine?.close(); await rm(dir, { recursive: true, force: true }); }
});
