import { assertEquals } from "jsr:@std/assert";
import { createRoot } from "solid-js";
import { makeSourceRegistry } from "../client-solid/store/source-registry.js";

Deno.test("source host projection: inventory outage fills unknown registry reachability without masking recovery", () => {
  createRoot(dispose => {
    try {
      const registry = makeSourceRegistry({ createRecord: () => ({}), onRetire() {} });
      for (const stale of [true, false]) for (const online of [null, false, true])
        for (const reachability of [undefined, false, true]) {
          registry.reconcile({ fake: { address: "fake:8188", stale, online } });
          const record = registry.get("fake");
          record.setReachability(reachability);
          assertEquals(record.host.online, reachability === false && online !== true ? false : online,
            JSON.stringify({ stale, online, reachability }));
          assertEquals(record.registryHost.online, online, "projection never rewrites the registry observation");
          assertEquals(record.host.stale, stale);
        }
      const record = registry.get("fake");
      record.updateHost({ address: "fake:8188", stale: true, online: null });
      record.setReachability(false);
      assertEquals(registry.hosts().fake.online, false);
      record.patchHost({ online: true, stale: false });
      assertEquals(registry.hosts().fake.online, true, "authoritative registry recovery wins before another inventory");
      record.patchHost({ online: null, stale: true });
      assertEquals(registry.hosts().fake.online, false);
      record.setReachability(true);
      assertEquals(registry.hosts().fake.online, null, "successful inventory clears only the outage override");
      record.patchHost({ online: true, stale: false });
      assertEquals(registry.hosts().fake.online, true);
    } finally { dispose(); }
  });
});

Deno.test("source host projection: legacy discovery keeps its inventory-owned status", () => {
  createRoot(dispose => {
    try {
      const registry = makeSourceRegistry({ createRecord: () => ({}), onRetire() {} });
      for (const online of [null, false, true]) for (const reachability of [undefined, false, true]) {
        registry.reconcile({ fake: { address: "fake:8188", online } });
        registry.get("fake").setReachability(reachability);
        assertEquals(registry.hosts().fake.online, reachability === undefined ? online : reachability);
      }
    } finally { dispose(); }
  });
});
