import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";
const { installFileIdentityProbe } = createRequire(import.meta.url)("./e2e/variation-add-helpers.cjs");

Deno.test("File identity probe rejects empty and cloned uploads and preserves append behavior", async () => {
  class TestFile { constructor(name) { this.name = name; } }
  class TestForm {
    append(...args) { this.args = args; return "appended"; }
  }
  const original = TestForm.prototype.append;
  const context = createContext({ window: {}, FormData: TestForm, File: TestFile });
  const cdp = { evaluate: expression => Promise.resolve(runInContext(expression, context)) };
  const probe = await installFileIdentityProbe(cdp);
  try {
    await cdp.evaluate("window.original=new File('one.png')");
    assertEquals(await probe.consumed("[]"), false);
    assertEquals(await probe.consumed("[window.original]"), false);
    await cdp.evaluate("window.form=new FormData();window.form.append('image',new File('one.png'),'one.png')");
    assertEquals(await probe.consumed("[window.original]"), false);
    await cdp.evaluate("window.__fileIdentityProbe.files.length=0");
    assertEquals(await cdp.evaluate("window.form.append('image',window.original,'one.png')"), "appended");
    assertEquals(await cdp.evaluate("window.form.args[1]===window.original"), true);
    assertEquals(await probe.consumed("[window.original]"), true);
    await cdp.evaluate("window.form.append('image',window.original,'one.png')");
    assertEquals(await probe.consumed("[window.original]"), false);
  } finally { await probe.restore(); }
  assertEquals(TestForm.prototype.append, original);
  assertEquals(context.window.__fileIdentityProbe, undefined);
});
