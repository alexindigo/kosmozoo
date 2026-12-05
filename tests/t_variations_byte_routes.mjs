import { assertEquals } from "jsr:@std/assert";
import { registerHistory } from "../src/features/variations/history-routes.mjs";
import { register } from "../src/features/variations/server.mjs";

function routeRig(install, ports = {}) {
  const routes = new Map();
  install({ store: {}, backings: {}, lifetime: { run: (_key, operation) => operation() }, ...ports,
    route: (method, path, handler) => routes.set(`${method} ${path}`, handler) });
  return async function call(method, path, query, params = {}) {
    const handler = routes.get(`${method} ${path}`);
    return handler ? await handler(new Request(`http://engine${path}${query}`, { method }), params) : new Response(null, { status: 404 });
  };
}

Deno.test("history byte HEAD: saved size without body or archive read; same run, resource and lease validation as GET", async () => {
  const id = crypto.randomUUID(), lease = crypto.randomUUID(), resourceId = "image-0";
  const stored = { run_id: id, format: 1, deleted_at: null }, hash = "a".repeat(64);
  let archiveReads = 0;
  const call = routeRig(registerHistory, { store: {
    variationLogGet: key => key === id ? stored : null,
    variationLegacyRead: () => null,
    variationResource: (_id, key) => key === resourceId ? { hash, bytes: 123 } : null,
    variationLease: (_id, key) => key === lease ? { kind: "editor" } : null,
  }, archive: { read() { archiveReads++; throw new Error("unexpected archive read"); } } });
  const path = "/history/<id>/resources/<resourceId>/bytes";
  async function assertHead(query) {
    const response = await call("HEAD", path, query, { id, resourceId });
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-length"), "123");
    assertEquals(response.body, null);
  }
  await assertHead("");
  for (const [run, resource, query] of [[crypto.randomUUID(), resourceId, ""], [id, "missing", ""]]) {
    const params = { id: run, resourceId: resource };
    assertEquals((await call("GET", path, query, params)).status, 410);
    assertEquals((await call("HEAD", path, query, params)).status, 410);
  }
  stored.deleted_at = 1;
  for (const query of ["", `?lease=${crypto.randomUUID()}`]) {
    const params = { id, resourceId };
    assertEquals((await call("GET", path, query, params)).status, 410);
    assertEquals((await call("HEAD", path, query, params)).status, 410);
  }
  await assertHead(`?lease=${lease}`);
  assertEquals(archiveReads, 0);
});

Deno.test("folder image HEAD: descriptor stat without file read and the GET's path validation", async () => {
  const root = await Deno.makeTempDir({ prefix: "folder-byte-head-" });
  const image = `${root}/image.png`, denied = `${root}/denied.png`;
  const directory = `${root}/dir.png`, link = `${root}/link.png`;
  const open = Deno.open;
  let streams = 0;
  try {
    await Deno.writeTextFile(image, "engine bytes");
    await Deno.mkdir(directory);
    await Deno.symlink(image, link);
    Deno.open = async function openForTest(path, options) {
      if (path === denied) throw new Deno.errors.PermissionDenied("fixture is unreadable");
      const file = await open(path, options);
      return { stat: () => file.stat(), close: () => file.close(), get readable() { streams++; return file.readable; },
        read() { streams++; throw new Error("unexpected direct file read"); } };
    };
    const call = routeRig(register), route = "/folder-image";
    const req = (method, path) => call(method, route, `?path=${encodeURIComponent(path)}`);
    const head = await req("HEAD", image);
    assertEquals(head.status, 200);
    assertEquals(head.headers.get("content-length"), "12");
    assertEquals(head.body, null);
    for (const [path, status] of [["relative.png", 400], [`${root}/bad.txt`, 400], [directory, 400], [link, 400], [`${root}/missing.png`, 404], [denied, 403]]) {
      assertEquals((await req("GET", path)).status, status, path);
      assertEquals((await req("HEAD", path)).status, status, path);
    }
    assertEquals(streams, 0);
    const get = await req("GET", image);
    assertEquals(await get.text(), "engine bytes");
    assertEquals(streams, 1);
  } finally {
    Deno.open = open;
    await Deno.remove(root, { recursive: true });
  }
});
