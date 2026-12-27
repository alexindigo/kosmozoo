import { assert, assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert";
import { Agent, request } from "node:http";
import process from "node:process";
import { inflateSync } from "node:zlib";
import { bulkFixtureName, bulkFixtureIndex } from "./helpers/bulk-fixtures.mjs";

Deno.test("bulk fixture names round-trip canonical safe indexes", () => {
  for (const [index, name] of [[0, "bulk-00000.png"], [99999, "bulk-99999.png"],
    [100000, "bulk-100000.png"], [104999, "bulk-104999.png"],
    [Number.MAX_SAFE_INTEGER, "bulk-9007199254740991.png"]]) {
    assertEquals(bulkFixtureName(index), name);
    assertEquals(bulkFixtureIndex(name), index);
  }
});

Deno.test("bulk fixture names reject malformed names and unsafe indexes", () => {
  for (const name of [null, undefined, 0, "", "bulk-0.png", "bulk-000000.png", "bulk-0100000.png",
    "bulk--00001.png", "bulk-1.5.png", "bulk-1e5.png", "bulk-100000.PNG", "xbulk-100000.png",
    "bulk-100000.png\n", "folder/bulk-100000.png", "bulk-9007199254740992.png", "bulk-NaN.png"]) {
    assertEquals(bulkFixtureIndex(name), null, String(name));
  }
  for (const index of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "100000", null]) {
    assertThrows(() => bulkFixtureName(index), RangeError);
  }
});

function probe(client, url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { agent: client, ...options }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("bulk fixture probe timed out")));
    req.end();
  });
}

function firstPixel(bytes) {
  assertEquals([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assertEquals(bytes.readUInt32BE(16), 640);
  assertEquals(bytes.readUInt32BE(20), 360);
  const chunks = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (bytes.toString("ascii", offset + 4, offset + 8) === "IDAT") chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const pixels = inflateSync(Buffer.concat(chunks));
  assertEquals(pixels[0], 0, "fixture uses unfiltered scanlines");
  return [...pixels.subarray(1, 5)];
}

Deno.test("bulk listing, metadata and HTTP bytes agree across the six-digit boundary", async () => {
  const previous = process.argv.slice(2);
  process.argv.splice(2, process.argv.length - 2, "--port", "0", "--bulk", "105000", "--bulk-unique");
  let servers = [];
  const client = new Agent();
  try {
    ({ servers } = await import("./fake-comfy.mjs"));
    const base = `http://127.0.0.1:${servers[0].addr.port}`;
    const listing = await probe(client, `${base}/internal/files/output`);
    assertEquals(listing.status, 200);
    const names = JSON.parse(listing.bytes.toString());
    const pixels = new Map();
    for (const index of [0, 10000, 99999, 100000, 104999]) {
      const name = `bulk-${String(index).padStart(5, "0")}.png`;
      assert(names.some(entry => entry.startsWith(`${name} [`)), `${name} is listed`);
      const url = `${base}/api/view?filename=${name}`;
      const full = await probe(client, url);
      assertEquals(full.status, 200, `${name} GET`);
      const head = await probe(client, url, { method: "HEAD" });
      const range = await probe(client, url, { headers: { Range: "bytes=0-31" } });
      assertEquals(head.status, 200, `${name} HEAD`);
      assertEquals(range.status, 206, `${name} Range`);
      assertEquals(head.bytes.length, 0);
      assertEquals(Number(full.headers["content-length"]), full.bytes.length);
      assertEquals(head.headers["content-length"], full.headers["content-length"]);
      assertEquals(range.headers["content-length"], "32");
      assertEquals(range.headers["content-range"], `bytes 0-31/${full.bytes.length}`);
      assertEquals(range.bytes, full.bytes.subarray(0, 32));
      assert(names.includes(`${name} [${full.bytes.length}]`));
      const timeMs = (1_800_000_000 - index) * 1000;
      const stamp = `"${(BigInt(timeMs) * 1_000_000n).toString(16)}-${full.bytes.length.toString(16)}"`;
      for (const response of [full, head, range]) {
        assertEquals(response.headers.etag, stamp);
        assertEquals(response.headers["last-modified"], new Date(timeMs).toUTCString());
        assertEquals(response.headers["content-type"], "image/png");
      }
      pixels.set(index, firstPixel(full.bytes));
      assertEquals(pixels.get(index), [index & 255, (index >> 8) & 255, index * 17 & 255, 255]);
    }
    assertNotEquals(pixels.get(100000), pixels.get(10000), "six digits must not truncate to five");
    const metadata = await probe(client, `${base}/api/assets_plus/output/list?query=bulk-100000&limit=0`);
    assertEquals(metadata.status, 200);
    const items = JSON.parse(metadata.bytes.toString()).items;
    assertEquals(items.length, 1);
    assertEquals(items[0].mtime, 1_800_000_000 - 100000);
    assert(names.includes(`${items[0].relpath} [${items[0].size}]`));
  } finally {
    client.destroy();
    try { await Promise.all(servers.map(server => server.shutdown())); }
    finally { process.argv.splice(2, process.argv.length - 2, ...previous); }
  }
});
