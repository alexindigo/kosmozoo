// tests/t_hosts.mjs — host management API: env seeds first boot, then
// user-managed via settings; add/remove persist; validation and the
// last-host guard hold.

import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { parseHosts, loadCollections, validateCollection } from "../src/collections.mjs";
import { backingFor } from "../src/backings/index.mjs";
import { comfyClient } from "../src/backings/comfy.mjs";
import { makeRouter } from "../src/routes.mjs";
import { Store } from "../src/store.mjs";
import { mkStateRig, makeTestInventory, sourceContext } from "./helpers/rig.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Minimal fake ComfyUI on an ephemeral port (the t_revalidate pattern).
function fakeComfy(handler) {
  const srv = Deno.serve({ port: 0, hostname: "127.0.0.1" }, handler);
  return { addr: `127.0.0.1:${srv.addr.port}`, close: () => srv.shutdown() };
}

Deno.test("hosts: fresh state has no sources unless explicitly seeded", async () => {
  const rig = await mkStateRig("hosts-empty");
  try {
    assertEquals(parseHosts({}), {});
    assertEquals(parseHosts({ KOZMOZOO_HOSTS: "" }), {});
    assertEquals(await loadCollections(rig.store, {}), {});
    assertEquals(await loadCollections(rig.store, { KOZMOZOO_HOSTS: "" }), {});
    assertEquals(rig.store.collectionMap(), {});
    assertEquals(await loadCollections(rig.store, { KOZMOZOO_HOSTS: "studio=comfy:8188" }), { studio: "comfy:8188" });
    assertEquals(await loadCollections(rig.store, {}), { studio: "comfy:8188" });
  } finally { await rig.close(); }
});

Deno.test("hosts: env seeds first boot; collections win after that", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-hosts-"));
  const rig = await mkStateRig("hosts", { dir, feedbackPath: "feedback.json" });
  const { settings, store } = rig;
  const h1 = await loadCollections(store, { KOZMOZOO_HOSTS: "a=1.1.1.1:8188,b=2.2.2.2:8188" });
  assertEquals(h1, { a: "1.1.1.1:8188", b: "2.2.2.2:8188" });
  // a later boot with a DIFFERENT env must not clobber the user-managed map
  const h2 = await loadCollections(store, { KOZMOZOO_HOSTS: "zzz=9.9.9.9:1" });
  assertEquals(Object.keys(h2).sort(), ["a", "b"]);
  // and the collection table (not a settings namespace) carries them
  assertEquals(store.collectionGet("b").address, "2.2.2.2:8188");
  assertEquals(settings.get("core.hosts", "map", null), null);
  await rm(dir, { recursive: true });
});

Deno.test("hosts: validation rejects malformed name/address", async () => {
  assert(await validateCollection("", "x:8188"));
  assert(await validateCollection("a b", "x:8188"));
  assert(await validateCollection("ok", "not a host"));
  assert(await validateCollection("ok", ""));
  assertEquals(await validateCollection("ms-01", "comfyui.home:8188"), null);
});

Deno.test("hosts: HTTP address grammar accepts default port and rejects invalid ports and schemes", async () => {
  for (const address of ["comfy.home", "localhost", "127.0.0.1", "comfy.home:80", "comfy.home:8188", "comfy.home:1", "comfy.home:65535"]) {
    assertEquals(await validateCollection("studio", address), null, address);
  }
  for (const address of ["comfy.home:0", "comfy.home:65536", "comfy.home:-1", "comfy.home:1.5", "comfy.home:abc",
    "comfy.home:", "http://comfy.home", "https://comfy.home", "[::1]:80", "comfy.home/path",
    "comfy.home\n", "comfy.home:80\n", "comfy.home\r", "comfy.home:80\u2028", null, 80, {}, []]) {
    assert(await validateCollection("studio", address), `reject ${JSON.stringify(address)}`);
  }
});

Deno.test("hosts: seed canonicalizes bare hosts and preserves explicit ports and folder addresses", async () => {
  const rig = await mkStateRig("hosts-default-seed");
  try {
    const folder = `folder:${rig.dir}`;
    const env = { KOZMOZOO_HOSTS: ` studio = comfy.home , explicit=comfy.home:8188,files=${folder}` };
    const expected = { studio: "comfy.home:80", explicit: "comfy.home:8188", files: folder };
    assertEquals(parseHosts(env), expected);
    assertEquals(await loadCollections(rig.store, env), expected);
    assertEquals(await validateCollection("files", folder), null);
    assertEquals(rig.store.collectionGet("files").address, folder);
  } finally { await rig.close(); }
});

Deno.test("hosts: invalid seeds fail clearly before any collection is stored", async () => {
  const rig = await mkStateRig("hosts-invalid-seed");
  try {
    for (const pair of ["broken", "=comfy.home", "bad name=comfy.home", "bad=", "bad=comfy.home:0",
      "bad=comfy.home:65536", "bad=comfy.home:abc", "bad=https://comfy.home"]) {
      const env = { KOZMOZOO_HOSTS: `good=comfy.home:8188,${pair}` };
      assertThrows(() => parseHosts(env), Error, "KOZMOZOO_HOSTS");
      await assertRejects(() => loadCollections(rig.store, env), Error, "KOZMOZOO_HOSTS");
      assertEquals(rig.store.collectionMap(), {}, pair);
    }
    for (const address of ["folder:", `folder:${rig.dir}/missing`]) {
      await assertRejects(() => loadCollections(rig.store, {
        KOZMOZOO_HOSTS: `good=comfy.home:8188,bad=${address}`,
      }), Error, "KOZMOZOO_HOSTS");
      assertEquals(rig.store.collectionMap(), {}, "folder validation precedes all seed writes");
    }
  } finally { await rig.close(); }
});

Deno.test("hosts: loading existing explicit-port rows leaves every stored field untouched", async () => {
  const rig = await mkStateRig("hosts-existing-port");
  try {
    rig.store.collectionAdd("studio", "comfy.home:8188", { pinned: true, autoRefresh: true });
    const before = rig.store.collectionGet("studio");
    assertEquals(await loadCollections(rig.store, { KOZMOZOO_HOSTS: "invalid seed ignored for a nonempty table" }), { studio: "comfy.home:8188" });
    assertEquals(rig.store.collectionGet("studio"), before);
  } finally { await rig.close(); }
});

Deno.test("hosts: real add route canonicalizes before persistence and identity comparison without probing inline", async () => {
  const rig = await mkStateRig("hosts-default-route");
  const context = sourceContext(rig);
  const router = makeRouter(context);
  const originalFetch = globalThis.fetch, probes = [];
  // No real upstream access: observe the exact address used by the backing.
  globalThis.fetch = (url) => {
    probes.push(String(url));
    return Promise.resolve(Response.json({}));
  };
  const post = address => router.handle(new Request("http://engine/api/collections", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "studio", address, pinned: true }),
  }));
  try {
    const added = await post("comfy.home");
    assertEquals(added.status, 200);
    const source = await added.json();
    assertEquals(source.address, "comfy.home:80");
    assertEquals([source.online, source.capabilities, source.stale], [null, null, false]);
    assertEquals(rig.store.collectionGet("studio").address, "comfy.home:80");
    assertEquals(rig.hosts.studio, "comfy.home:80");
    const before = rig.store.collectionGet("studio");
    const repeated = await post("comfy.home:80");
    assertEquals(repeated.status, 200);
    assertEquals((await repeated.json()).incarnation, source.incarnation);
    assertEquals((await post("comfy.home")).status, 200, "bare address also matches an existing canonical row");
    assertEquals((await post("comfy.home:8188")).status, 409);
    assertEquals(rig.store.collectionGet("studio"), before);
    for (const address of ["comfy.home:0", "comfy.home:65536", "comfy.home:nope", 80, {}]) {
      assertEquals((await post(address)).status, 400);
    }
    assertEquals(rig.store.collectionGet("studio"), before);
    assertEquals(probes, [], "registration reads the committed projection; only the registry probes");
  } finally {
    globalThis.fetch = originalFetch;
    context.sourceActivity.stop();
    await context.jobs.stop();
    await rig.close();
  }
});

Deno.test("hosts: POST adds and persists a cold source; DELETE removes; last host guarded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-hosts2-"));
  const rig = await mkStateRig("hosts", { dir, feedbackPath: "feedback.json" });
  const { settings, store } = rig;
  const hosts = await loadCollections(store, { KOZMOZOO_HOSTS: "a=127.0.0.1:1" });
  const router = makeRouter(sourceContext({ hosts, store, settings, plugins: null, inventory: makeTestInventory(hosts) }));

  // add
  const r = await router.handle(new Request("http://x/api/collections", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "b", address: "127.0.0.1:2" }),
  }));
  assertEquals(r.status, 200);
  const added = await r.json();
  assertEquals([added.online, added.capabilities, added.stale], [null, null, false]);
  assert("b" in hosts, "runtime map mutated in place");
  // persisted (to the collection table)
  assertEquals(store.collectionGet("b").address, "127.0.0.1:2");

  // bad input rejected
  const bad = await router.handle(new Request("http://x/api/collections", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "b ad", address: "x" }),
  }));
  assertEquals(bad.status, 400);

  // remove b, then the guard on the last host
  const d = await router.handle(new Request("http://x/api/collections/b", { method: "DELETE" }));
  assertEquals(d.status, 200);
  assert(!("b" in hosts));
  const guard = await router.handle(new Request("http://x/api/collections/a", { method: "DELETE" }));
  assertEquals(guard.status, 400); // last host
  await rm(dir, { recursive: true });
});

Deno.test("hosts: upload never sends overwrite; 409 surfaces the conflicting name", async () => {
  let sawOverwrite = "unset";
  const { addr, close } = fakeComfy(async (req) => {
    if (new URL(req.url).pathname === "/api/upload/image") {
      const form = await req.formData();
      sawOverwrite = form.get("overwrite");
      const name = form.get("image")?.name;
      if (name === "taken.png") return new Response("exists", { status: 409 });
      return Response.json({ name });
    }
    return new Response("nf", { status: 404 });
  });
  try {
    // the host function passes the 409 through, without an overwrite flag
    const r = await backingFor(addr).write(addr, "taken.png", new Uint8Array([1]));
    assertEquals(r.ok, false);
    assertEquals(r.status, 409);
    assertEquals(sawOverwrite, null);

    // the route answers 409 carrying the conflicting name
    const dir = await mkdtemp(join(tmpdir(), "kz-upload-"));
    const rig = await mkStateRig("upload", { dir });
    const { settings, store } = rig;
    const context = sourceContext({ hosts: { c: addr }, store, settings, plugins: null });
    const router = makeRouter(context);
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array([1])], { type: "image/png" }), "taken.png");
    const res = await router.handle(new Request("http://x/api/collections/c/entries", { method: "POST", body: form }));
    assertEquals(res.status, 409);
    assertEquals((await res.json()).name, "taken.png");

    // a free name still uploads fine
    const ok = await backingFor(addr).write(addr, "free.png", new Uint8Array([2]));
    assertEquals(ok, { ok: true, name: "free.png" });
    context.sourceActivity.stop(); await context.jobs.stop(); await context.inventory.stop();
    await rm(dir, { recursive: true });
  } finally {
    await close();
  }
});

Deno.test("sources: offline partial patches validate atomically, repeat POST preserves flags and activity is cached", async () => {
  const rig = await mkStateRig("source-api");
  const hosts = { a: "127.0.0.1:1", folder: "folder:/no-longer-present" };
  let reconciles = 0, probes = 0;
  for (const [id, address] of Object.entries(hosts)) rig.store.collectionAdd(id, address);
  const router = makeRouter(sourceContext({ ...rig, hosts, inventory: makeTestInventory(hosts),
    comfy() { probes++; throw new Error("attribute writes must not probe"); },
    jobs: { reconcile() { reconciles++; }, subscribe: () => () => {}, snapshot: () => ({ supported: true, state: "unknown", terminalRevision: 0 }) },
  }));
  const patch = (id, body) => router.handle(new Request(`http://x/api/collections/${id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  try {
    const flags = async response => { const { sourceVersion, ...result } = await response.json(); assert(sourceVersion); return result; };
    assertEquals(await flags(await patch("a", { pinned: true })), { id: "a", pinned: true, autoRefresh: false });
    assertEquals(await flags(await patch("a", { autoRefresh: true })), { id: "a", pinned: true, autoRefresh: true });
    assertEquals(await flags(await patch("a", { pinned: false })), { id: "a", pinned: false, autoRefresh: true });
    assertEquals(await flags(await patch("a", {})), { id: "a", pinned: false, autoRefresh: true });
    assertEquals((await patch("folder", { pinned: true })).status, 200);
    for (const bad of [null, [], false, 1, "true", { pinned: 1 }, { autoRefresh: null }, { pinned: true, other: false }]) {
      assertEquals((await patch("a", bad)).status, 400);
      assertEquals(rig.store.collectionGet("a").pinned, 0, "the whole patch is validated before any write");
    }
    assertEquals((await router.handle(new Request("http://x/api/collections/a", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{" }))).status, 400);
    assertEquals((await patch("missing", { pinned: true })).status, 404);
    const post = (body) => router.handle(new Request("http://x/api/collections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    const again = await post({ name: "a", address: hosts.a, pinned: true, autoRefresh: false });
    assertEquals(again.status, 200);
    assertEquals((await again.json()).autoRefresh, true);
    assertEquals(rig.store.collectionGet("a").pinned, 0);
    assertEquals((await post({ name: "a", address: "127.0.0.1:2" })).status, 409);
    for (const bad of [null, [], { name: "b", address: "127.0.0.1:2", pinned: "yes" }]) assertEquals((await post(bad)).status, 400);
    assertEquals(probes, 0);
    assertEquals(reconciles, 4, "only actual committed mutations reconcile, never no-op POST/PATCH");
  } finally { await rig.close(); }
});

Deno.test("hosts: assets-plus probe caches only definitive answers", async () => {
  let probeCalls = 0;
  let mode = "500";
  const { addr, close } = fakeComfy((req) => {
    if (new URL(req.url).pathname === "/api/assets_plus/output/delete") {
      probeCalls++;
      if (mode === "ok") return Response.json({ removed: [], failed: [] });
      return new Response("no", { status: mode === "500" ? 500 : 404 });
    }
    return new Response("nf", { status: 404 });
  });
  try {
    // the caches live on the client instance (one per address, built by the
    // context) — not in module globals
    const client = comfyClient(addr);
    // non-definitive answers (500) are NOT cached: every call re-probes
    assertEquals(await client.hasAssetsPlus(), false);
    assertEquals(probeCalls, 1);
    assertEquals(await client.hasAssetsPlus(), false);
    assertEquals(probeCalls, 2);

    // a definitive 404 (no extension) IS cached within the TTL
    mode = "404";
    assertEquals(await client.hasAssetsPlus(), false);
    assertEquals(probeCalls, 3);
    assertEquals(await client.hasAssetsPlus(), false);
    assertEquals(probeCalls, 3);

    // a real probe (200 with the delete-shaped body) is definitive: cached
    // (fresh client — the cache is per address / per client instance)
    let probeCalls2 = 0;
    const { addr: addr2, close: close2 } = fakeComfy((req) => {
      if (new URL(req.url).pathname === "/api/assets_plus/output/delete") {
        probeCalls2++;
        return Response.json({ removed: [], failed: [] });
      }
      return new Response("nf", { status: 404 });
    });
    try {
      const client2 = comfyClient(addr2);
      assertEquals(await client2.hasAssetsPlus(), true);
      assertEquals(await client2.hasAssetsPlus(), true);
      assertEquals(probeCalls2, 1);
    } finally {
      await close2();
    }
  } finally {
    await close();
  }
});
