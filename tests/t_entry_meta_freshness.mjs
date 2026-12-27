import { assertEquals } from "jsr:@std/assert";
import { makeRouter } from "../src/routes.mjs";
import { EXTRACTOR_VERSION } from "../src/extractor.mjs";
import { mkStateRig } from "./helpers/rig.mjs";

for (const mode of ["failed", "unavailable", "fresh", "refresh-during-timing"]) {
  Deno.test(`entry metadata: ${mode} reports freshness independently of stored metadata`, async () => {
    const rig = await mkStateRig("entry-fresh", { hosts: { local: "fake:8188" } });
    try {
      await rig.store.ingestFile("local", "a.png", "aa".repeat(32), 10);
      await rig.store.metaPut("local", "a.png", { seed: 1 }, { ext: EXTRACTOR_VERSION - 1 });
      let calls = 0;
      rig.ingest.ensure = async () => {
        calls++;
        if (mode === "failed") throw new Error("unavailable");
        if (mode === "fresh") await rig.store.metaPut("local", "a.png", { seed: 2 }, { ext: EXTRACTOR_VERSION });
        return { status: mode === "fresh" ? 200 : 502 };
      };
      const router = makeRouter({ hosts: rig.hosts, store: rig.store, ingest: rig.ingest,
        inventory: rig.inventory, settings: rig.settings, cache: rig.cache,
        comfy: () => ({ async generationTime() {
          if (mode === "refresh-during-timing") await rig.store.metaPut("local", "a.png", { seed: 2 }, { ext: EXTRACTOR_VERSION });
          return null;
        } }) });
      const response = await router.handle(new Request("http://x/api/collections/local/entries/a.png/meta"));
      assertEquals(response.status, 200);
      const record = await response.json(), fresh = mode === "fresh" || mode === "refresh-during-timing";
      assertEquals(record.extracted, fresh);
      assertEquals(record.meta, fresh ? { seed: 2 } : { seed: 1 });
      assertEquals(calls, 1);
      assertEquals(record.hash, "aa".repeat(32));
    } finally { await rig.close(); }
  });
}
