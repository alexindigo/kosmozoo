import { assertEquals } from "jsr:@std/assert";
import { createRoot } from "solid-js";
import { makeSourceRegistry } from "../client-solid/store/source-registry.js";

for (const path of ["reconcile", "updateHost", "patchHost"])
  for (const stale of [true, false]) for (const unavailable of [false, null])
Deno.test(`source host projection: ordered listing and registry recovery via ${path}, stale=${stale}, unavailable=${unavailable}`, () => {
  createRoot(dispose => {
    try {
      const registry = makeSourceRegistry({
        createRecord: (_id, source) => ({ address: source.address, incarnation: source.incarnation }),
        onRetire() {},
      });
      const source = { address: "fake:8188", incarnation: "first", stale, online: true };
      registry.reconcile({ fake: { ...source } });
      const record = registry.get("fake");
      function update(patch) {
        const next = { ...record.registryHost, ...patch };
        if (path === "reconcile") registry.reconcile({ fake: next });
        else record[path](path === "patchHost" ? patch : next);
      }
      record.setReachability(false);
      assertEquals(registry.hosts().fake.online, false, "listing failure overrides an earlier online observation");
      update({ online: true });
      update({ pinned: true });
      assertEquals(registry.hosts().fake.online, false, "repeated online and unrelated updates are not recovery");
      assertEquals(record.registryHost.online, true, "projection never rewrites the registry observation");
      update({ online: unavailable });
      assertEquals(registry.hosts().fake.online, false);
      update({ online: true });
      assertEquals(registry.hosts().fake.online, true, "authoritative registry recovery wins before another inventory");
      assertEquals(record.reachability, false, "registry recovery does not close the listing outage episode");
      record.setReachability(false);
      assertEquals(registry.hosts().fake.online, false, "a later failed listing resets recovery");
      update({ online: true, pinned: false });
      assertEquals(registry.hosts().fake.online, false);
      record.setReachability(true);
      assertEquals(registry.hosts().fake.online, true);
      update({ online: null });
      assertEquals(registry.hosts().fake.online, null, "successful inventory clears only the outage override");
      record.setReachability(false);
      registry.reconcile({ fake: { ...source, incarnation: "second" } });
      assertEquals(registry.get("fake").reachability, undefined, "replacement retires the outage");
      assertEquals(registry.hosts().fake.online, true);
      registry.get("fake").setReachability(false);
      registry.delete("fake");
      registry.reconcile({ fake: source });
      assertEquals(registry.get("fake").reachability, undefined, "retirement clears the outage");
      assertEquals(registry.hosts().fake.online, true);
    } finally { dispose(); }
  });
});

for (const path of ["reconcile", "updateHost", "patchHost"])
Deno.test(`source host projection: legacy discovery keeps its inventory-owned status via ${path}`, () => {
  createRoot(dispose => {
    try {
      const registry = makeSourceRegistry({ createRecord: (_id, source) => ({ address: source.address }), onRetire() {} });
      registry.reconcile({ fake: { address: "fake:8188", online: null } });
      for (const online of [null, false, true]) for (const reachability of [undefined, false, true]) {
        const next = { address: "fake:8188", online };
        if (path === "reconcile") registry.reconcile({ fake: next });
        else registry.get("fake")[path](next);
        registry.get("fake").setReachability(reachability);
        assertEquals(registry.hosts().fake.online, reachability === undefined ? online : reachability);
      }
    } finally { dispose(); }
  });
});
