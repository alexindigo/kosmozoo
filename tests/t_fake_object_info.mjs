import { assert, assertEquals } from "jsr:@std/assert";
import { Agent, request } from "node:http";
import process from "node:process";
import { metaFromBytes } from "../src/extractor.mjs";

function getObjectInfo(client, base) {
  return new Promise((resolve, reject) => {
    const req = request(base + "/api/object_info", { agent: client }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        try {
          assertEquals(response.statusCode, 200);
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("object_info probe timed out")));
    req.end();
  });
}

Deno.test("default fake object_info declares every stock fixture graph class", async () => {
  const previous = process.argv.slice(2);
  process.argv.splice(2, process.argv.length - 2, "--port", "0");
  const client = new Agent();
  let servers = [];
  try {
    ({ servers } = await import("./fake-comfy.mjs"));
    const info = await getObjectInfo(client, `http://127.0.0.1:${servers[0].addr.port}`);
    const missing = [], classes = new Set();
    let graphs = 0;
    for await (const entry of Deno.readDir(new URL("./fixtures/", import.meta.url))) {
      if (!entry.isFile || !entry.name.endsWith(".png")) continue;
      const bytes = await Deno.readFile(new URL("./fixtures/" + entry.name, import.meta.url));
      const [, , graph] = await metaFromBytes(bytes, entry.name);
      if (!graph) continue;
      graphs++;
      for (const node of Object.values(graph)) {
        classes.add(node.class_type);
        if (!Object.hasOwn(info, node.class_type)) missing.push(`${entry.name}: ${node.class_type}`);
      }
    }
    assert(graphs > 0);
    assert(classes.has("CLIPTextEncode"));
    assertEquals(missing, []);
    for (const name of ["SummaryNumbers", "FilterFixture", "LateFilterFixture", "NegativeMetadataToken"]) {
      assert(Object.hasOwn(info, name), `default-source browser graph: ${name}`);
    }
  } finally {
    client.destroy();
    try { await Promise.all(servers.map(server => server.shutdown())); }
    finally { process.argv.splice(2, process.argv.length - 2, ...previous); }
  }
});
