import { assertEquals } from "jsr:@std/assert";
import { bytesOf, graph, output, prepareScaleRow } from "./e2e/metadata-scale-sources.mjs";

Deno.test("scale readiness: existing and arriving rows publish their actual PNG size and original metadata", () => {
  const arrival = { name: "arrival.png", token: "new-arrival", index: 900001, mtime: 1800000000,
    graph: graph("comfyui", 900001, "new-arrival") };
  for (const row of [output("comfyui", 0), output("anton", 5), arrival]) {
    const prepared = prepareScaleRow(row);
    assertEquals(prepared.size, bytesOf(row).length);
    const { size: _size, ...original } = prepared;
    assertEquals(original, row);
    assertEquals(bytesOf(prepared), bytesOf(row));
  }
});
