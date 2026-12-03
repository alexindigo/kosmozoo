import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { EDITOR_FIELDS, makeVariationEditor } from "../client-solid/features/variations/editor.js";
import { editorRig } from "./helpers/variation-editor.mjs";
import { generatePermutations, permutationPlan } from "../src/features/variations/shared.mjs";

const cases = {
  numeric: { id: "n.denoise", values: { enabled: true, min: "0.9", max: "0.95", rawIncrement: "1e-1", mode: "value", value: "0.9" } },
  images: { id: "image.image", values: { enabled: true, items: [{ kind: "upload", name: "a.png", file: new File(["a"], "a.png") }] } },
  enums: { id: "choice.value", values: { enabled: true, picks: ["second"] } },
  texts: { id: "text.text", values: { enabled: true, text: "first\n\nsecond", tpl: { kept: "one; two" } } },
  naming: { id: "root", values: { prefix: "prefix_", suffix: "_suffix" } },
  candidates: { id: "custom.value", values: { enabled: true, candidates: ["false"] } },
  seed: { id: "root", values: { mode: "per-run" } },
};

Deno.test("editor reset: every enabled row restores its opening values in place with one revision", () => {
  let publications = 0;
  const { editor, catalogue } = editorRig({}, { changed: () => publications++ });
  editor.installCatalogue({ ...catalogue, parameters: [...catalogue.parameters,
    { id: "custom.value", key: "value", type: "Custom", nodeIds: ["custom"], current: null }] });
  editor.edit("naming", "root", "prefix", "keep_");
  for (const [domain, { id, values }] of Object.entries(cases)) {
    if (!("enabled" in values)) continue;
    const fields = Object.keys(values);
    const state = () => Object.fromEntries(fields.map(name => [name, editor.rows(domain)[id][name]]));
    assertEquals(editor.rows(domain)[id].canReset, false, `${domain}: not added`);
    editor.setEnabled(id, true);
    const initial = state();
    const added = editor.revision();
    assertEquals(editor.rows(domain)[id].canReset, false, `${domain}: freshly added`);
    assertEquals(editor.resetOverride(id), false);
    assertEquals(editor.revision(), added);
    for (const name of fields) if (name !== "enabled") editor.edit(domain, id, name, values[name]);
    assertEquals(editor.rows(domain)[id].canReset, true);
    const revision = editor.revision(), published = publications;
    assert(editor.resetOverride(id));
    assertEquals(state(), initial);
    assertEquals(editor.naming("prefix"), "keep_");
    assertEquals(editor.revision(), revision + 1);
    assertEquals(publications, published + 1);
    assertEquals(editor.rows(domain)[id].canReset, false);
    assertEquals(editor.resetOverride(id), false);
    assertEquals(editor.revision(), revision + 1);
    assertEquals(publications, published + 1);
  }
  const id = "text.text";
  editor.edit("texts", id, "text", "retained edit");
  editor.setEnabled(id, false);
  assertEquals(editor.resetOverride(id), false, "Reset must not add a removed row");
  assertEquals(editor.rows("texts")[id].text, "retained edit");
  editor.dispose();
});

Deno.test("editor contract: every declared editable field participates in dirty work; unknown edits cannot create unclassified work", () => {
  for (const [domain, fields] of Object.entries(EDITOR_FIELDS)) {
    assertEquals(Object.keys(cases[domain].values), Object.keys(fields));
    for (const name of Object.keys(fields)) {
      const { editor, catalogue } = editorRig();
      editor.installCatalogue({ ...catalogue, parameters: [...catalogue.params, ...catalogue.stringParams.map(p => ({ ...p, kind: "image" })), ...catalogue.enumParams, ...catalogue.textParams,
        { id: "custom.value", key: "value", type: "Custom", nodeIds: ["custom"], current: null }] });
      assert(!editor.dirty());
      editor.edit(domain, cases[domain].id, name, cases[domain].values[name]);
      assert(editor.dirty(), `${domain}.${name} must register work`);
      assertEquals(domain === "seed" ? editor.seedMode().mode : domain === "naming" ? editor.naming(name) : editor.rows(domain)[cases[domain].id][name], cases[domain].values[name]); editor.dispose();
    }
  }
  const { editor } = editorRig();
  assertEquals(editor.edit("numeric", "n.denoise", "invented", 1), false); assert(!editor.dirty());
  assertEquals(editor.edit("enums", "choice.value", "filter", "query"), false); assert(!editor.dirty());
  assertEquals(editor.edit("numeric", "n.denoise", "min", .9), false); assert(!editor.dirty());
  assert(editor.problems().every(problem => problem.code === "edit-failed")); editor.dispose();
});

Deno.test("Seed mode edits once, stays selected while overridden, and is restored by recall", () => {
  const { editor, catalogue, context, services } = editorRig();
  const data = { ...catalogue, seedParameters: [{ id: "n.denoise", overrides: ["n.denoise"] }] };
  editor.installCatalogue(data);
  assertEquals(editor.seedMode(), { mode: "keep", disabled: false });
  const baseline = editor.revision();
  assert(editor.setSeedMode("per-job"));
  assertEquals(editor.revision(), baseline + 1);
  editor.setEnabled("n.denoise", true);
  const revision = editor.revision();
  assertEquals(editor.seedMode(), { mode: "per-job", disabled: true });
  assertEquals(editor.setSeedMode("per-run"), false);
  assertEquals(editor.revision(), revision);
  editor.setEnabled("n.denoise", false);
  assertEquals(editor.seedMode(), { mode: "per-job", disabled: false });
  const target = { id: "fake:image.png", host: "fake", filename: "image.png", origin: context.origin };
  const fresh = makeVariationEditor({ targets: [target], services, currentOrigin: () => target.origin });
  const recipe = Object.fromEntries(Object.keys(EDITOR_FIELDS).map(domain => [domain, {}]));
  recipe.seed.root = { values: { mode: editor.seedMode().mode }, baseline: { mode: "keep" }, touched: ["mode"], metadata: {} };
  fresh.restoreHistory({ format: 1, recipe, targets: [{ ...target, context, catalogue: data }], leaseId: "fixture" });
  assertEquals(fresh.seedMode(), editor.seedMode());
  editor.dispose(); fresh.dispose();
});

Deno.test("Seed mode in a mixed cohort follows the anchor and explains partial override coverage", () => {
  const { editor: rig, catalogue, context, services } = editorRig();
  const override = { ...catalogue, seedParameters: [{ id: "n.denoise", overrides: ["n.denoise"] }] };
  const other = { ...catalogue, seedParameters: [{ id: "other.seed", overrides: ["other.seed"] }] };
  for (const anchorWins of [true, false]) {
    const targets = ["first.png", "second.png"].map(filename => ({ id: `fake:${filename}`, host: "fake", filename, origin: context.origin }));
    const editor = makeVariationEditor({ targets, services, currentOrigin: () => context.origin });
    const recipe = Object.fromEntries(Object.keys(EDITOR_FIELDS).map(domain => [domain, {}]));
    editor.restoreHistory({ format: 1, recipe, targets: targets.map((target, index) => ({ ...target, context,
      catalogue: (index === 0) === anchorWins ? override : other })), leaseId: "fixture" });
    assert(editor.setSeedMode("per-job"));
    editor.setEnabled("n.denoise", true);
    assertEquals(editor.seedMode(), { mode: "per-job", disabled: anchorWins, partialOverride: true });
    assertEquals(editor.setSeedMode("per-run"), !anchorWins);
    editor.dispose();
  }
  rig.dispose();
});

Deno.test("editor contract: one combined configuration consumes all eligible declared fields and reaches owned closure", async () => {
  const rig = editorRig(), { editor } = rig, file = new File(["exact"], "exact.png");
  editor.setEnabled("n.denoise", true);
  editor.range("n.denoise", { min: "0.5", max: "0.7" }); editor.edit("numeric", "n.denoise", "rawIncrement", "1e-1");
  editor.edit("images", "image.image", "enabled", true); editor.addImages("image.image", [{ kind: "upload", name: file.name, file }]);
  editor.edit("enums", "choice.value", "enabled", true); editor.edit("enums", "choice.value", "picks", ["second", "first"]);
  editor.edit("texts", "text.text", "enabled", true); editor.edit("texts", "text.text", "text", "  {{used}}\n\nend\n"); editor.template("text.text", "used", "one; two");
  editor.edit("naming", "root", "prefix", "combined_"); editor.edit("naming", "root", "suffix", "_complete");
  assertEquals((await editor.run()).adopted, true); assert(!editor.dirty()); assertEquals(editor.result().state, "adopted");
  assertEquals(rig.uploads.length, 1); assert(editor.rows("images")["image.image"].items[1].file === file);
  assertEquals(rig.requests.length, 1); assertEquals(rig.requests[0].imageParams["text.text"].values, ["  one\n\nend\n", "  two\n\nend\n"]);
  assertEquals(editor.rows("numeric")["n.denoise"].rawIncrement, "1e-1");
  rig.fireTimers(); assertEquals(rig.closeCount(), 1); editor.dispose();
});

Deno.test("editor contract: clean metadata/default settlement during Run cannot strand captured editable work", async () => {
  let release;
  const rig = editorRig({ run: async request => {
    const response = await baseline(request); return new Promise(resolve => release = () => resolve(response));
  } });
  const baseline = editorRig().services.run, { editor } = rig;
  editor.setEnabled("n.denoise", true);
  editor.edit("naming", "root", "prefix", "captured_"); const pending = editor.run();
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  editor.installInputs({ origin: rig.context.origin, files: ["new-clean-default.png", "next.png"] });
  release(); assertEquals((await pending).adopted, true); assert(!editor.dirty());
  assertEquals(editor.rows("images")["image.image"].items, [{ kind: "reference", value: "origin.png" }]);
  assertEquals(editor.rows("images")["image.image"].files, ["new-clean-default.png", "next.png"]);
  rig.fireTimers(); assertEquals(rig.closeCount(), 1); editor.dispose();
});

Deno.test("editor contract: edit-and-revert, pending decisions and future-close invalidation retain their distinct fences", async () => {
  for (const transition of ["edit-revert", "pending", "keep-editing"]) {
    let release;
    const baselineRig = editorRig(), rig = editorRig({ run: async request => {
      const response = await baselineRig.services.run(request); return new Promise(resolve => release = () => resolve(response));
    } }), { editor } = rig;
    editor.setEnabled("n.denoise", true); editor.edit("naming", "root", "prefix", "captured_"); const pending = editor.run();
    while (!release) await new Promise(resolve => setTimeout(resolve, 0));
    if (transition === "edit-revert") { editor.edit("naming", "root", "prefix", "newer_"); editor.edit("naming", "root", "prefix", "captured_"); }
    else { editor.invalidateClose(); editor.decision(true); if (transition === "keep-editing") editor.decision(false); }
    release(); await pending; rig.fireTimers(); assertEquals(rig.closeCount(), 0);
    assertEquals(editor.dirty(), transition !== "keep-editing");
    assert(editor.result().text.includes(transition === "pending" ? "decision pending" : transition === "edit-revert" ? "newer edits" : "submitted"));
    editor.dispose(); baselineRig.editor.dispose();
  }
});

Deno.test("editor contract: source replacement after a confirmed upload stops every unsent follow-up and keeps exact File identity", async () => {
  let release;
  const rig = editorRig({ uploadInput: async (_host, form, origin) => new Promise(resolve => release = () => resolve({ name: form.get("image").name, origin })) });
  const { editor } = rig, file = new File(["old-backend"], "same-name.png");
  editor.edit("images", "image.image", "enabled", true); editor.addImages("image.image", [{ kind: "upload", name: file.name, file }]);
  const pending = editor.run(); while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  rig.replaceSource(); release(); assertEquals((await pending).status, "stale");
  assertEquals(rig.requests.length, 0); assert(editor.dirty()); assert(editor.rows("images")["image.image"].items[1].file === file);
  assertEquals(editor.result().effects.uploads, [{ name: file.name, origin: rig.context.origin }]);
  assert(editor.result().text.includes("image.png: fake changed.")); rig.fireTimers(); assertEquals(rig.closeCount(), 0); editor.dispose();
});

Deno.test("editor contract: malformed or old proof consumes no work and performs no implicit resubmission", async () => {
  const rig = editorRig({ run: async () => ({ ok: true, status: 200, data: { submitted: 1, total: 1, errors: [] } }) });
  const { editor } = rig; editor.edit("naming", "root", "prefix", "kept_");
  await editor.run(); assert(editor.dirty()); assertEquals(editor.result().adopted, false); assert(editor.result().text.includes("could not verify receipts for the expected"));
  rig.fireTimers(); assertEquals(rig.closeCount(), 0); editor.dispose();
});

Deno.test("editor contract: a lost Run response is explicit uncertain evidence, preserves recipe and never retries", async () => {
  let calls = 0;
  const rig = editorRig({ run: async () => { calls++; throw new Error("response lost after dispatch"); } });
  rig.editor.edit("naming", "root", "prefix", "kept_");
  assertEquals((await rig.editor.run()).adopted, false);
  assertEquals(calls, 1); assert(rig.editor.dirty());
  assertEquals(rig.editor.result().outcome, "uncertain-effects");
  assertEquals(rig.editor.result().effects.targets[0].outcome, "uncertain");
  rig.fireTimers(); assertEquals(rig.closeCount(), 0); rig.editor.dispose();
});

Deno.test("editor preflight: every enabled-empty axis and unconfigured template rejects before uploads or requests", async () => {
  for (const [domain, id, name, value] of [["images", "image.image", "items", []],
    ["enums", "choice.value", "picks", []], ["texts", "text.text", "text", "{{missing}}"],
    ...["constructor", "hasOwnProperty", "__proto__"].map(label => ["texts", "text.text", "text", `{{${label}}}`])]) {
    const rig = editorRig(); rig.editor.edit(domain, id, "enabled", true); rig.editor.edit(domain, id, name, value);
    assertEquals((await rig.editor.run()).status, "invalid");
    assertEquals(rig.requests, []); assertEquals(rig.uploads, []); assert(rig.editor.dirty());
    assert(rig.editor.result().text.includes(domain === "texts" ? "every template label" : "at least one")); rig.editor.dispose();
  }
});

Deno.test("editor templates: explicitly configured prototype-named labels reach the captured consumer as ordinary alternatives", async () => {
  for (const label of ["constructor", "hasOwnProperty", "__proto__"]) {
    const rig = editorRig();
    try {
      rig.editor.edit("texts", "text.text", "enabled", true);
      rig.editor.edit("texts", "text.text", "text", `{{${label}}}`);rig.editor.template("text.text", label, "one; two");
      assertEquals((await rig.editor.run()).adopted, true);
      assertEquals(rig.requests[0].imageParams["text.text"].values, ["one", "two"]);
      assert(!rig.editor.dirty());
    } finally { rig.editor.dispose(); }
  }
});

Deno.test("editor contract: disposal retires a pending ticket without publishing or closing another owner", async () => {
  let release;
  const baselineRig = editorRig(), rig = editorRig({ run: async request => { const response = await baselineRig.services.run(request); return new Promise(resolve => release = () => resolve(response)); } });
  const pending = rig.editor.run(); while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  rig.editor.dispose(); release(); assertEquals((await pending).status, "stale"); rig.fireTimers(); assertEquals(rig.closeCount(), 0); baselineRig.editor.dispose();
});

Deno.test("typed permutation contract: arbitrary separators/blank strings and duplicate current values preserve field tuple identity", () => {
  for (const [current, values] of [
    [{ a: "a|b", b: "c" }, { a: ["a"], b: ["b|c"] }],
    [{ a: "\n|", b: "" }, { a: ["\n"], b: ["|"] }],
  ]) {
    const axes = Object.fromEntries(Object.entries(values).map(([id, picks]) => [id, { enabled: true, values: picks }]));
    assertEquals(generatePermutations({}, current, axes).length, 1); assertEquals(permutationPlan({}, current, axes).total, 1);
  }
  const axes = { a: { enabled: true, values: ["current", "current", "other"] } };
  assertEquals(permutationPlan({}, { a: "current" }, axes).total, 1); assertEquals(generatePermutations({}, { a: "current" }, axes), [{ a: "other" }]);
});

Deno.test("typed permutation contract: allocation-free count and generated tuples agree across range/value combinations", () => {
  for (const min of [0, .15, .5]) for (const step of [.05, .1, .2]) for (const current of [min, .2, .5]) {
    const ranges = { number: { enabled: true, min, max: .6, increment: step } }, axes = { text: { enabled: true, values: ["a|b", "a|b", ""] } };
    const values = { number: current, text: "a|b" };
    assertEquals(permutationPlan(ranges, values, axes).total, generatePermutations(ranges, values, axes).length);
  }
});

Deno.test("editor contract: initialization cannot overwrite early naming edits or manufacture work from readonly catalogue fields", async () => {
  const base = editorRig(), editor = makeVariationEditor({ targets: [{ id: 'fake:image.png', host: 'fake', filename: 'image.png', origin: base.context.origin }], services: base.services,
    currentOrigin: () => base.context.origin, setTimer: () => 0, clearTimer() {} });
  editor.edit('naming', 'root', 'prefix', 'early prefix'); editor.edit('naming', 'root', 'suffix', 'early suffix');
  editor.installCatalogue(base.catalogue); editor.installInputs({ origin: base.context.origin, files: ['origin.png'] });
  editor.setEnabled('n.denoise', true);
  assertEquals(editor.naming('prefix'), 'early prefix'); assertEquals(editor.naming('suffix'), 'early suffix');
  assertEquals(editor.edit('numeric', 'n.denoise', 'current', 2), false);
  assertEquals(editor.edit('images', 'image.image', 'files', ['other.png']), false);
  assertEquals(editor.rows('numeric')['n.denoise'].current, 1);
  assertEquals((await editor.run()).adopted, true); assert(!editor.dirty()); editor.dispose(); base.editor.dispose();
});

Deno.test("editor contract: context substitution in a correlated reply consumes no captured fields", async () => {
  const base = editorRig(), rig = editorRig({ run: async request => {
    const response = await base.services.run(request); response.data.acknowledgement.context = { ...request.context, graphHash: 'b'.repeat(64) }; return response;
  } });
  rig.editor.edit('naming', 'root', 'prefix', 'kept_'); await rig.editor.run();
  assert(rig.editor.dirty()); assertEquals(rig.editor.result().adopted, false); assert(rig.editor.result().text.includes('could not verify receipts for the expected'));
  rig.fireTimers(); assertEquals(rig.closeCount(), 0); rig.editor.dispose(); base.editor.dispose();
});
