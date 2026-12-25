import { assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
const { acceptedRun } = createRequire(import.meta.url)("./e2e/variation-add-helpers.cjs");

function statusPage(lines) {
  const rows = lines.map(textContent => ({ textContent }));
  let checks = 0;
  return {
    get checks() { return checks; },
    poll: expression => {
      checks++;
      const value = runInNewContext(expression, { document: {
        querySelector: () => rows[0], querySelectorAll: () => rows,
      } });
      if (!value) throw new Error("status not satisfied");
      return Promise.resolve(value);
    },
  };
}

Deno.test("accepted Run requires the separate heading and exact effect count once", async () => {
  const heading = "Run accepted: 1 of 1 jobs sent";
  const effects = "1 confirmed, 0 partial, 0 unknown, 0 unsent; 1 sent.";
  const page = statusPage([heading, effects]);
  await acceptedRun(page, 1);
  assertEquals(page.checks, 2);
  for (const lines of [[heading], [effects], [heading, effects, effects],
    [heading, "0 confirmed, 0 partial, 1 unknown, 0 unsent; 1 sent."]]) {
    await assertRejects(() => acceptedRun(statusPage(lines), 1), Error, "status not satisfied");
  }
});
