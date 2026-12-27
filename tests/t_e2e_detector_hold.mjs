import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { withHeldDetectorReplies } = createRequire(import.meta.url)("./e2e/resource-readiness.cjs");

for (const fail of [false, true]) Deno.test(`detector response hold spans the observation and releases after failure=${fail}`, async () => {
  let held = false;
  const page = { async send(method) { held = method === "Fetch.enable"; } };
  const operation = () => withHeldDetectorReplies(page, async () => {
    assertEquals(held, true);
    await Promise.resolve();
    assertEquals(held, true);
    if (fail) throw new Error("observation failed");
    return "observed";
  });
  if (fail) await assertRejects(operation, Error, "observation failed");
  else assertEquals(await operation(), "observed");
  assertEquals(held, false, "later tests must not inherit a held network");
});
