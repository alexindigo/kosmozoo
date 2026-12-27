import { assertEquals } from "jsr:@std/assert";
import { createRoot } from "solid-js";
import * as api from "../client-solid/features/variations/api.js";
import { makeByteCounts } from "../client-solid/features/variations/byte-counts.js";
import { canBadgeImageSetItem, sizeBadge, useSizeBadge, startsNewThumbnailAttempt } from "../client-solid/features/variations/size-badge.js";

Deno.test("size badge: shape at the 1024 px edges, red over 2048 px, house text", () => {
  const cases = [
    [[768, 768], "small", false], [[1023, 1023], "small", false],
    [[1024, 1024], "square", false], [[1024, 1536], "square", false], [[600, 1024], "square", false], [[1024, 2049], "square", true],
    [[1025, 1025], "large", false], [[1025, 2048], "large", false], [[2560, 1440], "large", true], [[2049, 1100], "large", true],
    [[1023, 1025], "mixed", false], [[832, 1216], "mixed", false], [[900, 2100], "mixed", true],
  ];
  for (const [[width, height], shape, oversized] of cases) {
    const size = sizeBadge({ width, height });
    assertEquals([size.shape, size.oversized, size.text], [shape, oversized, `${width}×${height}px`], `${width}x${height}`);
  }
  assertEquals(sizeBadge({ width: 2560, height: 1440 }, 3_250_000).text, "2560×1440px · 3.1 MB");
  assertEquals(sizeBadge({ width: 768, height: 768 }, 512).text, "768×768px · 512 B");
  for (const [bytes, text] of [[1023, "1023 B"], [1024, "1 KB"], [1535, "1 KB"], [1536, "2 KB"],
    [1048575, "1024 KB"], [1048576, "1.0 MB"], [1101005, "1.1 MB"]]) {
    assertEquals(sizeBadge({ width: 768, height: 768 }, bytes).text, `768×768px · ${text}`);
  }
  for (const dims of [null, {}, { width: 0, height: 10 }, { width: 10.5, height: 10 }, { width: 10 }]) assertEquals(sizeBadge(dims), null);
});

Deno.test("image set badges original images, not a Current image proxy or Pexels preview", () => {
  for (const kind of ["input", "reference", "archive", "upload", "server-path"]) assertEquals(canBadgeImageSetItem(kind), true);
  for (const kind of ["target", "pexels"]) assertEquals(canBadgeImageSetItem(kind), false);
  // A failed or unknown decode, or an invalid byte reply, must not invent data.
  for (const dims of [null, undefined, { width: 0, height: 0 }]) assertEquals(sizeBadge(dims, 1024), null);
  for (const count of [null, undefined, 0, -1, NaN]) assertEquals(sizeBadge({ width: 768, height: 768 }, count).text, "768×768px");
});

const input = "/image?root=input&name=tile.png", output = "/image?root=output&name=tile.png";
const natural = { width: 768, height: 1024 };

function byteHarness(maxInFlight) {
  const calls = [];
  function head(address, { signal }) {
    return new Promise((resolve, reject) => calls.push({ address, signal, resolve, reject }));
  }
  return { owner: makeByteCounts({ head, maxInFlight }), calls, order: () => calls.map(call => call.address) };
}

function mountBadge(owner, localBytes) {
  return createRoot(dispose => ({ ...useSizeBadge({ address: () => input, byteCounts: owner, localBytes }), dispose }));
}

Deno.test("tile badge: demand needs a decode, remount observes a pending reply, and Files do not probe", async () => {
  const { owner, calls, order } = byteHarness();
  const first = mountBadge(owner);
  await first.probe();
  assertEquals(order(), []);
  first.setNatural(natural);
  const pending = first.probe();
  assertEquals(first.probe() === pending, true);
  first.dispose();
  const replacement = mountBadge(owner), file = mountBadge(owner, () => 200);
  try {
    replacement.setNatural(natural);
    file.setNatural(natural);
    assertEquals(replacement.size().text, "768×1024px");
    assertEquals(file.size().text, "768×1024px · 200 B");
    await file.probe();
    assertEquals(order(), [input]);
    calls[0].resolve(512);
    assertEquals(await pending, 512);
    assertEquals(replacement.size().text, "768×1024px · 512 B");
    await replacement.probe();
    assertEquals(order(), [input]);
    assertEquals(owner.bytes(output), null);
    replacement.setNatural(null);
    assertEquals(replacement.size(), null);
  } finally { replacement.dispose(); file.dispose(); owner.dispose(); }
});

Deno.test("byte owner bounds active reads and drains queued addresses newest first", async () => {
  const { owner, calls, order } = byteHarness(2);
  const a = owner.request(input), b = owner.request(output);
  const c = owner.request("c"), d = owner.request("d"), drop = owner.request("drop");
  assertEquals(owner.request("c") === c, true);
  owner.invalidate("drop");
  assertEquals(await drop, null);
  assertEquals(order(), [input, output]);
  calls[0].resolve(10);
  assertEquals(await a, 10);
  assertEquals(order(), [input, output, "d"]);
  calls[1].resolve(20);
  assertEquals(await b, 20);
  assertEquals(order(), [input, output, "d", "c"]);
  calls[2].resolve(30); calls[3].resolve(40);
  assertEquals(await Promise.all([c, d]), [40, 30]);
  owner.dispose();
});

Deno.test("byte owner fences an old generation and clears a known count on a new attempt", async () => {
  const { owner, calls, order } = byteHarness();
  const old = owner.request(input);
  owner.invalidate(input);
  const replacement = owner.request(input);
  assertEquals(old === replacement, false);
  assertEquals(order(), [input]);
  calls[0].resolve(10);
  assertEquals(await old, null);
  assertEquals(owner.bytes(input), null);
  assertEquals(order(), [input, input]);
  calls[1].resolve(20);
  assertEquals(await replacement, 20);
  assertEquals(owner.bytes(input), 20);
  owner.invalidate(input);
  assertEquals(owner.bytes(input), null);
  owner.dispose();
});

Deno.test("byte owner retries missing, invalid and failed replies on later demand", async () => {
  const { owner, calls } = byteHarness();
  for (const result of [null, 0, -1, 1.5, new Error("offline"), 512]) {
    const pending = owner.request(input);
    const call = calls.at(-1);
    if (result instanceof Error) call.reject(result); else call.resolve(result);
    const expected = result === 512 ? 512 : null;
    assertEquals(await pending, expected);
    assertEquals(owner.bytes(input), expected);
  }
  assertEquals(calls.length, 6);
  owner.dispose();
});

Deno.test("byte owner aborts each active read, clears queued demand and forbids late settlement after disposal", async () => {
  const { owner, calls, order } = byteHarness(2);
  const a = owner.request(input), b = owner.request(output), queued = owner.request("queued");
  owner.dispose();
  assertEquals(calls.map(call => call.signal.aborted), [true, true]);
  calls[0].resolve(512); calls[1].resolve(256);
  assertEquals(await Promise.all([a, b, queued, owner.request("after")]), [null, null, null, null]);
  assertEquals([owner.bytes(input), owner.bytes(output), order()], [null, null, [input, output]]);
});

Deno.test("only remote replacement or Retry invalidates, not a fresh tile mount", () => {
  const first = { src: input, attempt: 0, local: false };
  assertEquals(startsNewThumbnailAttempt(undefined, first), false);
  assertEquals(startsNewThumbnailAttempt(first, { ...first }), false);
  assertEquals(startsNewThumbnailAttempt(first, { ...first, attempt: 1 }), true);
  assertEquals(startsNewThumbnailAttempt(first, { ...first, src: output }), true);
  assertEquals(startsNewThumbnailAttempt(first, { ...first, src: "blob:x", local: true }), false);
});

Deno.test("HEAD byte probe passes through URL and signal and reads only valid length headers", async () => {
  for (const [ok, length, expected] of [[true, "512", 512], [true, null, null], [true, "bad", null],
    [true, "0", null], [true, "1e3", null], [true, "9007199254740992", null],
    [true, "-1", null], [false, "512", null], [null, null, null]]) {
    let request;
    const { signal } = new AbortController();
    const count = await api.headBytes(input, { signal }, (src, options) => {
      request = { src, ...options };
      if (ok === null) throw new Error("offline");
      return { ok, headers: new Headers(length == null ? {} : { "content-length": length }), arrayBuffer: () => new ArrayBuffer(0) };
    });
    assertEquals([request.src, request.method, request.cache, request.signal === signal, count], [input, "HEAD", "no-store", true, expected]);
  }
});

Deno.test("HEAD byte probe consumes the empty body before publishing the count", async () => {
  for (const readFails of [false, true]) {
    let reads = 0;
    const { signal } = new AbortController();
    const count = await api.headBytes(input, { signal }, () => ({
      ok: true,
      headers: new Headers({ "content-length": "512" }),
      async arrayBuffer() {
        reads++;
        if (readFails) throw new Error("body read failed");
        return new ArrayBuffer(0);
      },
    }));
    assertEquals([reads, count], [1, readFails ? null : 512]);
  }
});
